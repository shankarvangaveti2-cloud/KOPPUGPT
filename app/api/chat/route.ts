import { NextRequest } from "next/server";
import { aiConfig } from "@/lib/ai/config";
import { SYSTEM_PROMPT } from "@/lib/ai/prompts";
import { selectPersonalContext } from "@/lib/ai/personal-context";
import {
  attributionHeaders,
  attributionJson,
  AUTO_FALLBACK_CATEGORY,
  AVAILABLE_MODELS,
  resolveModel,
  resolveRequestedMode,
  type AttributionContext,
  type ResolvedModel,
} from "@/lib/ai/models";
import {
  chatRequestSchema,
  MAX_REQUEST_BODY_BYTES,
} from "@/lib/security/validation";
import { checkRateLimit, getClientIp } from "@/lib/security/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Streaming generations legitimately run for minutes on slow-starting
// models; declare the platform allowance explicitly (300s is the
// Hobby maximum and the Pro default) instead of inheriting whatever
// plan default applies. Kept in step with the overall timeout below.
export const maxDuration = 300;

// Timing instrumentation: one structured JSON log line per request
// (event "koppugpt_chat_timing"). It deliberately contains ONLY
// operational metadata - durations, counts, category/model IDs,
// statuses, error names. Never API keys, prompts, or message contents.
function logChatTiming(fields: Record<string, unknown>) {
  try {
    console.info(
      JSON.stringify({
        event: "koppugpt_chat_timing",
        at: new Date().toISOString(),
        ...fields,
      })
    );
  } catch {
    // Logging must never break a chat request.
  }
}

// Upstream timeouts are PHASED, because the two waits fail differently:
// - Awaiting response headers: provider queueing / cold start happens
//   here (production evidence: ~104s to headers on GLM while Qwen on
//   the identical code path responded in ~2s). This budget is generous
//   (180s) so a slow-starting endpoint is not killed by us at 120s.
// - Streaming: once bytes flow, silence means a stalled stream; the
//   idle budget (120s, re-armed per chunk) applies.
// - Overall: hard cap regardless of activity, aligned with the
//   platform maxDuration above (300s). One overall deadline spans ALL
//   attempts of a request (including an Auto fallback): a fallback
//   never extends it.
// All three can be overridden per-deployment (and in tests) via
// environment; invalid/non-positive values fall back to defaults.
function timeoutFromEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : fallback;
}

const UPSTREAM_HEADERS_TIMEOUT_MS = timeoutFromEnv(
  "KOPPUGPT_UPSTREAM_HEADERS_TIMEOUT_MS",
  180_000
);
const UPSTREAM_IDLE_TIMEOUT_MS = timeoutFromEnv(
  "KOPPUGPT_UPSTREAM_IDLE_TIMEOUT_MS",
  120_000
);
const UPSTREAM_OVERALL_TIMEOUT_MS = timeoutFromEnv(
  "KOPPUGPT_UPSTREAM_OVERALL_TIMEOUT_MS",
  300_000
);

// Auto-mode first-visible-content budget override (ms). When set, it
// replaces the per-model budget (ModelConfig.firstContentBudgetMs -
// currently only GLM-5.3-Flash, whose production first content took
// ~112s). Unset/invalid = per-model budgets only. Manual mode never
// uses a first-content budget: an explicit model choice keeps the
// generous phased timeouts above.
const AUTO_FIRST_CONTENT_TIMEOUT_MS = (() => {
  const parsed = Number(process.env.KOPPUGPT_AUTO_FIRST_CONTENT_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : undefined;
})();

// Early-streaming policy. The default path buffers upstream bytes until
// the first VISIBLE content so Auto's single pre-content fallback can
// still discard a reasoning-only/failed attempt. That safety has a cost:
// the browser receives response headers only when visible content
// exists. For an explicit manual model choice there is no fallback to
// protect, so the response can be committed as soon as upstream headers
// arrive and chunks forwarded immediately. Operators may also opt in to
// early streaming for Auto ("all") - which sacrifices the pre-content
// fallback - or restore the original behaviour everywhere ("off").
//   KOPPUGPT_EARLY_STREAM=off|manual|all   (default: manual)
const EARLY_STREAM = (() => {
  const value = (process.env.KOPPUGPT_EARLY_STREAM ?? "manual")
    .trim()
    .toLowerCase();
  return value === "all" || value === "off" ? value : "manual";
})();

// Hard cap on bytes buffered while waiting for first visible content.
// Reasoning-only streams can be long; 512KB bounds pre-content memory
// per request. Exceeding it before visible content is treated like a
// first-content budget exhaustion (Manual mode commits and streams).
const PRE_CONTENT_MAX_BYTES = 512 * 1024;

type BodyReadResult =
  | { ok: true; text: string }
  | { ok: false; tooLarge: true };

/**
 * Read the request body with a hard byte cap, enforced while streaming
 * the body in (not just via the Content-Length header, which clients
 * can omit or lie about).
 */
async function readBodyWithLimit(
  request: NextRequest,
  maxBytes: number
): Promise<BodyReadResult> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, tooLarge: true };
  }

  if (!request.body) return { ok: true, text: "" };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, tooLarge: true };
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { ok: true, text: new TextDecoder().decode(merged) };
}

export async function POST(request: NextRequest) {
  const receivedAt = Date.now();
  const overallDeadlineAt = receivedAt + UPSTREAM_OVERALL_TIMEOUT_MS;

  // Phase timings (ms, all measured from request receipt unless noted).
  // They separate APPLICATION overhead from PROVIDER latency so the
  // two can never be confused in the logs: backendOverheadMs is the time
  // from request receipt to the first upstream fetch starting, while
  // upstreamResponseMs/firstChunkMs/firstContentMs are provider-side.
  const phaseTimings: Record<string, number> = {};
  // First byte enqueued downstream (undefined until the stream starts
  // forwarding). Declared up front because logTiming() is also called on
  // early-exit paths that precede the streaming section.
  let firstForwardedMs: number | undefined;
  let firstFetchStartMs: number | undefined;

  // Per-IP rate limiting first, so abusive traffic is shed before any
  // body parsing or upstream work. Redis-backed (shared across
  // serverless instances) when Upstash credentials are configured;
  // per-instance in-memory otherwise. See lib/security/rate-limit.ts.
  const rateLimitStartedAt = Date.now();
  const rate = await checkRateLimit(getClientIp(request.headers));
  phaseTimings.rateLimitMs = Date.now() - rateLimitStartedAt;
  if (!rate.success) {
    logChatTiming({
      outcome: "rate_limited",
      backend: rate.backend,
      retryAfterSeconds: rate.retryAfterSeconds,
      ...phaseTimings,
    });
    return Response.json(
      {
        error:
          "Too many requests. Please wait a moment and try again.",
      },
      {
        status: 429,
        headers: { "Retry-After": String(rate.retryAfterSeconds) },
      }
    );
  }

  if (!process.env.NVIDIA_API_KEY) {
    return Response.json(
      { error: "NVIDIA API key is not configured." },
      { status: 503 }
    );
  }

  const bodyReadStartedAt = Date.now();
  const bodyResult = await readBodyWithLimit(
    request,
    MAX_REQUEST_BODY_BYTES
  );
  phaseTimings.bodyReadMs = Date.now() - bodyReadStartedAt;
  if (!bodyResult.ok) {
    logChatTiming({ outcome: "body_too_large", ...phaseTimings });
    return Response.json(
      { error: "Request body is too large." },
      { status: 413 }
    );
  }

  const parseStartedAt = Date.now();
  let payload: unknown;
  try {
    payload = JSON.parse(bodyResult.text);
  } catch {
    return Response.json(
      { error: "Request body must be valid JSON." },
      { status: 400 }
    );
  }

  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    return Response.json(
      { error: "Invalid request body." },
      { status: 400 }
    );
  }

  const body = payload as Record<string, unknown>;

  const parsed = chatRequestSchema.safeParse({
    messages: body.messages,
  });

  if (!parsed.success) {
    return Response.json(
      { error: "Invalid message payload or message too long." },
      { status: 400 }
    );
  }
  // JSON parse + schema validation (request-processing overhead).
  phaseTimings.parseMs = Date.now() - parseStartedAt;

  // Resolve the requested mode on the server. The client sends a mode
  // ("auto" or an allowlisted category); the actual NVIDIA model ID is
  // resolved here from lib/ai/models.ts. "auto" is routed
  // deterministically; a manual category is always honoured exactly.
  // An unknown/missing mode or a client-supplied raw model ID is
  // rejected outright. The single controlled Auto fallback below is
  // the only exception to "exactly the resolved model", and it is
  // disclosed in headers, logs, and attribution.
  const routeStartedAt = Date.now();
  const resolved = resolveRequestedMode(body.model, parsed.data.messages);
  phaseTimings.routeMs = Date.now() - routeStartedAt;
  if (!resolved) {
    return Response.json(
      { error: "Unknown model. Please choose a model and try again." },
      { status: 400 }
    );
  }

  const requestedMode = resolved.requestedMode;
  // Early-stream policy for THIS request (see EARLY_STREAM above):
  // manual choices commit as soon as upstream headers arrive; Auto keeps
  // the pre-content pull so its single fallback stays safe unless the
  // operator explicitly opted in with KOPPUGPT_EARLY_STREAM=all.
  const earlyCommit =
    EARLY_STREAM === "all" ||
    (EARLY_STREAM === "manual" && requestedMode !== "auto");
  const autoRouted = resolved.autoRouted;
  const routeReason = resolved.routeReason;
  // `selectedModel`/`category` are mutable: the one controlled Auto
  // fallback (below) may switch them exactly once, strictly before
  // any visible content has been returned to the client. In manual
  // mode they never change.
  let selectedModel: ResolvedModel = resolved.model;
  let category = resolved.category;
  let fallbackUsed = false;
  let fallbackFromModelId: string | undefined;
  const attemptedModelIds: string[] = [];
  // First-content budget applied to the current attempt (Auto only).
  let attemptFirstContentBudgetMs: number | null = null;

  const attribution = (): AttributionContext => ({
    requestedMode,
    category,
    autoRouted,
    fallbackUsed,
    fallbackFromModelId,
  });
  const headersNow = () => attributionHeaders(selectedModel, attribution());

  // Relevance-selected personal context (lib/ai/personal-context.ts):
  // injected as its own system message only when the latest user turn
  // is about Shankar Vangaveti, so unrelated requests carry no
  // personal context and model routing/performance are unaffected.
  const contextStartedAt = Date.now();
  const personalContext = selectPersonalContext(parsed.data.messages);
  phaseTimings.contextMs = Date.now() - contextStartedAt;
  const systemMessages = [
    { role: "system", content: SYSTEM_PROMPT },
    ...(personalContext
      ? [{ role: "system", content: personalContext }]
      : []),
  ];

  const inputChars = parsed.data.messages.reduce(
    (sum, message) => sum + message.content.length,
    0
  );

  // One controller per upstream attempt (a fallback attempt needs a
  // fresh, un-aborted signal). `controller` always refers to the
  // in-flight attempt.
  let controller = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let overallTimer: ReturnType<typeof setTimeout> | undefined;
  let firstContentTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let clientCancelled = false;
  // Which wait a timeout fired in, for logs/diagnosis:
  // "awaiting_response" (no headers yet), "awaiting_first_content"
  // (Auto budget, pre-content), or "streaming".
  let upstreamPhase: "awaiting_response" | "streaming" =
    "awaiting_response";
  let timeoutPhase: string | undefined;
  let timeoutKind:
    | "headers"
    | "idle"
    | "overall"
    | "first_content"
    | undefined;

  // Client disconnect before/during the upstream fetch (Stop button,
  // navigation, tab close): abort whichever attempt is in flight so no
  // tokens are burned on a response nobody will read.
  try {
    request.signal.addEventListener(
      "abort",
      () => {
        clientCancelled = true;
        controller.abort();
      },
      { once: true }
    );
  } catch {
    // Some runtimes/tests expose no signal; the stream cancel() path
    // below still handles mid-stream disconnects.
  }

  const clearFirstContentTimer = () => {
    if (firstContentTimer) clearTimeout(firstContentTimer);
    firstContentTimer = undefined;
  };

  const clearTimers = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (overallTimer) clearTimeout(overallTimer);
    idleTimer = undefined;
    overallTimer = undefined;
    clearFirstContentTimer();
  };

  const armPhaseTimer = (ms: number, kind: "headers" | "idle") => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      timeoutPhase = upstreamPhase;
      timeoutKind = kind;
      controller.abort();
    }, ms);
    idleTimer.unref?.();
  };

  const armFirstContentTimer = (ms: number) => {
    clearFirstContentTimer();
    firstContentTimer = setTimeout(() => {
      timedOut = true;
      timeoutPhase = "awaiting_first_content";
      timeoutKind = "first_content";
      controller.abort();
    }, ms);
    firstContentTimer.unref?.();
  };

  overallTimer = setTimeout(() => {
    timedOut = true;
    timeoutPhase = upstreamPhase;
    timeoutKind = "overall";
    controller.abort();
  }, UPSTREAM_OVERALL_TIMEOUT_MS);
  overallTimer.unref?.();

  // Exactly one timing log line per resolved request (including when
  // the Auto fallback fires: attemptedModelIds/fallbackUsed describe
  // both attempts, modelId is the final resolved model).
  let timingLogged = false;
  const logTiming = (
    outcome: string,
    extra: Record<string, unknown> = {}
  ) => {
    if (timingLogged) return;
    timingLogged = true;
    logChatTiming({
      outcome,
      requestedMode,
      category,
      autoRouted,
      ...(routeReason ? { routeReason } : {}),
      fallbackUsed,
      ...(fallbackFromModelId ? { fallbackFromModelId } : {}),
      attemptedModelIds: [...attemptedModelIds],
      ...(attemptFirstContentBudgetMs !== null
        ? { autoFirstContentBudgetMs: attemptFirstContentBudgetMs }
        : {}),
      // modelId is retained for compatibility; resolvedModelId is the
      // explicit name for the backend-resolved model (reportedModelId
      // in streamTimingFields is the NVIDIA-reported one).
      modelId: selectedModel.id,
      resolvedModelId: selectedModel.id,
      inputMessageCount: parsed.data.messages.length,
      inputChars,
      totalMs: Date.now() - receivedAt,
      // Application-side phase timings (request receipt -> phase end),
      // kept separate from the provider timings above. backendOverheadMs
      // = receipt -> first upstream fetch start; firstByteForwardedMs =
      // receipt -> first byte enqueued to the client.
      ...phaseTimings,
      ...(firstFetchStartMs !== undefined
        ? { backendOverheadMs: firstFetchStartMs - receivedAt }
        : {}),
      ...(firstForwardedMs !== undefined
        ? { firstByteForwardedMs: firstForwardedMs }
        : {}),
      ...(earlyCommit ? { earlyStream: true } : {}),
      ...extra,
    });
  };

  // The single controlled Auto fallback. Eligibility is enforced by
  // the callers: Auto mode only, once only, strictly before any
  // visible content has been returned to the client, and never for
  // auth failures, invalid requests, client cancellation, overall
  // deadline expiry, or upstream 429 (an account-wide rate limit is
  // not evidence that another model will succeed, and re-issuing
  // would just burn another provider request). Manual mode never
  // falls back.
  const activateFallback = () => {
    fallbackUsed = true;
    fallbackFromModelId = selectedModel.id;
    category = AUTO_FALLBACK_CATEGORY[category];
    // Resolve through the allowlist (+ any operator A/B overrides) so a
    // fallback lands on the same configuration a manual request to that
    // category would use.
    selectedModel = resolveModel(category) ?? AVAILABLE_MODELS[category];
  };
  const canFallback = (retryable: boolean) =>
    requestedMode === "auto" && !fallbackUsed && retryable && !clientCancelled;

  const fallbackDisclosure = () =>
    fallbackUsed
      ? ` Auto already retried once with the ${selectedModel.displayName} ` +
        `model after ${fallbackFromModelId} failed before responding.`
      : "";

  // --- SSE tap (shared by the pre-content pull and the stream) -----
  // Observation-only: bytes are proxied to the client unchanged,
  // while frames are peeked at to detect the first *visible* content
  // (delta.content) and to measure/count output. Reasoning deltas
  // are activity, but never visible content and never sufficient to
  // commit to an attempt.
  let tapDecoder = new TextDecoder();
  let tapBuffer = "";
  let firstChunkMs: number | undefined;
  let firstContentMs: number | undefined;
  let outputContentChars = 0;
  let outputContentChunks = 0;
  let reasoningChunks = 0;
  let completionTokens: number | undefined;
  let promptTokens: number | undefined;
  // Model actually reported by NVIDIA in stream metadata (distinct
  // from the backend-resolved modelId logged for every request).
  let reportedModelId: string | undefined;

  const resetTap = () => {
    tapDecoder = new TextDecoder();
    tapBuffer = "";
    firstChunkMs = undefined;
    firstContentMs = undefined;
    outputContentChars = 0;
    outputContentChunks = 0;
    reasoningChunks = 0;
    completionTokens = undefined;
    promptTokens = undefined;
    reportedModelId = undefined;
  };

  const tapText = (text: string) => {
    tapBuffer += text;
    const lines = tapBuffer.split(/\r?\n/);
    tapBuffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;

      try {
        const event = JSON.parse(data);
        const delta = event?.choices?.[0]?.delta;
        const content =
          typeof delta?.content === "string" ? delta.content : "";

        if (content) {
          outputContentChunks += 1;
          outputContentChars += content.length;
          if (firstContentMs === undefined) {
            firstContentMs = Date.now() - receivedAt;
          }
        }
        if (
          typeof delta?.reasoning_content === "string" &&
          delta.reasoning_content
        ) {
          reasoningChunks += 1;
        }
        if (typeof event?.usage?.completion_tokens === "number") {
          completionTokens = event.usage.completion_tokens;
        }
        if (typeof event?.usage?.prompt_tokens === "number") {
          promptTokens = event.usage.prompt_tokens;
        }
        if (typeof event?.model === "string" && event.model.trim()) {
          reportedModelId = event.model.trim();
        }
      } catch {
        // Malformed frame: proxied untouched, simply not measured.
      }
    }
  };

  type PullOutcome =
    | { kind: "visible"; buffered: Uint8Array[]; ended: boolean }
    | { kind: "ended_no_visible"; buffered: Uint8Array[]; ended: true }
    | { kind: "buffer_cap"; buffered: Uint8Array[]; ended: false }
    | {
        kind: "error";
        buffered: Uint8Array[];
        ended: false;
        error: unknown;
        retryable: boolean;
      };

  // Read upstream chunks (preserving exact bytes/order) until the
  // first visible content, stream end, buffer cap, or failure. The
  // caller decides: commit (forward buffered bytes, then stream), or
  // in Auto discard + one fallback. Nothing reaches the client here.
  async function pullPreContent(
    reader: ReadableStreamDefaultReader<Uint8Array>
  ): Promise<PullOutcome> {
    const buffered: Uint8Array[] = [];
    let bufferedBytes = 0;
    armPhaseTimer(UPSTREAM_IDLE_TIMEOUT_MS, "idle");
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          tapText(tapDecoder.decode());
          if (outputContentChunks > 0) {
            return { kind: "visible", buffered, ended: true };
          }
          return { kind: "ended_no_visible", buffered, ended: true };
        }
        if (firstChunkMs === undefined) {
          firstChunkMs = Date.now() - receivedAt;
        }
        buffered.push(value);
        bufferedBytes += value.byteLength;
        tapText(tapDecoder.decode(value, { stream: true }));
        if (outputContentChunks > 0) {
          return { kind: "visible", buffered, ended: false };
        }
        if (bufferedBytes > PRE_CONTENT_MAX_BYTES) {
          return { kind: "buffer_cap", buffered, ended: false };
        }
        armPhaseTimer(UPSTREAM_IDLE_TIMEOUT_MS, "idle");
      }
    } catch (error) {
      return {
        kind: "error",
        buffered,
        ended: false,
        error,
        // Overall-deadline and client-cancel aborts are never retried;
        // headers/idle/first-content timeouts and connect failures
        // before visible content are.
        retryable: !clientCancelled && timeoutKind !== "overall",
      };
    }
  }

  try {
    let upstream: Response | undefined;
    let upstreamResponseMs = 0;
    let activeReader:
      | ReadableStreamDefaultReader<Uint8Array>
      | undefined;
    let commitBuffered: Uint8Array[] = [];
    let commitEnded = false;

    // Upstream attempt loop: at most two iterations (primary + the
    // one controlled Auto fallback). Fallback can only trigger
    // before first visible content has been committed to the client:
    // awaiting headers, HTTP error before streaming, or the
    // pre-content pull failing/timing out/ending without content.
    for (;;) {
      attemptedModelIds.push(selectedModel.id);
      upstreamPhase = "awaiting_response";
      timedOut = false;
      timeoutPhase = undefined;
      timeoutKind = undefined;
      controller = new AbortController();
      if (clientCancelled) controller.abort();
      armPhaseTimer(UPSTREAM_HEADERS_TIMEOUT_MS, "headers");

      // Auto first-content budget for this attempt (env override wins
      // over the per-model budget; models without one - notably
      // difficult reasoning models - get no aggressive deadline).
      // The first-content budget only makes sense while an attempt is
      // still uncommitted (Auto pre-content buffering). Early streaming
      // commits at headers, so there is no uncommitted attempt to abort.
      attemptFirstContentBudgetMs =
        !earlyCommit && requestedMode === "auto"
          ? (AUTO_FIRST_CONTENT_TIMEOUT_MS ??
            selectedModel.firstContentBudgetMs ??
            null)
          : null;
      if (attemptFirstContentBudgetMs !== null) {
        const remainingOverall = Math.max(
          0,
          overallDeadlineAt - Date.now()
        );
        armFirstContentTimer(
          Math.min(attemptFirstContentBudgetMs, remainingOverall)
        );
      }

      const fetchStartedAt = Date.now();
      if (firstFetchStartMs === undefined) firstFetchStartMs = fetchStartedAt;
      let fetchError: unknown;
      try {
        upstream = await fetch(
          `${aiConfig.baseURL}/chat/completions`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`,
              "Content-Type": "application/json",
              Accept: "text/event-stream",
            },
            body: JSON.stringify({
              model: selectedModel.id,
              messages: [
                ...systemMessages,
                ...parsed.data.messages,
              ],
              temperature: 0.6,
              max_tokens: selectedModel.maxTokens,
              stream: true,
              // Per-model generation parameters from lib/ai/models.ts.
              // Sent explicitly because provider defaults are harmful for
              // latency here (e.g. GLM reasoning_effort defaults to max,
              // Nemotron reasoning_budget defaults to 16384).
              ...(selectedModel.reasoningEffort
                ? { reasoning_effort: selectedModel.reasoningEffort }
                : {}),
              ...(selectedModel.reasoningBudget
                ? { reasoning_budget: selectedModel.reasoningBudget }
                : {}),
              ...(selectedModel.chatTemplateKwargs
                ? { chat_template_kwargs: selectedModel.chatTemplateKwargs }
                : {}),
              ...(selectedModel.includeUsageInStream
                ? { stream_options: { include_usage: true } }
                : {}),
            }),
            signal: controller.signal,
            cache: "no-store",
          }
        );
      } catch (error) {
        fetchError = error;
      }

      if (fetchError) {
        clearFirstContentTimer();
        // Retryable pre-content failures: connection errors and
        // headers/first-content timeouts. Overall-timeout and
        // client-cancel aborts are never retried.
        const isAbort =
          fetchError instanceof Error && fetchError.name === "AbortError";
        const retryable =
          !clientCancelled &&
          (!isAbort ||
            timeoutKind === "headers" ||
            timeoutKind === "first_content");
        if (canFallback(retryable)) {
          console.error(
            "NVIDIA upstream failed before response (attempting Auto fallback):",
            selectedModel.id,
            isAbort ? `timeout:${timeoutKind}` : "connect_error"
          );
          activateFallback();
          continue;
        }
        throw fetchError;
      }

      upstreamResponseMs = Date.now() - fetchStartedAt;
      upstreamPhase = "streaming";

      if (!upstream!.ok) {
        clearFirstContentTimer();
        const status = upstream!.status;
        // Eligible for the one Auto fallback: model unavailable (404)
        // and provider 5xx. NOT eligible: 401/403 (masking a server
        // config problem), other 4xx (invalid request), and 429
        // (account-wide limit - another model request proves nothing
        // and burns provider quota; the client gets a clear 429).
        const retryable = status === 404 || status >= 500;
        if (canFallback(retryable)) {
          console.error(
            "NVIDIA upstream error before content (attempting Auto fallback):",
            status,
            selectedModel.id
          );
          await upstream!.body?.cancel().catch(() => undefined);
          activateFallback();
          continue;
        }

        const errorBody = await upstream!.text();
        clearTimers();

        let message =
          "The NVIDIA service could not complete this request.";

        if (status === 401 || status === 403) {
          message = "NVIDIA rejected the API key. Check your server configuration.";
        } else if (status === 429) {
          message = "NVIDIA rate limit reached. Wait a moment and try again.";
        } else if (status === 404) {
          // Name the exact model that could not be reached so an
          // unavailable/inaccessible model is never mistaken for success
          // (or for a fallback model).
          message =
            `The ${selectedModel.displayName} model (${selectedModel.id}) ` +
            `is unavailable or not accessible for this API key.`;
        }
        message += fallbackDisclosure();

        // Upstream error bodies can echo request content, so the body is
        // deliberately NOT logged (status + size only). The user-facing
        // message below is derived solely from the status code.
        console.error(
          "NVIDIA upstream error:",
          status,
          `bodyBytes=${errorBody.length}`
        );

        const responseStatus =
          status === 429 ? 429 : status >= 500 ? 502 : status;

        logTiming("upstream_error", {
          upstreamStatus: status,
          upstreamResponseMs,
        });

        return Response.json(
          { error: message, ...attributionJson(selectedModel, attribution()) },
          { status: responseStatus, headers: headersNow() }
        );
      }

      if (!upstream!.body) {
        clearFirstContentTimer();
        if (canFallback(true)) {
          console.error(
            "NVIDIA returned an empty stream before content (attempting Auto fallback):",
            selectedModel.id
          );
          activateFallback();
          continue;
        }
        clearTimers();
        logTiming("empty_stream", {
          upstreamStatus: upstream!.status,
          upstreamResponseMs,
        });

        return Response.json(
          {
            error:
              "NVIDIA returned an empty response stream." +
              fallbackDisclosure(),
            ...attributionJson(selectedModel, attribution()),
          },
          { status: 502, headers: headersNow() }
        );
      }

      // Early streaming: commit immediately and forward upstream chunks
      // as they arrive. Used only where no pre-content Auto fallback is
      // being protected (manual mode, or the explicit "all" opt-in), so
      // there is no buffered attempt to discard. The stream below reads
      // from the same reader; the client parser ignores reasoning deltas,
      // so no internal reasoning is surfaced by the UI.
      if (earlyCommit) {
        activeReader = upstream!.body.getReader();
        commitBuffered = [];
        commitEnded = false;
        break;
      }

      // Pre-content pull: buffer until first visible content (or a
      // failure/end). Reasoning-only bytes do NOT commit the attempt.
      activeReader = upstream!.body.getReader();
      const pull = await pullPreContent(activeReader);
      clearFirstContentTimer();

      if (pull.kind === "visible") {
        commitBuffered = pull.buffered;
        commitEnded = pull.ended;
        break;
      }

      if (pull.kind === "ended_no_visible") {
        if (canFallback(true)) {
          console.error(
            "NVIDIA stream ended before visible content (attempting Auto fallback):",
            selectedModel.id
          );
          controller.abort();
          resetTap();
          activateFallback();
          continue;
        }
        // Manual (or fallback already used): commit whatever arrived
        // (empty or reasoning-only stream passes through as before).
        commitBuffered = pull.buffered;
        commitEnded = true;
        break;
      }

      if (pull.kind === "buffer_cap") {
        if (canFallback(true)) {
          console.error(
            "Pre-content buffer cap exceeded before visible content (attempting Auto fallback):",
            selectedModel.id
          );
          controller.abort();
          resetTap();
          activateFallback();
          continue;
        }
        commitBuffered = pull.buffered;
        commitEnded = false;
        break;
      }

      // pull.kind === "error"
      if (canFallback(pull.retryable)) {
        console.error(
          "NVIDIA stream failed before visible content (attempting Auto fallback):",
          selectedModel.id,
          timedOut ? `timeout:${timeoutKind}` : "stream_error"
        );
        resetTap();
        activateFallback();
        continue;
      }

      if (clientCancelled) {
        throw pull.error;
      }

      clearTimers();
      if (timedOut) {
        logTiming("timeout", {
          upstreamStatus: upstream!.status,
          upstreamResponseMs,
          timeoutPhase,
          timeoutKind,
          errorName:
            pull.error instanceof Error
              ? pull.error.name
              : "unknown_error",
        });
        return Response.json(
          {
            error:
              `The ${selectedModel.displayName} ` +
              `(${selectedModel.id}) request timed out. Please try again.` +
              fallbackDisclosure(),
            ...attributionJson(selectedModel, attribution()),
          },
          { status: 504, headers: headersNow() }
        );
      }

      logTiming("upstream_error", {
        upstreamStatus: upstream!.status,
        upstreamResponseMs,
        errorName:
          pull.error instanceof Error ? pull.error.name : "unknown_error",
      });
      return Response.json(
        {
          error:
            "The NVIDIA stream failed before producing an answer. Please try again." +
            fallbackDisclosure(),
          ...attributionJson(selectedModel, attribution()),
        },
        { status: 502, headers: headersNow() }
      );
    }

    const streamTimingFields = () => ({
      upstreamStatus: upstream!.status,
      upstreamResponseMs,
      ...(firstChunkMs !== undefined ? { firstChunkMs } : {}),
      ...(firstContentMs !== undefined ? { firstContentMs } : {}),
      outputContentChars,
      outputContentChunks,
      reasoningChunks,
      ...(completionTokens !== undefined ? { completionTokens } : {}),
      ...(promptTokens !== undefined ? { promptTokens } : {}),
      ...(reportedModelId !== undefined ? { reportedModelId } : {}),
      ...(timeoutPhase !== undefined ? { timeoutPhase } : {}),
    });

    const reader = activeReader!;
    const stream = new ReadableStream({
      async start(destination) {
        // First byte delivered downstream, measured from request receipt.
        // Recorded once, on the first enqueue, for every path (buffered
        // pre-content or immediate early streaming).
        const enqueue = (chunk: Uint8Array) => {
          if (firstForwardedMs === undefined) {
            firstForwardedMs = Date.now() - receivedAt;
          }
          destination.enqueue(chunk);
        };

        // Forward the exact buffered bytes first (order preserved),
        // then continue streaming the same upstream reader.
        for (const chunk of commitBuffered) {
          enqueue(chunk);
        }

        if (commitEnded) {
          logTiming("success", streamTimingFields());
          destination.close();
          clearTimers();
          try {
            reader.releaseLock();
          } catch {
            // Reader already released by the pull loop's completion.
          }
          return;
        }

        armPhaseTimer(UPSTREAM_IDLE_TIMEOUT_MS, "idle");

        try {
          for (;;) {
            const { done, value } = await reader.read();

            if (done) break;

            if (firstChunkMs === undefined) {
              firstChunkMs = Date.now() - receivedAt;
            }
            armPhaseTimer(UPSTREAM_IDLE_TIMEOUT_MS, "idle");
            tapText(tapDecoder.decode(value, { stream: true }));
            enqueue(value);
          }

          tapText(tapDecoder.decode());
          logTiming("success", streamTimingFields());
          destination.close();
        } catch (error) {
          logTiming(
            clientCancelled
              ? "client_cancelled"
              : timedOut
                ? "timeout"
                : "upstream_error",
            {
              ...streamTimingFields(),
              errorName:
                error instanceof Error ? error.name : "unknown_error",
            }
          );
          destination.error(error);
        } finally {
          clearTimers();
          reader.releaseLock();
        }
      },

      cancel() {
        // Client went away (Stop button / navigation): abort the
        // upstream NVIDIA request immediately so no tokens are burned
        // on a response nobody will read.
        clientCancelled = true;
        controller.abort();
        clearTimers();
        logTiming("client_cancelled", streamTimingFields());
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        // The model RESOLVED BY THIS BACKEND for the final category
        // (plus routing/fallback attribution), present for the whole
        // stream. (Which model NVIDIA actually reported serving the
        // stream arrives in the chunks themselves.)
        ...headersNow(),
      },
    });
  } catch (error) {
    clearTimers();

    if (clientCancelled) {
      logTiming("client_cancelled", {
        timeoutPhase,
        errorName:
          error instanceof Error ? error.name : "unknown_error",
      });
      return Response.json(
        {
          error: "Request cancelled." + fallbackDisclosure(),
          ...attributionJson(selectedModel, attribution()),
        },
        { status: 499, headers: headersNow() }
      );
    }

    if (error instanceof Error && error.name === "AbortError") {
      logTiming("timeout", {
        timedOut,
        timeoutPhase,
        timeoutKind,
        errorName: error.name,
      });
      return Response.json(
        {
          error:
            `The ${selectedModel.displayName} ` +
            `(${selectedModel.id}) request timed out. Please try again.` +
            fallbackDisclosure(),
          ...attributionJson(selectedModel, attribution()),
        },
        { status: 504, headers: headersNow() }
      );
    }

    logTiming("connect_error", {
      errorName: error instanceof Error ? error.name : "unknown_error",
    });
    return Response.json(
      {
        error:
          "Could not connect to NVIDIA. Please try again." +
          fallbackDisclosure(),
        ...attributionJson(selectedModel, attribution()),
      },
      { status: 502, headers: headersNow() }
    );
  }
}
