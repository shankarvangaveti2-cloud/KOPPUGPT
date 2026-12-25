
import { NextRequest } from "next/server";
import { aiConfig } from "@/lib/ai/config";
import { SYSTEM_PROMPT } from "@/lib/ai/prompts";
import { chatRequestSchema } from "@/lib/security/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// KOPPUGPT model categories mapped to NVIDIA model IDs.
const AVAILABLE_MODELS = {
  reasoning: {
    name: "Shankar Reasoning",
    id: "moonshotai/kimi-k3.1-pro",
  },
  coding: {
    name: "Shankar Coding",
    id: "z-ai/glm-5.3-flash",
  },
  general: {
    name: "Shankar General",
    id: "qwen/qwen4-35b-a3b",
  },
  fast: {
    name: "Shankar Fast",
    id: "nvidia/nemotron-3.5-lightning-30b-a3b",
  },
} as const;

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

  // Shankar General is the default model.
  const category: ModelCategory = isModelCategory(body.model)
    ? body.model
    : "general";

  const selectedModel = AVAILABLE_MODELS[category];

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
        message = `The ${selectedModel.name} model endpoint is unavailable.`;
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

      return Response.json({ error: message }, { status });
    }

    if (!upstream.body) {
      clearTimeout(timeout);

      return Response.json(
        { error: "NVIDIA returned an empty response stream." },
        { status: 502 }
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
      },
    });
  } catch (error) {
    clearTimeout(timeout);

    if (error instanceof Error && error.name === "AbortError") {
      return Response.json(
        { error: "The request timed out. Please try again." },
        { status: 504 }
      );
    }

    return Response.json(
      { error: "Could not connect to NVIDIA. Please try again." },
      { status: 502 }
    );
  }
}
