import { NextRequest } from "next/server";
import { aiConfig } from "@/lib/ai/config";
import { SYSTEM_PROMPT } from "@/lib/ai/prompts";
import {
  attributionHeaders,
  attributionJson,
  AUTO_FALLBACK_CATEGORY,
  AVAILABLE_MODELS,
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
//   platform maxDuration above (300s).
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

  // Per-IP rate limiting first, so abusive traffic is shed before any
  // body parsing or upstream work. Redis-backed (shared across
  // serverless instances) when Upstash credentials are configured;
  // per-instance in-memory otherwise. See lib/security/rate-limit.ts.
  const rate = await checkRateLimit(getClientIp(request.headers));
  if (!rate.success) {
    logChatTiming({
      outcome: "rate_limited",
      backend: rate.backend,
      retryAfterSeconds: rate.retryAfterSeconds,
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

  const bodyResult = await readBodyWithLimit(
    request,
    MAX_REQUEST_BODY_BYTES
  );
  if (!bodyResult.ok) {
    logChatTiming({ outcome: "body_too_large" });
    return Response.json(
      { error: "Request body is too large." },
      { status: 413 }
    );
  }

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

  // Resolve the requested mode on the server. The client sends a mode
  // ("auto" or an allowlisted category); the actual NVIDIA model ID is
  // resolved here from lib/ai/models.ts. "auto" is routed
  // deterministically (lib/ai/models.ts (Auto routing section)); a manual category is always
  // honoured exactly. An unknown/missing mode or a client-supplied raw
  // model ID is rejected outright: never silently fall back to a
  // different model than the one requested (the single controlled
  // Auto-mode fallback below is the only exception, and it is
  // disclosed in headers, logs, and attribution).
  const resolved = resolveRequestedMode(body.model, parsed.data.messages);
  if (!resolved) {
    return Response.json(
      { error: "Unknown model. Please choose a model and try again." },
      { status: 400 }
    );
  }

  const requestedMode = resolved.requestedMode;
  const autoRouted = resolved.autoRouted;
  const routeReason = resolved.routeReason;
  // `selectedModel`/`category` are mutable: the one controlled Auto
  // fallback (below) may switch them exactly once, before any content
  // has streamed. In manual mode they never change.
  let selectedModel: ResolvedModel = resolved.model;
  let category = resolved.category;
  let fallbackUsed = false;
  let fallbackFromModelId: string | undefined;
  const attemptedModelIds: string[] = [];

  const attribution = (): AttributionContext => ({
    requestedMode,
    category,
    autoRouted,
    fallbackUsed,
    fallbackFromModelId,
  });
  const headersNow = () => attributionHeaders(selectedModel, attribution());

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
  let timedOut = false;
  let clientCancelled = false;
  // Which wait a timeout fired in, for logs/diagnosis:
  // "awaiting_response" (no headers yet) or "streaming".
  let upstreamPhase: "awaiting_response" | "streaming" =
    "awaiting_response";
  let timeoutPhase: string | undefined;
  let timeoutKind: "headers" | "idle" | "overall" | undefined;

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

  const clearTimers = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (overallTimer) clearTimeout(overallTimer);
    idleTimer = undefined;
    overallTimer = undefined;
  };

  const armPhaseTimer = (
    ms: number,
    kind: "headers" | "idle"
  ) => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      timeoutPhase = upstreamPhase;
      timeoutKind = kind;
      controller.abort();
    }, ms);
    idleTimer.unref?.();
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
      // modelId is retained for compatibility; resolvedModelId is the
      // explicit name for the backend-resolved model (reportedModelId
      // in streamTimingFields is the NVIDIA-reported one).
      modelId: selectedModel.id,
      resolvedModelId: selectedModel.id,
      inputMessageCount: parsed.data.messages.length,
      inputChars,
      totalMs: Date.now() - receivedAt,
      ...extra,
    });
  };

  // The single controlled Auto fallback. Eligibility is enforced by
  // the caller (see the attempt loop): Auto mode only, once only,
  // retryable failure, and strictly before any content streamed.
  // Manual mode never falls back.
  const activateFallback = () => {
    fallbackUsed = true;
    fallbackFromModelId = selectedModel.id;
    category = AUTO_FALLBACK_CATEGORY[category];
    selectedModel = AVAILABLE_MODELS[category];
  };
  const canFallback = (retryable: boolean) =>
    requestedMode === "auto" && !fallbackUsed && retryable && !clientCancelled;

  const fallbackDisclosure = () =>
    fallbackUsed
      ? ` Auto already retried once with the ${selectedModel.displayName} ` +
        `model after ${fallbackFromModelId} failed before responding.`
      : "";

  try {
    let upstream: Response | undefined;
    let upstreamResponseMs = 0;

    // Upstream attempt loop: at most two iterations (primary + the one
    // controlled Auto fallback). The fallback can only trigger here,
    // while awaiting response headers - once a stream has started and
    // been returned to the client, no retry is possible or attempted.
    for (;;) {
      attemptedModelIds.push(selectedModel.id);
      upstreamPhase = "awaiting_response";
      timedOut = false;
      timeoutPhase = undefined;
      timeoutKind = undefined;
      controller = new AbortController();
      if (clientCancelled) controller.abort();
      armPhaseTimer(UPSTREAM_HEADERS_TIMEOUT_MS, "headers");

      const fetchStartedAt = Date.now();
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
                { role: "system", content: SYSTEM_PROMPT },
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
        // Retryable pre-content failures: connection errors and a
        // headers-phase timeout (provider queueing/cold start). An
        // overall-timeout or client-cancel abort is never retried.
        const isAbort =
          fetchError instanceof Error && fetchError.name === "AbortError";
        const retryable =
          !clientCancelled && (!isAbort || timeoutKind === "headers");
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
        const status = upstream!.status;
        // Temporary provider failures (model unavailable 404, rate
        // limit 429, server 5xx) are eligible for the one Auto
        // fallback. Auth failures (401/403) and other 4xx are not:
        // retrying them against another model would mask a server
        // configuration problem.
        const retryable = status === 404 || status === 429 || status >= 500;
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

      break;
    }

    // Observation-only SSE tap: bytes are proxied to the client
    // unchanged, while frames are peeked at to measure first chunk /
    // first content token and to count output. Reasoning deltas are
    // counted separately - they are activity, but not visible content.
    const tapDecoder = new TextDecoder();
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

    const stream = new ReadableStream({
      async start(destination) {
        const reader = upstream!.body!.getReader();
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
            destination.enqueue(value);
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
