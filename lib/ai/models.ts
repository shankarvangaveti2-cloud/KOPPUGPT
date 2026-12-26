// ShankarGPT model categories mapped to NVIDIA model IDs. The IDs and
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
  // Eligibility metadata. Catalogue/hosted-endpoint status and
  // access with THIS project's API key are separate facts and are
  // tracked separately below: a model card listing never implies
  // key access. accessStatus only becomes "live_success" with dated
  // evidence from the production deployment or the benchmark script
  // (scripts/benchmark-models.mjs). No deprecated or research-only
  // model is in this allowlist.
  endpointStatus:
    | "nvidia-hosted-free"
    | "nvidia-hosted"
    | "partner-only"
    | "unknown";
  lifecycleStatus: "current" | "preview" | "deprecated" | "restricted";
  accessStatus: "unverified" | "live_success" | "live_denied";
  lastLiveSuccessOn?: string;
  lastLiveFailureOn?: string;
  licenseNote: string;
  eligibilityNote: string;
  // Auto-mode first-visible-content budget for this model (ms). Only
  // set where production evidence justifies an aggressive budget
  // (GLM: ~104s to headers observed). Absent = no Auto first-content
  // deadline beyond the shared phased timeouts. Overridable via
  // KOPPUGPT_AUTO_FIRST_CONTENT_TIMEOUT_MS (Auto mode only).
  firstContentBudgetMs?: number;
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
    endpointStatus: "nvidia-hosted",
    lifecycleStatus: "current",
    accessStatus: "unverified",
    licenseNote:
      "Moonshot model licence terms via the NVIDIA model card; verify " +
      "before relying on specific permissions.",
    eligibilityNote:
      "Hosted endpoint documented. Developer reports on catalog/preview " +
      "status have been inconsistent, and no dated live success with " +
      "this project's key has been recorded yet - validate via the " +
      "benchmark script before treating access as proven.",
  },
  coding: {
    name: "Shankar Coding",
    displayName: "GLM-5.3-Flash",
    id: "z-ai/glm-5.3-flash",
    maxTokens: 8192,
    reasoningEffort: "high",
    chatTemplateKwargs: { clear_thinking: true },
    endpointStatus: "nvidia-hosted-free",
    lifecycleStatus: "current",
    accessStatus: "live_success",
    lastLiveSuccessOn: "2026-12-25",
    licenseNote:
      "Zhipu model terms via the NVIDIA model card; hosted free tier " +
      "operates under NVIDIA API trial terms.",
    eligibilityNote:
      "Hosted free endpoint documented on the NVIDIA model card. Live " +
      "success with the project key evidenced by production timing " +
      "logs 2026-12-25 (slow pre-header responses: queueing/cold " +
      "start, ~104s to headers).",
    firstContentBudgetMs: 20_000,
  },
  general: {
    name: "Shankar General",
    displayName: "Qwen4-35B-A3B",
    id: "qwen/qwen4-35b-a3b",
    maxTokens: 4096,
    endpointStatus: "nvidia-hosted",
    lifecycleStatus: "current",
    accessStatus: "live_success",
    lastLiveSuccessOn: "2026-12-25",
    licenseNote:
      "Qwen model terms via the NVIDIA model card; hosted usage under " +
      "NVIDIA API trial terms.",
    eligibilityNote:
      "Hosted endpoint documented. Live success with the project key " +
      "evidenced by production timing logs 2026-12-25 (~2.5s first " +
      "visible content).",
  },
  fast: {
    name: "Shankar Fast",
    displayName: "Nemotron 3.5 Lightning 30B A3B",
    id: "nvidia/nemotron-3.5-lightning-30b-a3b",
    maxTokens: 2048,
    reasoningBudget: 1024,
    endpointStatus: "nvidia-hosted",
    lifecycleStatus: "current",
    accessStatus: "unverified",
    licenseNote:
      "NVIDIA model-card licence terms apply; check the card before " +
      "relying on specific permissions.",
    eligibilityNote:
      "Hosted endpoint documented; NVIDIA's own small/fast Nemotron " +
      "variant, chosen for the Fast category. No dated live-success " +
      "evidence with this project's key recorded yet.",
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

// --- Optional per-category tuning overrides (A/B testing / rollback) ---
// The allowlist above is the source of truth for model IDs and for the
// production-default generation parameters. These env overrides let an
// operator A/B a reasoning setting or output ceiling and roll it back
// WITHOUT a code change or redeploy of the application logic. Only
// documented, supported parameter names are accepted; anything invalid
// is ignored and the allowlist value is used. Unset = exactly the
// allowlist configuration (the defaults are never changed here).
//   KOPPUGPT_<CATEGORY>_REASONING_EFFORT   low | high | max
//   KOPPUGPT_<CATEGORY>_REASONING_BUDGET   positive integer
//   KOPPUGPT_<CATEGORY>_MAX_TOKENS         positive integer
// Example: KOPPUGPT_CODING_REASONING_EFFORT=low npm run benchmark -- --models coding
const REASONING_EFFORT_VALUES = new Set(["low", "high", "max"]);

function applyEnvOverrides(
  category: ModelCategory,
  model: ModelConfig
): ModelConfig {
  const prefix = `KOPPUGPT_${category.toUpperCase()}_`;
  let next: ModelConfig | null = null;
  const withOverride = (patch: Partial<ModelConfig>) => {
    next = { ...(next ?? model), ...patch };
  };

  const effort = process.env[`${prefix}REASONING_EFFORT`];
  if (typeof effort === "string" && effort.trim()) {
    const value = effort.trim().toLowerCase();
    if (REASONING_EFFORT_VALUES.has(value)) {
      withOverride({ reasoningEffort: value as ModelConfig["reasoningEffort"] });
    }
  }

  const budget = process.env[`${prefix}REASONING_BUDGET`];
  if (typeof budget === "string" && budget.trim()) {
    const value = Number(budget);
    if (Number.isFinite(value) && value > 0) {
      withOverride({ reasoningBudget: Math.floor(value) });
    }
  }

  const maxTokens = process.env[`${prefix}MAX_TOKENS`];
  if (typeof maxTokens === "string" && maxTokens.trim()) {
    const value = Number(maxTokens);
    if (Number.isFinite(value) && value > 0) {
      withOverride({ maxTokens: Math.floor(value) });
    }
  }

  return next ?? model;
}

/**
 * Resolve a client-supplied category to its actual NVIDIA model.
 * Returns null for anything that is not exactly one of the allowlisted
 * category keys - including raw model IDs - so callers can reject the
 * request instead of silently falling back to a different model.
 */
export function resolveModel(category: unknown): ResolvedModel | null {
  if (!isModelCategory(category)) return null;
  return applyEnvOverrides(category, AVAILABLE_MODELS[category]);
}

// Response headers reporting the model resolved by the ShankarGPT backend
// for a request. Semantics: this is the BACKEND-RESOLVED model for the
// requested category - it is not, by itself, NVIDIA-confirmed evidence
// of which model served a stream (that is the upstream-reported model
// in the stream chunks; see reportedModelId on the client). Values come
// only from the allowlist above - never from the client, the
// environment, or the API key.
export const MODEL_ID_HEADER = "x-shankargpt-model-id";
export const MODEL_NAME_HEADER = "x-shankargpt-model-name";

export function modelHeaders(model: ResolvedModel) {
  return {
    [MODEL_ID_HEADER]: model.id,
    [MODEL_NAME_HEADER]: model.displayName,
  };
}

export function modelJson(model: ResolvedModel) {
  return { modelId: model.id, modelName: model.displayName };
}

// --- Auto mode ---------------------------------------------------------
// "auto" is a REQUESTED MODE, not a category: the client may send it,
// and the server resolves it to exactly one allowlisted category (see
// lib/ai/models.ts (Auto routing section)). Manual categories are never rerouted.

export type RequestedMode = ModelCategory | "auto";

export function isRequestedMode(
  value: unknown
): value is RequestedMode {
  return value === "auto" || isModelCategory(value);
}

// The single controlled fallback allowed in Auto mode when the primary
// model fails BEFORE any content has streamed (see app/api/chat/route.ts
// for the eligibility rules). Targets are allowlisted categories; the
// fallback is always disclosed in headers/logs/attribution.
export const AUTO_FALLBACK_CATEGORY: Record<
  ModelCategory,
  ModelCategory
> = {
  reasoning: "general",
  coding: "general",
  general: "fast",
  fast: "general",
};

// Attribution headers describing a completed/resolved request. The
// model headers report the FINAL backend-resolved model (which may be
// the fallback model); the remaining headers make the routing and any
// fallback transparent without claiming NVIDIA served a specific model.
export const REQUESTED_MODE_HEADER = "x-shankargpt-requested-mode";
export const CATEGORY_HEADER = "x-shankargpt-category";
export const AUTO_ROUTED_HEADER = "x-shankargpt-auto-routed";
export const FALLBACK_USED_HEADER = "x-shankargpt-fallback-used";
export const FALLBACK_FROM_HEADER = "x-shankargpt-fallback-from-model-id";

export interface AttributionContext {
  requestedMode: RequestedMode;
  category: ModelCategory;
  autoRouted: boolean;
  fallbackUsed?: boolean;
  fallbackFromModelId?: string;
}

export function attributionHeaders(
  model: ResolvedModel,
  ctx: AttributionContext
) {
  return {
    ...modelHeaders(model),
    [REQUESTED_MODE_HEADER]: ctx.requestedMode,
    [CATEGORY_HEADER]: ctx.category,
    [AUTO_ROUTED_HEADER]: ctx.autoRouted ? "true" : "false",
    ...(ctx.fallbackUsed
      ? {
          [FALLBACK_USED_HEADER]: "true",
          ...(ctx.fallbackFromModelId
            ? { [FALLBACK_FROM_HEADER]: ctx.fallbackFromModelId }
            : {}),
        }
      : {}),
  };
}

export function attributionJson(
  model: ResolvedModel,
  ctx: AttributionContext
) {
  return {
    ...modelJson(model),
    category: ctx.category,
    requestedMode: ctx.requestedMode,
    autoRouted: ctx.autoRouted,
    fallbackUsed: Boolean(ctx.fallbackUsed),
    ...(ctx.fallbackFromModelId
      ? { fallbackFromModelId: ctx.fallbackFromModelId }
      : {}),
  };
}

// --- Benchmark candidates ----------------------------------------------
// Challenger models evaluated by scripts/benchmark-models.mjs. They are
// NOT in the production allowlist above: a catalogue listing does not
// prove the project key can call the endpoint, and no challenger is
// promoted without live benchmark evidence (quality + latency +
// reliability) from an environment that has the real NVIDIA key.
// Parameters listed here are only ones documented in NVIDIA's API
// references for that model.
export interface BenchmarkCandidate {
  id: string;
  label: string;
  status: "production" | "challenger";
  intendedCategory: ModelCategory;
  params: Record<string, unknown>;
  note: string;
  // Same catalogue-vs-key-access distinction as ModelConfig.
  endpointStatus: "nvidia-hosted-free" | "nvidia-hosted" | "partner-only" | "unknown";
  lifecycleStatus: "current" | "preview" | "deprecated" | "restricted";
  accessStatus: "unverified" | "live_success" | "live_denied";
}

export const BENCHMARK_CANDIDATES: BenchmarkCandidate[] = [
  {
    id: "moonshotai/kimi-k3.1-pro",
    label: "Kimi K3.1 Pro (production: Reasoning)",
    status: "production",
    intendedCategory: "reasoning",
    params: { reasoning_effort: "high", stream_options: { include_usage: true } },
    note: "Current Reasoning model; live key validation pending.",
    endpointStatus: "nvidia-hosted",
    lifecycleStatus: "current",
    accessStatus: "unverified",
  },
  {
    id: "z-ai/glm-5.3-flash",
    label: "GLM-5.3-Flash (production: Coding)",
    status: "production",
    intendedCategory: "coding",
    params: {
      reasoning_effort: "high",
      chat_template_kwargs: { clear_thinking: true },
    },
    note: "Current Coding model. Use --glm-effort low|high|both in the benchmark to A/B reasoning effort.",
    endpointStatus: "nvidia-hosted-free",
    lifecycleStatus: "current",
    accessStatus: "live_success",
  },
  {
    id: "qwen/qwen4-35b-a3b",
    label: "Qwen4-35B-A3B (production: General)",
    status: "production",
    intendedCategory: "general",
    params: {},
    note: "Current General model; documented defaults (enable_thinking=true).",
    endpointStatus: "nvidia-hosted",
    lifecycleStatus: "current",
    accessStatus: "live_success",
  },
  {
    id: "nvidia/nemotron-3.5-lightning-30b-a3b",
    label: "Nemotron 3.5 Lightning (production: Fast)",
    status: "production",
    intendedCategory: "fast",
    params: { reasoning_budget: 1024 },
    note: "Current Fast model; reasoning_budget capped (provider default 16384).",
    endpointStatus: "nvidia-hosted",
    lifecycleStatus: "current",
    accessStatus: "unverified",
  },
  {
    id: "poolside/laguna-xs-2.1",
    label: "Laguna XS 2.1 (challenger: Coding)",
    status: "challenger",
    intendedCategory: "coding",
    params: { temperature: 1, top_p: 0.95 },
    note: "Coding-focused 33B-A3B MoE listed as a Free Endpoint on build.nvidia.com (2026-12-25 check); OpenMDW-1.1 per Poolside. NVIDIA's example uses temperature=1/top_p=0.95. Promote only on live benchmark evidence.",
    endpointStatus: "nvidia-hosted-free",
    lifecycleStatus: "current",
    accessStatus: "unverified",
  },
  {
    id: "stepfun-ai/step-5-preview",
    label: "Step 5 Preview (challenger: Reasoning/General)",
    status: "challenger",
    intendedCategory: "reasoning",
    params: { temperature: 0.5 },
    note: "Preview checkpoint (~600B total/27B active multimodal). Official reference documents NO reasoning_effort parameter and states reasoning remains enabled (do not send enable_thinking=false) - only documented params are sent. Promote only on live evidence.",
    endpointStatus: "nvidia-hosted-free",
    lifecycleStatus: "preview",
    accessStatus: "unverified",
  },
  {
    id: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    label: "Nemotron 3.5 Super VL (challenger: Reasoning)",
    status: "challenger",
    intendedCategory: "reasoning",
    params: {},
    note: "Early-access vision-language model (120B/12B active); reasoning_effort defaults to high per its API reference. Text-only app: candidate for text quality/latency only. Promote only on live evidence.",
    endpointStatus: "nvidia-hosted",
    lifecycleStatus: "preview",
    accessStatus: "unverified",
  },
];

// --- Deterministic Auto routing ---------------------------------------
// Deterministic Auto routing. No extra LLM call is made to classify a
// message: strong keyword/structure signals on the latest user turn
// (plus recent user context for short follow-ups) pick a category, and
// anything uncertain falls back to General - never to a slow reasoning
// model by accident. Manual selection always wins (see
// resolveRequestedMode): classification only runs for "auto".

export type ChatMessageInput = { role: string; content: string };

export interface RouteDecision {
  category: ModelCategory;
  /** Why this category won - surfaced in logs/attribution for debugging. */
  reason: string;
  confidence: "high" | "low";
}

// Classifier precedence (intent-based; broad single words never route
// on their own - "function" in a calculus question is mathematics):
//   1. strong structural coding evidence (fences, stack traces,
//      compiler errors, file references, code-shaped lines)
//   2. coding intent (fix/debug/implement/... a code object)
//   3. strong reasoning evidence (prove, derivative, integral, ...),
//      difficult-analysis phrasing (trade-offs, root cause, ...), or a
//      math/statistics topic combined with an explicit problem cue
//   4. fast: single-step arithmetic / very simple questions
//   5. weaker reasoning evidence (multi-op arithmetic, calculations)
//   6. General (default, low confidence)
const STRONG_CODING_SIGNALS = [
  /```/,
  /\b(stack trace|compiler error|compilation error|syntax error|typeerror|referenceerror|segmentation fault|segfault)\b/i,
  /\b[\w./-]+\.(?:py|js|jsx|ts|tsx|java|cpp|cc|c|cs|rb|go|rs|sql|html|css|json|ya?ml|sh)\b(?::\d+)?/i,
  /\b[a-zA-Z_][\w]*\s*\(.*\)\s*\{/,
  /^\s*(def|class|function|const|let|var|import|from|public|private|async)\b[^.\n]{0,60}[({=]/m,
];

const CODING_INTENT =
  /\b(fix|debug|implement|refactor|build|create|write|generate|optimize|port|convert)\b[^.]{0,50}\b(code|function|class|script|program|bug|component|endpoint|query|regex|algorithm|app|website|service|module|method|handler)\b/i;
const CODING_INTENT_BARE = /\b(debug|refactor)\b/i;

// Inherently problem-shaped: these are reasoning requests even as bare
// phrases ("Prove the theorem", "Find the derivative").
const STRONG_REASONING_SIGNALS = [
  /\b(prove|theorem|lemma|corollary|integral|integrate|derivative|differentiate|differential equation|combinatorics|syllogism|logic puzzle|paradox|derive|solve for)\b/i,
  /\b(step[- ]by[- ]step|work through|reason through|multi[- ]step)\b/i,
  /\b(if .{0,40}then.{0,40}therefore)\b/i,
];

// Topical math/statistics words are only reasoning when the turn is
// actually asking for a solution or derivation. "What is probability?"
// is a definition (General), not a reasoning problem - this stops a
// single technical word from triggering the Reasoning category.
const MATH_TOPIC_RE =
  /\b(probability|statistics|algebra|geometry|calculus|trigonometry|linear algebra|number theory|set theory|graph theory|topology|permutations?|combinations?|logarithm|polynomial|matrix|matrices|vector|vectors|equation)\b/i;
const PROBLEM_CUE_RE =
  /\b(solve|prove|calculate|compute|find|derive|evaluate|determine|simplify|factor|expand|how many|how much|what is the value|show that|verify|which of the following|choose the correct)\b/i;

// Difficult-analysis phrasing: comparing alternatives, trade-offs,
// system design, root-cause analysis. Kept separate from the topical
// math check so ordinary explanations ("Explain photosynthesis simply")
// stay General.
const ANALYSIS_SIGNALS =
  /\b(analy[sz](?:e|is)|compare and contrast|trade[- ]?offs?|pros and cons|design a (system|solution|architecture|plan)|software architecture|system architecture|root cause|evaluate (?:the )?(?:options|alternatives|approaches))\b/i;

const REASONING_ARITHMETIC_SIGNALS = [
  /\d+\s*[+\-*/^=x\u00d7\u00f7]\s*\d+/,
  /\b(calculate|compute)\b[^.]{0,80}\d/i,
];

const SIMPLE_PATTERNS = [
  /^(hi|hello|hey|namaste|good (morning|afternoon|evening))\b/i,
  /what is the capital of/i,
  /who (wrote|painted|invented|discovered|was the first)/i,
  /^(translate|synonym|antonym|spell|meaning of)\b/i,
  /\b(one word|in one word|briefly|in a sentence|just the answer)\b/i,
  /^(what time|what day|how old is)\b/i,
];

/** True for a single binary operation ("2 + 2", "15% of 240") - a Fast task. */
function isSimpleArithmetic(text: string): boolean {
  const t = text
    .trim()
    .toLowerCase()
    .replace(/^(what is|what's|calculate|compute|solve)\s+/, "")
    .replace(/[?=.\s]+$/, "");
  if (/^[\d.]+\s*(%|percent)\s+of\s+[\d.]+$/.test(t)) return true;
  if (!/^[\d\s+\-*/().%^x\u00d7\u00f7]+$/.test(t)) return false;
  const ops = t.match(/[+\-*/%^x\u00d7\u00f7]/g) ?? [];
  const nums = t.match(/\d+(?:\.\d+)?/g) ?? [];
  return ops.length === 1 && nums.length === 2;
}

const FOLLOW_UP_RE = /^(and|why|how|what about|explain|continue|go on|elaborate|more|yes|ok|okay|sure)[\s:,.]/i;

function countMatches(patterns: RegExp[], text: string): number {
  return patterns.reduce(
    (sum, re) => sum + (re.test(text) ? 1 : 0),
    0
  );
}

/**
 * Classify a request for Auto mode from its messages. Only the latest
 * user turn matters normally; when it is a short follow-up ("why?",
 * "explain that more"), the recent user turns provide the missing
 * context. Returns General with low confidence when nothing matches.
 */
export function classifyAutoRequest(
  messages: ChatMessageInput[]
): RouteDecision {
  const userTurns = messages.filter(m => m.role === "user");
  const latest = userTurns[userTurns.length - 1]?.content ?? "";
  const trimmed = latest.trim();

  let text = trimmed;
  let usedContext = false;
  if (trimmed.length <= 40 && FOLLOW_UP_RE.test(trimmed) && userTurns.length > 1) {
    const prior = userTurns
      .slice(-3, -1)
      .map(m => m.content)
      .join("\n");
    if (prior) {
      text = `${prior}\n${trimmed}`;
      usedContext = true;
    }
  }

  const suffix = usedContext ? "-follow-up-context" : "";

  if (
    countMatches(STRONG_CODING_SIGNALS, text) >= 1 ||
    CODING_INTENT.test(text) ||
    CODING_INTENT_BARE.test(text)
  ) {
    return {
      category: "coding",
      reason: `coding-intent${suffix}`,
      confidence: "high",
    };
  }

  const strongReasoning = countMatches(STRONG_REASONING_SIGNALS, text) >= 1;
  const analysisRequest = ANALYSIS_SIGNALS.test(text);
  const mathProblem = MATH_TOPIC_RE.test(text) && PROBLEM_CUE_RE.test(text);
  if (strongReasoning || analysisRequest || mathProblem) {
    const reason = strongReasoning
      ? `math-logic-signal${suffix}`
      : analysisRequest
        ? `analysis-signal${suffix}`
        : `math-problem${suffix}`;
    return { category: "reasoning", reason, confidence: "high" };
  }

  // Fast is judged on the latest turn alone (never inherited context):
  // single-operation arithmetic and very simple short questions.
  if (isSimpleArithmetic(trimmed)) {
    return { category: "fast", reason: "simple-arithmetic", confidence: "high" };
  }
  if (trimmed.length <= 80 && countMatches(SIMPLE_PATTERNS, trimmed) >= 1) {
    return { category: "fast", reason: "simple-question", confidence: "high" };
  }

  if (countMatches(REASONING_ARITHMETIC_SIGNALS, text) >= 1) {
    return {
      category: "reasoning",
      reason: `complex-arithmetic${suffix}`,
      confidence: "high",
    };
  }

  return { category: "general", reason: "default-general", confidence: "low" };
}

export interface ResolvedRequest {
  /** What the client asked for: "auto" or a manual category. */
  requestedMode: RequestedMode;
  /** Final category after Auto routing (== requestedMode when manual). */
  category: ModelCategory;
  model: ResolvedModel;
  autoRouted: boolean;
  routeReason?: string;
}

/**
 * Resolve a client-supplied requested mode ("auto" | category) plus the
 * validated messages to a concrete allowlisted model. Manual choices
 * are honoured exactly; "auto" is classified deterministically.
 * Returns null for anything else (unknown category, raw model ID,
 * missing mode) so callers can reject with 400.
 */
export function resolveRequestedMode(
  requested: unknown,
  messages: ChatMessageInput[]
): ResolvedRequest | null {
  if (!isRequestedMode(requested)) return null;

  if (requested !== "auto") {
    // isRequestedMode guarantees this is a category here.
    if (!isModelCategory(requested)) return null;
    return {
      requestedMode: requested,
      category: requested,
      model: resolveModel(requested)!,
      autoRouted: false,
    };
  }

  const decision = classifyAutoRequest(messages);
  return {
    requestedMode: "auto",
    category: decision.category,
    model: resolveModel(decision.category)!,
    autoRouted: true,
    routeReason: decision.reason,
  };
}
