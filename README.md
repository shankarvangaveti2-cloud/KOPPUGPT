# KOPPUGPT — Think beyond answers

A local-first AI assistant powered by NVIDIA inference. No login, no Supabase, no Firebase, and no external conversation database.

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

The UI offers five modes. **Auto is the default for new users**: the client sends only the requested mode, and the server resolves it to an allowlisted NVIDIA model ID (`lib/ai/models.ts`). Manual categories are always honoured exactly; Auto is routed deterministically server-side (`classifyAutoRequest` in `lib/ai/models.ts` - coding signals -> Coding, math/logic signals -> Reasoning, very short simple questions -> Fast, everything uncertain -> General) using the latest user turn plus recent context for short follow-ups. No extra LLM call is made for classification. An existing saved manual preference is preserved; only users with no saved preference get Auto. Model IDs were verified against NVIDIA's catalog/API references on 2026-12-25:

| Mode | NVIDIA model ID | Display name | Max output tokens |
|---|---|---|---|
| Shankar Auto (default) | routed per request (see above) | picks the best mode automatically | per routed category |
| Shankar Reasoning | `moonshotai/kimi-k3.1-pro` | Kimi K3.1 Pro | 8192 |
| Shankar Coding | `z-ai/glm-5.3-flash` | GLM-5.3-Flash | 8192 |
| Shankar General | `qwen/qwen4-35b-a3b` | Qwen4-35B-A3B | 4096 |
| Shankar Fast | `nvidia/nemotron-3.5-lightning-30b-a3b` | Nemotron 3.5 Lightning 30B A3B | 2048 |

Output caps are per-category ceilings (reasoning tokens count against them on thinking models); total generation time is additionally bounded by phased upstream timeouts (180s awaiting response headers / 120s idle between chunks / 300s overall by default, overridable via `KOPPUGPT_UPSTREAM_HEADERS_TIMEOUT_MS` / `KOPPUGPT_UPSTREAM_IDLE_TIMEOUT_MS` / `KOPPUGPT_UPSTREAM_OVERALL_TIMEOUT_MS`) and by the Stop button.

Generation parameters are set explicitly per model in `lib/ai/models.ts` because provider defaults differ: GLM-5.3-Flash defaults to maximum `reasoning_effort` (we request `high`, plus NVIDIA-recommended `clear_thinking`), Kimi defaults to `low` (we request `high` for the Reasoning category and enable `stream_options.include_usage` for token counts), Nemotron's `reasoning_budget` defaults to 16384 (capped at 1024 for the Fast category), and Qwen4 runs its documented `enable_thinking` default unchanged.

There is no environment-variable model setting. **Manual modes never fall back**: if the resolved model is unavailable, the request fails with an error naming that model. **Auto mode has exactly one controlled fallback**: when the primary model fails *before any content has streamed* with a temporary provider error (upstream 404/429/5xx, connection error, or response-header timeout - never auth failures, never after partial output, never in a loop), the request is retried once with a verified category (`AUTO_FALLBACK_CATEGORY` in `lib/ai/models.ts`). The fallback is disclosed in response headers (`x-koppugpt-fallback-used`, `x-koppugpt-fallback-from-model-id`), in the timing logs (`attemptedModelIds`, `fallbackUsed`), and on the message's attribution ("Auto fallback used").

### Model eligibility and challengers

Eligibility metadata (endpoint verification date, notes) lives on each `ModelConfig`. A catalogue listing alone does not prove the project key can call an endpoint, so no production mapping was changed in the master overhaul without live evidence: no NVIDIA key was available in the development environment, therefore **no live benchmark was executed** and challenger models are documented in `BENCHMARK_CANDIDATES` for evaluation, not deployed. Current challengers (rechecked 2026-12-25): `poolside/laguna-xs-2.1` (coding-focused, listed as a Free Endpoint; NVIDIA example params temperature=1/top_p=0.95), `stepfun-ai/step-5-preview` (preview checkpoint; official reference documents no `reasoning_effort` and states reasoning stays enabled, so only documented params are ever sent), and `nvidia/nemotron-3.5-super-vl-120b-a12b` (early-access vision-language model; text candidate only). Deprecated or research-only endpoints are never allowlisted.

### Benchmarking models

`scripts/benchmark-models.mjs` runs identical synthetic prompts against candidates through the real streaming endpoint (sequential, warm-ups, per-request timeouts, p50/p90/p95 first-content and total latency, throughput, reliability, and code-execution correctness checks for the coding prompts) and writes a structured JSON report. The key is read from the environment only and never stored in the report:

```bash
npm run benchmark -- --dry-run                 # validate the plan, no network/key needed
NVIDIA_API_KEY=... npm run benchmark           # all production + challenger candidates
NVIDIA_API_KEY=... npm run benchmark -- --models production --reps 3
NVIDIA_API_KEY=... npm run benchmark -- --glm-effort low    # GLM reasoning A/B (low vs high)
```

Without `NVIDIA_API_KEY` the tool writes a `not_executed_no_api_key` report and exits non-zero; it never invents results. Treat `benchmark-results.json` as local scratch output (gitignored).

### Model transparency

Every response is attributed to the exact model involved, distinguishing two facts:

- **Resolved by KOPPUGPT** — the model the backend selected for the requested category (reported via `x-koppugpt-model-id` / `x-koppugpt-model-name` headers). Alone, this does not prove NVIDIA served that model.
- **Reported by NVIDIA** — the model reported in the upstream stream metadata, when NVIDIA provides it.

The UI shows the display name beside each response's actions; expanding it reveals the full ID(s) and which side reported them. Attribution is stored per message (IndexedDB), so it survives reloads and mode/conversation switches.

## Current implementation
- Next.js App Router + TypeScript
- NVIDIA-compatible streaming chat endpoint with server-only API key
- Server-side model resolution: client-supplied model IDs are rejected, unknown categories return 400. Manual modes never fall back; Auto mode has the single disclosed pre-content fallback described above
- Per-IP rate limiting: Redis-backed via Upstash when `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN` (or legacy Vercel KV `KV_REST_API_*`) are configured — shared across serverless instances — with a per-instance in-memory fallback for local development. Default 20 requests/IP/minute (`KOPPUGPT_RATE_LIMIT_PER_MINUTE` to tune)
- Request hardening: 256 KB body cap enforced while reading, message count/length/total-input caps, safe generic error responses
- Upstream timeouts: 180 s awaiting response headers (provider queueing/cold start), 120 s idle between streamed chunks, 300 s overall; client Stop aborts the upstream request immediately, including before the first byte
- Structured timing logs (`koppugpt_chat_timing`, one JSON line per request: upstream response time, first chunk, first visible content, totals, token counts when provided, category/model IDs, statuses). Logs never contain prompts, message content, or keys. Use them to benchmark the four models in your own deployment — no benchmark with real credentials was executed by the maintainers of this change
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
- Per-model parameters are explicit in `lib/ai/models.ts` (GLM `reasoning_effort=high` vs the provider-default `max`, Nemotron `reasoning_budget=1024` vs default 16384, Kimi `high` + usage streaming). The GLM low-vs-high A/B and challenger evaluation still need a live run of `npm run benchmark` with real credentials - no live benchmark was executed in the development environment for this overhaul, so production mappings were deliberately not changed on speculation.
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

> Note: if the Vercel dashboard shows two projects for this repository (e.g. a duplicate such as `koppugpt8263`), make sure only the intended project is connected to this repo's `main` branch and production domain. This repository contains no `vercel.json`, so project settings (root directory, framework preset, environment variables) live in the Vercel dashboard, not in Git.
