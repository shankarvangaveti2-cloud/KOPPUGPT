
import { NextRequest } from "next/server";
import { aiConfig } from "@/lib/ai/config";
import { SYSTEM_PROMPT } from "@/lib/ai/prompts";
import {
  modelHeaders,
  modelJson,
  resolveModel,
  type ResolvedModel,
} from "@/lib/ai/models";
import {
  chatRequestSchema,
  MAX_REQUEST_BODY_BYTES,
} from "@/lib/security/validation";
import { checkRateLimit, getClientIp } from "@/lib/security/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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

// Abort the upstream request if NVIDIA produces no bytes for this long
// (covers slow pre-first-token reasoning as well as stalled streams),
// and cap total upstream time regardless of activity. Both can be
// overridden per-deployment (and in tests) via environment; invalid or
// non-positive values fall back to the defaults.
function timeoutFromEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : fallback;
}

const UPSTREAM_IDLE_TIMEOUT_MS = timeoutFromEnv(
  "KOPPUGPT_UPSTREAM_IDLE_TIMEOUT_MS",
  120_000
);
const UPSTREAM_OVERALL_TIMEOUT_MS = timeoutFromEnv(
  "KOPPUGPT_UPSTREAM_OVERALL_TIMEOUT_MS",
  600_000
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

  // Resolve the requested category to its actual NVIDIA model ID on the
  // server (allowlist in lib/ai/models.ts). An unknown/missing category
  // or a client-supplied raw model ID is rejected outright: never
  // silently fall back to a different model than the one requested.
  const selectedModel: ResolvedModel | null = resolveModel(body.model);
  if (!selectedModel) {
    return Response.json(
      { error: "Unknown model. Please choose a model and try again." },
      { status: 400 }
    );
  }

  const category = body.model as string;
  const resolvedModelHeaders = modelHeaders(selectedModel);
  const inputChars = parsed.data.messages.reduce(
    (sum, message) => sum + message.content.length,
    0
  );

  const controller = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let overallTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let clientCancelled = false;

  const clearTimers = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (overallTimer) clearTimeout(overallTimer);
    idleTimer = undefined;
    overallTimer = undefined;
  };

  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, UPSTREAM_IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  };

  overallTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, UPSTREAM_OVERALL_TIMEOUT_MS);
  overallTimer.unref?.();
  armIdleTimer();

  // Exactly one timing log line per resolved request.
  let timingLogged = false;
  const logTiming = (
    outcome: string,
    extra: Record<string, unknown> = {}
  ) => {
    if (timingLogged) return;
    timingLogged = true;
    logChatTiming({
      outcome,
      category,
      modelId: selectedModel.id,
      inputMessageCount: parsed.data.messages.length,
      inputChars,
      totalMs: Date.now() - receivedAt,
      ...extra,
    });
  };

  try {
    const fetchStartedAt = Date.now();
    const upstream = await fetch(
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
          // Per-model sampling/reasoning parameters are intentionally
          // left uniform until the timing logs above provide real
          // per-model measurements to optimise against (no credentials
          // were available to benchmark them in development).
          temperature: 0.6,
          max_tokens: selectedModel.maxTokens,
          stream: true,
        }),
        signal: controller.signal,
        cache: "no-store",
      }
    );
    const upstreamResponseMs = Date.now() - fetchStartedAt;

    if (!upstream.ok) {
      const errorBody = await upstream.text();
      clearTimers();

      let message =
        "The NVIDIA service could not complete this request.";

      if (upstream.status === 401 || upstream.status === 403) {
        message = "NVIDIA rejected the API key. Check your server configuration.";
      } else if (upstream.status === 429) {
        message = "NVIDIA rate limit reached. Wait a moment and try again.";
      } else if (upstream.status === 404) {
        // Name the exact model that could not be reached so an
        // unavailable/inaccessible model is never mistaken for success
        // (or for a fallback model).
        message =
          `The ${selectedModel.displayName} model (${selectedModel.id}) ` +
          `is unavailable or not accessible for this API key.`;
      }

      // Upstream error bodies can echo request content, so the body is
      // deliberately NOT logged (status + size only). The user-facing
      // message below is derived solely from the status code.
      console.error(
        "NVIDIA upstream error:",
        upstream.status,
        `bodyBytes=${errorBody.length}`
      );

      const status =
        upstream.status === 429
          ? 429
          : upstream.status >= 500
            ? 502
            : upstream.status;

      logTiming("upstream_error", {
        upstreamStatus: upstream.status,
        upstreamResponseMs,
      });

      // No fallback to another model: report the resolved model's
      // failure, attributed to that model.
      return Response.json(
        { error: message, ...modelJson(selectedModel) },
        { status, headers: resolvedModelHeaders }
      );
    }

    if (!upstream.body) {
      clearTimers();
      logTiming("empty_stream", {
        upstreamStatus: upstream.status,
        upstreamResponseMs,
      });

      return Response.json(
        {
          error: "NVIDIA returned an empty response stream.",
          ...modelJson(selectedModel),
        },
        { status: 502, headers: resolvedModelHeaders }
      );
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
        } catch {
          // Malformed frame: proxied untouched, simply not measured.
        }
      }
    };

    const streamTimingFields = () => ({
      upstreamStatus: upstream.status,
      upstreamResponseMs,
      ...(firstChunkMs !== undefined ? { firstChunkMs } : {}),
      ...(firstContentMs !== undefined ? { firstContentMs } : {}),
      outputContentChars,
      outputContentChunks,
      reasoningChunks,
      ...(completionTokens !== undefined ? { completionTokens } : {}),
    });

    const stream = new ReadableStream({
      async start(destination) {
        const reader = upstream.body!.getReader();
        armIdleTimer();

        try {
          for (;;) {
            const { done, value } = await reader.read();

            if (done) break;

            if (firstChunkMs === undefined) {
              firstChunkMs = Date.now() - receivedAt;
            }
            armIdleTimer();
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
        // The model RESOLVED BY THIS BACKEND for the requested
        // category, present for the whole stream. (Which model NVIDIA
        // actually reported serving the stream arrives in the chunks
        // themselves; see Phase 5 distinction in lib/ai/models.ts.)
        ...resolvedModelHeaders,
      },
    });
  } catch (error) {
    clearTimers();

    if (error instanceof Error && error.name === "AbortError") {
      logTiming("timeout", {
        timedOut,
        errorName: error.name,
      });
      return Response.json(
        {
          error:
            `The ${selectedModel.displayName} ` +
            `(${selectedModel.id}) request timed out. Please try again.`,
          ...modelJson(selectedModel),
        },
        { status: 504, headers: resolvedModelHeaders }
      );
    }

    logTiming("connect_error", {
      errorName: error instanceof Error ? error.name : "unknown_error",
    });
    return Response.json(
      {
        error: "Could not connect to NVIDIA. Please try again.",
        ...modelJson(selectedModel),
      },
      { status: 502, headers: resolvedModelHeaders }
    );
  }
}
