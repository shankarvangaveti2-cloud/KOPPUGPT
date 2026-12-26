# ShankarGPT — Think beyond answers

A local-first AI assistant powered by NVIDIA inference. No login, no Supabase, no Firebase, and no external conversation database.

**Rebrand note:** ShankarGPT replaces the former KOPPUGPT brand in the UI, page metadata, and assistant identity. Existing user data is untouched by design: the IndexedDB database name (`koppugpt-local`), localStorage keys (`koppugpt-theme`, `koppugpt-model`), `KOPPUGPT_*` environment variables, and internal structured-log names (`koppugpt_chat_timing`, `koppugpt_rate_limit_*`) deliberately keep their previous names for compatibility and operational continuity. The production domain (`koppugpt.vercel.app`) and the GitHub repository name are also unchanged. Version-1 export files created before the rebrand import normally; new exports are downloaded as `shankargpt-export.json`.

## Requirements
- Node.js 20.9+ (recommended)
- An NVIDIA API key from NVIDIA's developer platform

## Run locally
1. Clone the repository and open it in your editor.
2. Install dependencies:

   ```bash
   npm install
   ```

3. Copy `.env.example` to `.env.local`.
4. Add your NVIDIA key to `.env.local`:

   ```env
   NVIDIA_API_KEY=your_key_here
   ```

5. Start the app:

   ```bash
   npm run dev
   ```

6. Open http://localhost:3000

Never commit `.env.local`. The key is read only by server-side route handlers.

## Models

The UI offers five modes. **Auto is the default for new users**: the client sends only the requested mode, and the server resolves it to an allowlisted NVIDIA model ID (`lib/ai/models.ts`). Manual categories are always honoured exactly; Auto is routed deterministically server-side (`classifyAutoRequest` in `lib/ai/models.ts`) using intent-based precedence, not bare keywords: (1) structural coding evidence (code fences, stack traces, compiler errors, file references) and coding intent (fix/debug/implement/... a code object) -> Coding; (2) strong math/logic evidence (prove, derivative, integral, solve-for), difficult-analysis phrasing (trade-offs, root cause, compare-and-contrast, system design), or a math/statistics topic combined with an explicit problem cue -> Reasoning — a bare topical word such as "probability" in "What is probability?" stays General; (3) single-step arithmetic and very simple short questions -> Fast; (4) multi-operation arithmetic/calculations -> Reasoning; (5) everything else -> General. So "Find the derivative of function x squared" routes to Reasoning (mathematical `function` is not code intent), "What is 2 + 2?" routes to Fast, and "Write an essay about technology" routes to General. Short follow-ups inherit recent user context. No extra LLM call is made for classification. An existing saved manual preference is preserved; only users with no saved preference get Auto. Model IDs were verified against NVIDIA's catalog/API references on 2026-12-25:

| Mode | NVIDIA model ID | Display name | Max output tokens |
|---|---|---|---|
| Shankar Auto (default) | routed per request (see above) | picks the best mode automatically | per routed category |
| Shankar Reasoning | `moonshotai/kimi-k3.1-pro` | Kimi K3.1 Pro | 8192 |
| Shankar Coding | `z-ai/glm-5.3-flash` | GLM-5.3-Flash | 8192 |
| Shankar General | `qwen/qwen4-35b-a3b` | Qwen4-35B-A3B | 4096 |
| Shankar Fast | `nvidia/nemotron-3.5-lightning-30b-a3b` | Nemotron 3.5 Lightning 30B A3B | 2048 |

Output caps are per-category ceilings (reasoning tokens count against them on thinking models); total generation time is additionally bounded by phased upstream timeouts (180s awaiting response headers / 120s idle between chunks / 300s overall by default, overridable via `KOPPUGPT_UPSTREAM_HEADERS_TIMEOUT_MS` / `KOPPUGPT_UPSTREAM_IDLE_TIMEOUT_MS` / `KOPPUGPT_UPSTREAM_OVERALL_TIMEOUT_MS`) and by the Stop button.

Generation parameters are set explicitly per model in `lib/ai/models.ts` because provider defaults differ: GLM-5.3-Flash defaults to maximum `reasoning_effort` (we request `high`, plus NVIDIA-recommended `clear_thinking`), Kimi defaults to `low` (we request `high` for the Reasoning category and enable `stream_options.include_usage` for token counts), Nemotron's `reasoning_budget` defaults to 16384 (capped at 1024 for the Fast category), and Qwen4 runs its documented `enable_thinking` default unchanged. These are production defaults; an operator can A/B a setting or roll it back without a code change via the optional per-category overrides `KOPPUGPT_<CATEGORY>_REASONING_EFFORT`, `KOPPUGPT_<CATEGORY>_REASONING_BUDGET`, and `KOPPUGPT_<CATEGORY>_MAX_TOKENS` (only documented parameters are accepted; invalid values are ignored). Model IDs are never overridable.

### Streaming and performance

The request pipeline is deliberately lean: rate limiting, body parsing/validation, personal-context selection, and model resolution all run in a few milliseconds (measured `backendOverheadMs` p50 ≈ 1–3 ms against a local mock upstream; provider latency dominates end-to-end time). Streaming has two commit policies:

- **Auto (default):** the upstream stream is buffered until the first *visible* content (`delta.content`). Reasoning-only bytes never commit an attempt, which is what makes the single disclosed pre-content fallback safe. Response headers therefore arrive when the answer starts, not when the provider starts thinking.
- **Manual (default `KOPPUGPT_EARLY_STREAM=manual`):** there is no fallback to protect, so the response commits as soon as upstream headers arrive and chunks are forwarded immediately. Measured locally with a 900 ms reasoning prefix: response headers at ~50 ms vs ~909 ms with the buffered policy, while first visible content is unchanged (~903 ms) because that is provider reasoning time. Set `KOPPUGPT_EARLY_STREAM=all` to early-commit Auto too (sacrifices the pre-content fallback) or `off` to restore buffering everywhere.

The client already batches streamed renders (80 ms, widened to 200 ms for long answers) and memoizes historical message rows, so token chunks do not re-render the transcript; the first visible content is flushed immediately. The per-request timing log separates application overhead (`rateLimitMs`, `bodyReadMs`, `parseMs`, `routeMs`, `contextMs`, `backendOverheadMs`, `firstByteForwardedMs`) from provider latency (`upstreamResponseMs`, `firstChunkMs`, `firstContentMs`) so the two are never confused.

There is no environment-variable model setting. **Manual modes never fall back**: if the resolved model is unavailable, the request fails with an error naming that model. **Auto mode has exactly one controlled fallback**: the server buffers the upstream stream until the first *visible* content (`delta.content`; reasoning-only deltas never commit an attempt). If the primary fails before any visible content reaches the client - connection failure, upstream 404/5xx, empty/reasoning-only stream end, or the Auto first-content budget expiring - the buffered attempt is discarded and retried once with the fallback category (`AUTO_FALLBACK_CATEGORY` in `lib/ai/models.ts`). Never for auth failures (401/403), invalid requests, client cancellation, overall-deadline expiry, or upstream 429 (a 429 is an account-wide limit; another model request would just burn provider quota, so the client gets a clear 429). Never after visible content, never in a loop, and both attempts share one 300s overall deadline. The fallback is disclosed in response headers (`x-shankargpt-fallback-used`, `x-shankargpt-fallback-from-model-id`) and in the timing logs (`attemptedModelIds`, `fallbackUsed`), and is stored as internal message metadata (not shown in the chat UI).

Auto also has a **first-visible-content budget**: GLM-5.3-Flash (production first content once took ~112s) gets 20s by default (`firstContentBudgetMs` in `lib/ai/models.ts`, overridable for all Auto models via `KOPPUGPT_AUTO_FIRST_CONTENT_TIMEOUT_MS`). Models without measured latency evidence (notably the Reasoning model) get no aggressive deadline. Manual mode never uses this budget - an explicit choice keeps the generous phased timeouts.

### Model eligibility and challengers

Eligibility metadata lives on each `ModelConfig` and deliberately separates two facts: catalogue/hosted-endpoint status (`endpointStatus`, `lifecycleStatus`, `licenseNote`) versus access with this project's key (`accessStatus`: `unverified` | `live_success` | `live_denied`, with dated `lastLiveSuccessOn`/`lastLiveFailureOn` evidence). A model is only labelled `live_success` with dated deployment/benchmark evidence (currently GLM-5.3-Flash and Qwen4-35B-A3B, from owner-supplied production logs on 2026-12-25); Kimi and Nemotron remain `unverified` until recorded. No production mapping was changed without live evidence: no NVIDIA key was available in the development environment, therefore **no live benchmark was executed** and challenger models are documented in `BENCHMARK_CANDIDATES` for evaluation, not deployed. Current challengers (rechecked 2026-12-25): `poolside/laguna-xs-2.1` (coding-focused, listed as a Free Endpoint; NVIDIA example params temperature=1/top_p=0.95), `stepfun-ai/step-5-preview` (preview checkpoint; official reference documents no `reasoning_effort` and states reasoning stays enabled, so only documented params are ever sent), and `nvidia/nemotron-3.5-super-vl-120b-a12b` (early-access vision-language model; text candidate only). Deprecated or research-only endpoints are never allowlisted.

### Benchmarking models

`scripts/benchmark-models.mjs` runs identical synthetic prompts against candidates through the real streaming endpoint (sequential, warm-ups, per-request timeouts, p50/p90/p95 headers/first-chunk/first-content/first-reasoning/total latency, reliability and error breakdowns) and writes a structured JSON report. Quality is reported as separate dimensions - objective correctness pass rate, instruction-following pass rate, and executed code-test pass rate - which are proxies; subjective quality requires human review. Token throughput and character throughput are tracked separately and rankings (per category: Coding/Reasoning/General/Fast, never cross-category) use one consistent unit per group. Confidence is per prompt/category: `--reps 1` (the default) is **exploratory**; promotion-grade evidence needs at least 5 successful repetitions of every prompt in the category (`categoryStats.confidence`). The report records `runKind` (`live_nvidia` vs `local_mock` vs dry-run/not-executed) so mock results can never be mistaken for NVIDIA measurements.

Generated code is executed **only** inside a locked-down Docker sandbox (`scripts/benchmark-sandbox.mjs`: `--network none`, read-only rootfs + mount, 128m/0.5CPU/32 PIDs, `cap-drop=ALL`, non-root, empty environment - the NVIDIA key never enters the container, named-container cleanup on timeout, output caps, pinned `node:22-alpine` image preflight-checked locally with no automatic pulls). If Docker/the image is unavailable, code checks fail closed as `not_executed_sandbox_unavailable` (excluded from pass rates, never run on the host, never counted as model failures). The key is read from the environment only and never stored in the report:

```bash
npm run benchmark -- --dry-run                 # validate the plan, no network/key needed
NVIDIA_API_KEY=... npm run benchmark           # all production + challenger candidates
NVIDIA_API_KEY=... npm run benchmark -- --models production --reps 3
NVIDIA_API_KEY=... npm run benchmark -- --glm-effort low    # GLM reasoning A/B (low vs high)
```

Without `NVIDIA_API_KEY` the tool writes a `not_executed_no_api_key` report and exits non-zero; it never invents results. Treat `benchmark-results.json` as local scratch output (gitignored).

### Model attribution (internal)

Model attribution is collected and stored, but **not displayed in the chat UI**: assistant messages show their content and the normal Copy/Regenerate actions only, with no model name, model-details toggle, or attribution panel underneath. Two facts are still distinguished internally:

- **Resolved by ShankarGPT** — the model the backend selected for the requested category (from the `x-shankargpt-model-id` / `x-shankargpt-model-name` headers). Alone, this does not prove NVIDIA served that model.
- **Reported by NVIDIA** — the model reported in the upstream stream metadata, when NVIDIA provides it.

Attribution is stored per message (IndexedDB) for debugging, benchmarking, and exports, and is included in the backend timing logs; the top model selector and composer mode label are unchanged.

## Current implementation
- Next.js App Router + TypeScript
- NVIDIA-compatible streaming chat endpoint with server-only API key
- Server-side model resolution: client-supplied model IDs are rejected, unknown categories return 400. Manual modes never fall back; Auto mode has the single disclosed pre-visible-content fallback described above (429s are returned, not retried)
- Per-IP rate limiting: Redis-backed via Upstash when `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN` (or legacy Vercel KV `KV_REST_API_*`) are configured — shared across serverless instances — with a per-instance in-memory fallback for local development. Default 20 requests/IP/minute (`KOPPUGPT_RATE_LIMIT_PER_MINUTE` to tune)
- Request hardening: 256 KB body cap enforced while reading, message count/length/total-input caps, safe generic error responses
- Upstream timeouts: 180 s awaiting response headers (provider queueing/cold start), 120 s idle between streamed chunks, 300 s overall; client Stop aborts the upstream request immediately, including before the first byte
- Structured timing logs (`koppugpt_chat_timing`, one JSON line per request: application phases `rateLimitMs`/`bodyReadMs`/`parseMs`/`routeMs`/`contextMs`/`backendOverheadMs`/`firstByteForwardedMs`, provider phases `upstreamResponseMs`/`firstChunkMs`/`firstContentMs`, totals, token counts when provided, category/model IDs, routing/fallback attribution, `earlyStream` flag, statuses). Logs never contain prompts, message content, or keys. Use them to benchmark the four models in your own deployment — no benchmark with real credentials was executed by the maintainers of this change
- Token-budgeted conversation history (recent context + opening exchange when it fits, never starting with a mid-turn assistant message) so long chats stay within limits, keep roles compatible, and stream quickly
- Per-conversation generation tracking: multiple conversations can stream concurrently; switching/creating conversations never mixes responses, and stale requests cannot overwrite newer state
- IndexedDB conversation persistence with reload recovery (interrupted streams are recovered as stopped, never stuck "thinking")
- Import/export: export is a versioned JSON backup; **import validates the entire file first and atomically replaces all local data in one transaction** — an invalid file changes nothing. Importing replaces existing local data, by design
- New conversations, recent history, search (`/` focuses it, `⌘K`/`Ctrl+K` starts a new conversation), rename, pin and delete, folders, Markdown/GFM rendering with copy-code buttons, copy message, **regenerate/retry**, **edit-and-resend**, stop generation, dark/light theme, Auto/manual model modes with per-message routing attribution
- Responsive desktop/mobile shell

## Production checks
```bash
npm run typecheck
npm run lint
npm run build
npm test        # unit tests (models, auto routing, validation, import atomicity, rate limiter)
npm run benchmark -- --dry-run  # validate the live-model benchmark plan (needs NVIDIA_API_KEY for a real run)
npm run test:e2e  # end-to-end API tests against a local mock upstream (requires `npm run build`)
```

## Important limitations
- **Rate limiting without Redis is per-instance only.** For a public serverless deployment, configure Upstash (see `.env.example`); otherwise limits reset on cold starts and differ per instance. An unauthenticated public deployment can still consume NVIDIA quota within the configured limits — set limits deliberately.
- Per-model parameters are explicit in `lib/ai/models.ts` (GLM `reasoning_effort=high` vs the provider-default `max`, Nemotron `reasoning_budget=1024` vs default 16384, Kimi `high` + usage streaming); the optional per-category env overrides let an operator A/B these without a code change. The GLM low-vs-high A/B and challenger evaluation still need a live run of `npm run benchmark` with real credentials - no live benchmark was executed in the development environment for this overhaul, so production mappings and reasoning settings were deliberately not changed on speculation. Live per-model latency/first-token numbers in this repository's documentation are therefore not available; use the timing logs and benchmark script in a deployment that has the key.
- Conversations are stored locally in the browser, but messages (and budgeted recent context) are sent to NVIDIA to generate responses. There is no end-to-end local processing.
- Browser-local data is not encrypted. Clearing browser storage deletes conversations, and importing a backup **replaces** all current local data.
- Document parsing, image attachments, web search, and speech are not included.

## Vercel
Import the Git repository into Vercel and set `NVIDIA_API_KEY` in Project Settings → Environment Variables. Redeploy after changing environment variables. The legacy `NVIDIA_MODEL_ID` variable is **not referenced anywhere in the code** (verified 2026-12-25) and is safe to remove from the Vercel project; models are resolved per-request from the server allowlist.

### Production rate limiting (required for public deployments)
The in-memory limiter is **per-instance only** (resets on cold starts, differs across serverless instances) and is meant for local development. For production:

1. Create a free Redis database at [upstash.com](https://upstash.com) (or attach an Upstash/Vercel KV store from the Vercel Marketplace to this project).
2. In the database's **REST API** section, copy the REST URL and REST Token.
3. Add them to Vercel Project Settings → Environment Variables (Production scope):
   - `UPSTASH_REDIS_REST_URL` = the REST URL
   - `UPSTASH_REDIS_REST_TOKEN` = the REST Token
   
   (Legacy Vercel KV-provided names `KV_REST_API_URL` / `KV_REST_API_TOKEN` are also honoured automatically.)
4. Optionally set `KOPPUGPT_RATE_LIMIT_PER_MINUTE` (default `20`).
5. Redeploy. Verify in the function logs: requests should no longer show the one-time `koppugpt_rate_limit_memory_only` warning, and timing logs (`koppugpt_chat_timing`) should carry `"backend":"upstash"` on `rate_limited` outcomes.

Never commit these values to Git or paste them into chat/issues — they belong only in the deployment's environment configuration. As an additional layer, a Vercel Firewall (WAF) rate-limit rule for `/api/chat` can be configured in the Vercel dashboard; it complements, and does not replace, the application limiter above.

> Note: if the Vercel dashboard shows two projects for this repository (e.g. a duplicate such as `koppugpt8263`), make sure only the intended project (`koppugpt`, serving `koppugpt.vercel.app`) is connected to this repo's `main` branch and production domain. The duplicate's failing deployments could not be inspected from the development sandbox (no Vercel API access there); before removing anything (owner approval required): open the duplicate project, check its Git link, root directory, framework preset, environment variables and domain list, and review its failing deployment logs. If it is linked to the same repo/`main` with no unique domain or settings, remove its production domain association first, then delete the duplicate project. This repository contains no `vercel.json`, so project settings live in the Vercel dashboard, not in Git. A build warning `Unknown env config "cache-dir"` does not come from this repository (no `.npmrc`/`vercel.json`/cache-dir setting exists in Git); it originates in the Vercel build environment - check the project's build environment variables there if it persists.
