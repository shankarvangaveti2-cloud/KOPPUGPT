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

The UI offers four modes. The client sends only the category; the server resolves it to an allowlisted NVIDIA model ID (`lib/ai/models.ts`), verified against NVIDIA's catalog on 2026-12-25:

| Mode | NVIDIA model ID | Display name | Max output tokens |
|---|---|---|---|
| Shankar Reasoning | `moonshotai/kimi-k3.1-pro` | Kimi K3.1 Pro | 8192 |
| Shankar Coding | `z-ai/glm-5.3-flash` | GLM-5.3-Flash | 8192 |
| Shankar General | `qwen/qwen4-35b-a3b` | Qwen4-35B-A3B | 4096 |
| Shankar Fast | `nvidia/nemotron-3.5-lightning-30b-a3b` | Nemotron 3.5 Lightning 30B A3B | 2048 |

Output caps are per-category ceilings (reasoning tokens count against them on thinking models); total generation time is additionally bounded by phased upstream timeouts (180s awaiting response headers / 120s idle between chunks / 300s overall by default, overridable via `KOPPUGPT_UPSTREAM_HEADERS_TIMEOUT_MS` / `KOPPUGPT_UPSTREAM_IDLE_TIMEOUT_MS` / `KOPPUGPT_UPSTREAM_OVERALL_TIMEOUT_MS`) and by the Stop button.

Generation parameters are set explicitly per model in `lib/ai/models.ts` because provider defaults differ: GLM-5.3-Flash defaults to maximum `reasoning_effort` (we request `high`, plus NVIDIA-recommended `clear_thinking`), Kimi defaults to `low` (we request `high` for the Reasoning category and enable `stream_options.include_usage` for token counts), Nemotron's `reasoning_budget` defaults to 16384 (capped at 1024 for the Fast category), and Qwen4 runs its documented `enable_thinking` default unchanged.

There is no environment-variable model setting and no fallback model: if the resolved model is unavailable, the request fails with an error naming that model.

### Model transparency

Every response is attributed to the exact model involved, distinguishing two facts:

- **Resolved by KOPPUGPT** — the model the backend selected for the requested category (reported via `x-koppugpt-model-id` / `x-koppugpt-model-name` headers). Alone, this does not prove NVIDIA served that model.
- **Reported by NVIDIA** — the model reported in the upstream stream metadata, when NVIDIA provides it.

The UI shows the display name beside each response's actions; expanding it reveals the full ID(s) and which side reported them. Attribution is stored per message (IndexedDB), so it survives reloads and mode/conversation switches.

## Current implementation
- Next.js App Router + TypeScript
- NVIDIA-compatible streaming chat endpoint with server-only API key
- Server-side model resolution: client-supplied model IDs are rejected, unknown categories return 400 (no silent fallback)
- Per-IP rate limiting: Redis-backed via Upstash when `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN` (or legacy Vercel KV `KV_REST_API_*`) are configured — shared across serverless instances — with a per-instance in-memory fallback for local development. Default 20 requests/IP/minute (`KOPPUGPT_RATE_LIMIT_PER_MINUTE` to tune)
- Request hardening: 256 KB body cap enforced while reading, message count/length/total-input caps, safe generic error responses
- Upstream timeouts: 120 s idle (no bytes from NVIDIA) and 600 s overall; client Stop aborts the upstream request immediately
- Structured timing logs (`koppugpt_chat_timing`, one JSON line per request: upstream response time, first chunk, first visible content, totals, token counts when provided, category/model IDs, statuses). Logs never contain prompts, message content, or keys. Use them to benchmark the four models in your own deployment — no benchmark with real credentials was executed by the maintainers of this change
- Token-budgeted conversation history (recent context + opening exchange when it fits) so long chats stay within limits and stream quickly
- Per-conversation generation tracking: multiple conversations can stream concurrently; switching/creating conversations never mixes responses, and stale requests cannot overwrite newer state
- IndexedDB conversation persistence with reload recovery (interrupted streams are recovered as stopped, never stuck "thinking")
- Import/export: export is a versioned JSON backup; **import validates the entire file first and atomically replaces all local data in one transaction** — an invalid file changes nothing. Importing replaces existing local data, by design
- New conversations, recent history, search (`/` focuses it, `⌘K`/`Ctrl+K` starts a new conversation), rename, pin and delete, folders, Markdown/GFM rendering, stop generation, dark/light theme
- Responsive desktop/mobile shell

## Production checks
```bash
npm run typecheck
npm run lint
npm run build
npm test        # unit tests (models, validation, import atomicity, rate limiter)
npm run test:e2e  # end-to-end API tests against a local mock upstream (requires `npm run build`)
```

## Important limitations
- **Rate limiting without Redis is per-instance only.** For a public serverless deployment, configure Upstash (see `.env.example`); otherwise limits reset on cold starts and differ per instance. An unauthenticated public deployment can still consume NVIDIA quota within the configured limits — set limits deliberately.
- Per-model latency/quality optimisation (reasoning effort, thinking modes, sampling) is intentionally **not** tuned per model yet: the timing logs above are the prerequisite, and no measurements with real credentials were available when this was written. Benchmark your deployment before changing model parameters.
- Browser-local data is not encrypted. Clearing browser storage deletes conversations, and importing a backup **replaces** all current local data.
- Document parsing, image attachments, web search, and speech are not included.

## Vercel
Import the Git repository into Vercel and set `NVIDIA_API_KEY` in Project Settings → Environment Variables. Redeploy after changing environment variables.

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
