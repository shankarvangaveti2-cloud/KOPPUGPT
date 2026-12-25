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

Output caps are per-category ceilings (reasoning tokens count against them on thinking models); total generation time is additionally bounded by idle/overall upstream timeouts (120s idle / 600s overall by default, overridable via `KOPPUGPT_UPSTREAM_IDLE_TIMEOUT_MS` / `KOPPUGPT_UPSTREAM_OVERALL_TIMEOUT_MS`) and by the Stop button.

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
Import the Git repository into Vercel and set `NVIDIA_API_KEY` in Project Settings → Environment Variables. For distributed rate limiting, attach an Upstash Redis / Vercel KV store so its REST credentials are provided as environment variables (both `UPSTASH_REDIS_REST_*` and `KV_REST_API_*` names are honoured). Redeploy after changing environment variables.

> Note: if the Vercel dashboard shows two projects for this repository (e.g. a duplicate such as `koppugpt8263`), make sure only the intended project is connected to this repo's `main` branch and production domain. This repository contains no `vercel.json`, so project settings (root directory, framework preset, environment variables) live in the Vercel dashboard, not in Git.
