# KOPPUGPT — Think beyond answers

A local-first AI assistant powered by NVIDIA inference. No login, no Supabase, no Firebase, and no external conversation database.

## Requirements
- Node.js 20.9+ (recommended)
- An NVIDIA API key from NVIDIA's developer platform

## Run locally
1. Extract this ZIP.
2. Open the `koppugpt` folder in VS Code.
3. Open the integrated terminal and run:

   ```bash
   npm install
   ```

4. Copy `.env.example` to `.env.local`.
5. Add your NVIDIA key to `.env.local`:

   ```env
   NVIDIA_API_KEY=your_key_here
   NVIDIA_MODEL_ID=nvidia/nemotron-3.5-super-vl-120b-a12b
   NVIDIA_BASE_URL=https://integrate.api.nvidia.com/v1
   ```

6. Start the app:

   ```bash
   npm run dev
   ```

7. Open http://localhost:3000

Never commit `.env.local`. The key is read only by server-side route handlers.

## Current implementation
- Next.js App Router + TypeScript
- NVIDIA-compatible streaming chat endpoint
- Server-only API key
- IndexedDB conversation persistence
- New conversations, recent history, search, rename, pin and delete
- Folder creation and deletion
- Markdown and GitHub-flavoured Markdown rendering
- Stop generation
- Dark/light theme
- JSON export/import
- Health/configuration endpoint
- Responsive desktop/mobile shell

## Important limitations in this first build
- The model identifier in `.env.example` is a configurable starting choice. Confirm that it is enabled for your NVIDIA account; if NVIDIA reports model unavailable, set `NVIDIA_MODEL_ID` to a currently available chat-completions model.
- This initial build does not yet include document parsing, image attachments, web search, speech input/output, advanced folder assignment, or automated tests.
- Public unauthenticated deployment can be abused to consume your NVIDIA quota. Do not deploy publicly until rate limiting / abuse protection is added.
- Browser-local data is not encrypted. Clearing browser storage can delete conversations.

## Production checks
Run:
```bash
npm run typecheck
npm run lint
npm run build
```

## Vercel
Import the Git repository into Vercel and set `NVIDIA_API_KEY`, `NVIDIA_MODEL_ID`, and `NVIDIA_BASE_URL` in Project Settings → Environment Variables. Redeploy after changing environment variables.
