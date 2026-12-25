
import { NextRequest } from "next/server";
import { aiConfig } from "@/lib/ai/config";
import { SYSTEM_PROMPT } from "@/lib/ai/prompts";
import { chatRequestSchema } from "@/lib/security/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// KOPPUGPT model categories mapped to NVIDIA model IDs. The IDs and
// display names below were verified against NVIDIA's model catalog
// (build.nvidia.com / docs.api.nvidia.com) on 2026-12-25:
//   moonshotai/kimi-k3.1-pro              "Kimi K3.1 Pro"
//   z-ai/glm-5.3-flash                    "GLM-5.3-Flash"
//   qwen/qwen4-35b-a3b                    "Qwen4-35B-A3B"
//   nvidia/nemotron-3.5-lightning-30b-a3b "Nemotron 3.5 Lightning 30B A3B"
// This map is the only source of model IDs: the client sends a category
// key ("reasoning" | "coding" | "general" | "fast") and the actual ID is
// resolved here, so a client-supplied model ID is never trusted.
const AVAILABLE_MODELS = {
  reasoning: {
    name: "Shankar Reasoning",
    displayName: "Kimi K3.1 Pro",
    id: "moonshotai/kimi-k3.1-pro",
  },
  coding: {
    name: "Shankar Coding",
    displayName: "GLM-5.3-Flash",
    id: "z-ai/glm-5.3-flash",
  },
  general: {
    name: "Shankar General",
    displayName: "Qwen4-35B-A3B",
    id: "qwen/qwen4-35b-a3b",
  },
  fast: {
    name: "Shankar Fast",
    displayName: "Nemotron 3.5 Lightning 30B A3B",
    id: "nvidia/nemotron-3.5-lightning-30b-a3b",
  },
} as const;

type ResolvedModel = (typeof AVAILABLE_MODELS)[ModelCategory];

// Response headers that tell the client exactly which NVIDIA model this
// request resolved to (and, for streamed chunks, is serving it). Values
// come only from the allowlist above - never from the client, the
// environment, or the API key.
const MODEL_ID_HEADER = "x-koppugpt-model-id";
const MODEL_NAME_HEADER = "x-koppugpt-model-name";

function modelHeaders(model: ResolvedModel) {
  return {
    [MODEL_ID_HEADER]: model.id,
    [MODEL_NAME_HEADER]: model.displayName,
  };
}

function modelJson(model: ResolvedModel) {
  return { modelId: model.id, modelName: model.displayName };
}

type ModelCategory = keyof typeof AVAILABLE_MODELS;

function isModelCategory(value: unknown): value is ModelCategory {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(AVAILABLE_MODELS, value)
  );
}

export async function POST(request: NextRequest) {
  if (!process.env.NVIDIA_API_KEY) {
    return Response.json(
      { error: "NVIDIA API key is not configured." },
      { status: 503 }
    );
  }

  let payload: unknown;

  try {
    payload = await request.json();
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
  // server. An unknown or missing category is rejected outright: never
  // silently fall back to a different model than the one requested.
  if (!isModelCategory(body.model)) {
    return Response.json(
      { error: "Unknown model. Please choose a model and try again." },
      { status: 400 }
    );
  }

  const selectedModel = AVAILABLE_MODELS[body.model];
  const resolvedModelHeaders = modelHeaders(selectedModel);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90_000);

  try {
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
          temperature: 0.6,
          max_tokens: 4096,
          stream: true,
        }),
        signal: controller.signal,
        cache: "no-store",
      }
    );

    if (!upstream.ok) {
      const errorBody = await upstream.text();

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

      console.error(
        "NVIDIA upstream error:",
        upstream.status,
        errorBody.slice(0, 500)
      );

      const status =
        upstream.status === 429
          ? 429
          : upstream.status >= 500
            ? 502
            : upstream.status;

      clearTimeout(timeout);

      // No fallback to another model: report the resolved model's
      // failure, attributed to that model.
      return Response.json(
        { error: message, ...modelJson(selectedModel) },
        { status, headers: resolvedModelHeaders }
      );
    }

    if (!upstream.body) {
      clearTimeout(timeout);

      return Response.json(
        {
          error: "NVIDIA returned an empty response stream.",
          ...modelJson(selectedModel),
        },
        { status: 502, headers: resolvedModelHeaders }
      );
    }

    const stream = new ReadableStream({
      async start(destination) {
        const reader = upstream.body!.getReader();

        try {
          while (true) {
            const { done, value } = await reader.read();

            if (done) break;

            destination.enqueue(value);
          }

          destination.close();
        } catch (error) {
          destination.error(error);
        } finally {
          reader.releaseLock();
          clearTimeout(timeout);
        }
      },

      cancel() {
        controller.abort();
        clearTimeout(timeout);
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        // Present for the whole stream so the client can attribute this
        // exact response to the resolved NVIDIA model.
        ...resolvedModelHeaders,
      },
    });
  } catch (error) {
    clearTimeout(timeout);

    if (error instanceof Error && error.name === "AbortError") {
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

    return Response.json(
      {
        error: "Could not connect to NVIDIA. Please try again.",
        ...modelJson(selectedModel),
      },
      { status: 502, headers: resolvedModelHeaders }
    );
  }
}
