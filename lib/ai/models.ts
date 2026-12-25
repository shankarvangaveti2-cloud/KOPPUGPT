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
export const AVAILABLE_MODELS = {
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

export type ModelCategory = keyof typeof AVAILABLE_MODELS;

export type ResolvedModel =
  (typeof AVAILABLE_MODELS)[ModelCategory];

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
