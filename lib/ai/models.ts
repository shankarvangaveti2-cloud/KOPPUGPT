// KOPPUGPT model categories mapped to NVIDIA model IDs. The IDs and
// display names below were verified against NVIDIA's model catalog
// (build.nvidia.com / docs.api.nvidia.com) on 2026-12-25:
//   moonshotai/kimi-k3.1-pro              "Kimi K3.1 Pro"
//   z-ai/glm-5.3-flash                    "GLM-5.3-Flash"
//   qwen/qwen4-35b-a3b                    "Qwen4-35B-A3B"
//   nvidia/nemotron-3.5-lightning-30b-a3b "Nemotron 3.5 Lightning 30B A3B"
// This map is the only source of model IDs: the client sends a category
// key ("reasoning" | "coding" | "general" | "fast") and the actual ID is
// resolved here on the server, so a client-supplied model ID is never
// trusted (see resolveModel).
// maxTokens is a per-category output ceiling (reasoning tokens count
// against it on thinking models): generous where long answers/code are
// the point, tighter for the fast/general modes so a single abusive or
// runaway request cannot burn unbounded generation. It does not affect
// time-to-first-token; total time remains bounded by the route's
// idle/overall timeouts and the user's Stop button.
//
// Generation parameters below are set EXPLICITLY per model because the
// providers' defaults differ wildly (verified against NVIDIA's API
// references, 2026-12-25):
// - GLM-5.3-Flash: reasoning_effort defaults to MAX (maximum thinking
//   budget before any visible token). We request "high" instead, and
//   pass clear_thinking=true as NVIDIA's chat guidance recommends.
//   Production evidence: coding requests spent ~104s awaiting the
//   upstream response with first content at ~112s, vs ~2.5s for
//   Qwen through identical code - provider default max-thinking plus
//   queueing/cold-start on that endpoint, not our pipeline.
// - Kimi K3.1 Pro: reasoning_effort defaults to low; the Reasoning
//   category promises deep thinking, so we request "high". Its API
//   reference documents stream_options.include_usage, enabling real
//   token counts in timing logs.
// - Qwen4-35B-A3B: enable_thinking defaults to true; measured fast
//   in production (first content ~2.5s), so no parameter override.
// - Nemotron Lightning: reasoning_budget defaults to 16384 tokens.
//   For the Fast category we cap it at 1024 so thinking stays bounded.
export interface ModelConfig {
  name: string;
  displayName: string;
  id: string;
  maxTokens: number;
  reasoningEffort?: "low" | "high" | "max";
  reasoningBudget?: number;
  chatTemplateKwargs?: Record<string, unknown>;
  includeUsageInStream?: boolean;
}

export type ModelCategory =
  | "reasoning"
  | "coding"
  | "general"
  | "fast";

export const AVAILABLE_MODELS: Record<ModelCategory, ModelConfig> = {
  reasoning: {
    name: "Shankar Reasoning",
    displayName: "Kimi K3.1 Pro",
    id: "moonshotai/kimi-k3.1-pro",
    maxTokens: 8192,
    reasoningEffort: "high",
    includeUsageInStream: true,
  },
  coding: {
    name: "Shankar Coding",
    displayName: "GLM-5.3-Flash",
    id: "z-ai/glm-5.3-flash",
    maxTokens: 8192,
    reasoningEffort: "high",
    chatTemplateKwargs: { clear_thinking: true },
  },
  general: {
    name: "Shankar General",
    displayName: "Qwen4-35B-A3B",
    id: "qwen/qwen4-35b-a3b",
    maxTokens: 4096,
  },
  fast: {
    name: "Shankar Fast",
    displayName: "Nemotron 3.5 Lightning 30B A3B",
    id: "nvidia/nemotron-3.5-lightning-30b-a3b",
    maxTokens: 2048,
    reasoningBudget: 1024,
  },
};

export type ResolvedModel = ModelConfig;

export function isModelCategory(
  value: unknown
): value is ModelCategory {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(AVAILABLE_MODELS, value)
  );
}

/**
 * Resolve a client-supplied category to its actual NVIDIA model.
 * Returns null for anything that is not exactly one of the allowlisted
 * category keys - including raw model IDs - so callers can reject the
 * request instead of silently falling back to a different model.
 */
export function resolveModel(category: unknown): ResolvedModel | null {
  if (!isModelCategory(category)) return null;
  return AVAILABLE_MODELS[category];
}

// Response headers reporting the model resolved by the KOPPUGPT backend
// for a request. Semantics: this is the BACKEND-RESOLVED model for the
// requested category - it is not, by itself, NVIDIA-confirmed evidence
// of which model served a stream (that is the upstream-reported model
// in the stream chunks; see reportedModelId on the client). Values come
// only from the allowlist above - never from the client, the
// environment, or the API key.
export const MODEL_ID_HEADER = "x-koppugpt-model-id";
export const MODEL_NAME_HEADER = "x-koppugpt-model-name";

export function modelHeaders(model: ResolvedModel) {
  return {
    [MODEL_ID_HEADER]: model.id,
    [MODEL_NAME_HEADER]: model.displayName,
  };
}

export function modelJson(model: ResolvedModel) {
  return { modelId: model.id, modelName: model.displayName };
}
