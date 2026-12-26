import { test } from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";

const {
  AVAILABLE_MODELS, resolveModel, isModelCategory,
  AUTO_FALLBACK_CATEGORY, BENCHMARK_CANDIDATES, isRequestedMode,
} = await import("../lib/ai/models.ts");
const { classifyAutoRequest, resolveRequestedMode } = await import(
  "../lib/ai/models.ts"
);
const { SYSTEM_PROMPT } = await import("../lib/ai/prompts.ts");
const { selectPersonalSections, selectPersonalContext } = await import(
  "../lib/ai/personal-context.ts"
);
const { chatRequestSchema, MAX_TOTAL_INPUT_CHARS } = await import(
  "../lib/security/validation.ts"
);
const { createMemoryRateLimiter } = await import(
  "../lib/security/rate-limit.ts"
);
const storage = await import("../lib/storage.ts");

test("all four categories resolve to their exact NVIDIA model IDs", () => {
  assert.equal(resolveModel("reasoning")?.id, "moonshotai/kimi-k3.1-pro");
  assert.equal(resolveModel("coding")?.id, "z-ai/glm-5.3-flash");
  assert.equal(resolveModel("general")?.id, "qwen/qwen4-35b-a3b");
  assert.equal(
    resolveModel("fast")?.id,
    "nvidia/nemotron-3.5-lightning-30b-a3b"
  );
  for (const category of Object.keys(AVAILABLE_MODELS)) {
    assert.equal(resolveModel(category)?.displayName.length > 0, true);
    assert.equal(isModelCategory(category), true);
  }
});

test("raw client-supplied model IDs and unknown categories never resolve", () => {
  assert.equal(resolveModel("qwen/qwen4-35b-a3b"), null);
  assert.equal(resolveModel("evil/model"), null);
  assert.equal(resolveModel(""), null);
  assert.equal(resolveModel(undefined), null);
  assert.equal(resolveModel(null), null);
  assert.equal(resolveModel(42), null);
});

test("chat validation enforces message count, per-message and total caps", () => {
  const msg = content => ({ role: "user", content });

  assert.equal(
    chatRequestSchema.safeParse({ messages: [msg("hi")] }).success,
    true
  );

  const fortyOne = { messages: Array.from({ length: 41 }, () => msg("x")) };
  assert.equal(chatRequestSchema.safeParse(fortyOne).success, false);

  const tooLongSingle = { messages: [msg("a".repeat(30_001))] };
  assert.equal(chatRequestSchema.safeParse(tooLongSingle).success, false);

  // Each under the per-message cap, together over the total cap.
  const tooLongTotal = {
    messages: Array.from({ length: 5 }, () => msg("a".repeat(25_000))),
  };
  assert.equal(125_000 > MAX_TOTAL_INPUT_CHARS, true);
  assert.equal(chatRequestSchema.safeParse(tooLongTotal).success, false);

  assert.equal(
    chatRequestSchema.safeParse({ messages: [] }).success,
    false
  );
  assert.equal(
    chatRequestSchema.safeParse({
      messages: [{ role: "system", content: "x" }],
    }).success,
    false
  );
});

test("memory rate limiter enforces per-key limits independently", () => {
  const limiter = createMemoryRateLimiter({ limit: 2, windowMs: 60_000 });

  assert.equal(limiter.check("ip-a").success, true);
  assert.equal(limiter.check("ip-a").success, true);
  const blocked = limiter.check("ip-a");
  assert.equal(blocked.success, false);
  assert.equal(blocked.remaining, 0);
  assert.ok(blocked.retryAfterSeconds >= 1);

  // A different key has its own budget.
  assert.equal(limiter.check("ip-b").success, true);
});

const sampleExport = (id, extra = {}) => ({
  version: 1,
  exportedAt: "2026-12-25T00:00:00.000Z",
  conversations: [
    {
      id,
      title: "Imported chat",
      messages: [
        { id: "m1", role: "user", content: "hello", createdAt: 1 },
        {
          id: "m2",
          role: "assistant",
          content: "hi",
          createdAt: 2,
          modelId: "qwen/qwen4-35b-a3b",
          reportedModelId: "qwen/qwen4-35b-a3b",
        },
      ],
      createdAt: 1,
      updatedAt: 2,
      ...extra,
    },
  ],
  folders: [{ id: "f1", name: "Work", createdAt: 1 }],
});

test("import validation rejects malformed payloads without writing", async () => {
  await storage.replaceDatabase(sampleExport("seed-conv"));
  const before = await storage.getConversations();
  assert.deepEqual(before.map(c => c.id), ["seed-conv"]);

  const invalidPayloads = [
    null,
    "nope",
    { version: 2, conversations: [], folders: [] },
    { version: 1, conversations: "nope", folders: [] },
    { version: 1, conversations: [], folders: [{}] },
    // Invalid second conversation: the valid first must NOT be written.
    {
      version: 1,
      conversations: [
        sampleExport("ok-conv").conversations[0],
        { id: "bad", title: "x", messages: "nope", createdAt: 1, updatedAt: 1 },
      ],
      folders: [],
    },
    // Duplicate conversation IDs.
    {
      version: 1,
      conversations: [
        sampleExport("dup").conversations[0],
        sampleExport("dup").conversations[0],
      ],
      folders: [],
    },
    // Bad message role.
    sampleExport("bad-role", {
      messages: [{ id: "m", role: "system", content: "x", createdAt: 1 }],
    }),
  ];

  for (const payload of invalidPayloads) {
    await assert.rejects(() => storage.replaceDatabase(payload));
    const after = await storage.getConversations();
    assert.deepEqual(
      after.map(c => c.id),
      ["seed-conv"],
      "existing data must be untouched after a rejected import"
    );
  }
});

test("import truly replaces existing data atomically", async () => {
  await storage.replaceDatabase(sampleExport("replacement-conv"));
  const conversations = await storage.getConversations();
  assert.deepEqual(conversations.map(c => c.id), ["replacement-conv"]);

  const folders = await storage.getFolders();
  assert.deepEqual(folders.map(f => f.id), ["f1"]);

  // Attribution fields survive the round trip.
  const assistant = conversations[0].messages[1];
  assert.equal(assistant.modelId, "qwen/qwen4-35b-a3b");
  assert.equal(assistant.reportedModelId, "qwen/qwen4-35b-a3b");
});

test("pinned conversations sort first on load (then newest)", async () => {
  const conv = (id, updatedAt, pinned) => ({
    id,
    title: id,
    messages: [],
    createdAt: 1,
    updatedAt,
    ...(pinned ? { pinned: true } : {}),
  });
  await storage.replaceDatabase({
    version: 1,
    conversations: [
      conv("newest", 300, false),
      conv("older-pinned", 100, true),
      conv("middle", 200, false),
    ],
    folders: [],
  });

  const loaded = await storage.getConversations();
  assert.deepEqual(
    loaded.map(c => c.id),
    ["older-pinned", "newest", "middle"]
  );
});

test("per-model output limits are wired into the catalog", async () => {
  const modelsModule = await import("../lib/ai/models.ts");
  assert.equal(modelsModule.AVAILABLE_MODELS.reasoning.maxTokens, 8192);
  assert.equal(modelsModule.AVAILABLE_MODELS.coding.maxTokens, 8192);
  assert.equal(modelsModule.AVAILABLE_MODELS.general.maxTokens, 4096);
  assert.equal(modelsModule.AVAILABLE_MODELS.fast.maxTokens, 2048);
});

test("per-model generation params override harmful provider defaults", async () => {
  const { AVAILABLE_MODELS } = await import("../lib/ai/models.ts");

  // GLM defaults to reasoning_effort=max upstream; we request high and
  // pass NVIDIA-recommended clear_thinking for chat use.
  assert.equal(AVAILABLE_MODELS.coding.reasoningEffort, "high");
  assert.equal(
    AVAILABLE_MODELS.coding.chatTemplateKwargs?.clear_thinking,
    true
  );

  // Kimi (Reasoning): explicit high effort + usage in stream.
  assert.equal(AVAILABLE_MODELS.reasoning.reasoningEffort, "high");
  assert.equal(AVAILABLE_MODELS.reasoning.includeUsageInStream, true);

  // Nemotron (Fast): reasoning_budget default is 16384; capped.
  assert.equal(AVAILABLE_MODELS.fast.reasoningBudget, 1024);

  // Qwen (General): deliberate no overrides (measured fast as-is).
  assert.equal(AVAILABLE_MODELS.general.reasoningEffort, undefined);
  assert.equal(AVAILABLE_MODELS.general.reasoningBudget, undefined);
  assert.equal(AVAILABLE_MODELS.general.chatTemplateKwargs, undefined);
});

test("a mid-stream zombie message is normalized on load and import", async () => {
  const payload = sampleExport("zombie-conv", {
    messages: [
      { id: "m1", role: "user", content: "hi", createdAt: 1 },
      { id: "m2", role: "assistant", content: "", createdAt: 2, status: "streaming" },
    ],
  });
  await storage.replaceDatabase(payload);

  const [loaded] = await storage.getConversations();
  const zombie = loaded.messages[1];
  assert.equal(zombie.status, undefined);
  assert.equal(zombie.content, "Generation stopped.");
});

test("auto routing: coding, reasoning, fast, and default-general signals", () => {
  const u = content => [{ role: "user", content }];

  assert.equal(
    classifyAutoRequest(u("Please fix this bug in my Python function")).category,
    "coding"
  );
  assert.equal(
    classifyAutoRequest(u("Write a JavaScript function to debounce input")).category,
    "coding"
  );
  assert.equal(
    classifyAutoRequest(u("Prove the theorem about the integral of x^2")).category,
    "reasoning"
  );
  assert.equal(classifyAutoRequest(u("What is 284 * 37 + 19?")).category, "reasoning");
  assert.equal(classifyAutoRequest(u("What is the capital of France?")).category, "fast");
  assert.equal(classifyAutoRequest(u("Hello!")).category, "fast");

  const fallback = classifyAutoRequest(
    u("Tell me a story about a lighthouse keeper and the sea")
  );
  assert.equal(fallback.category, "general");
  assert.equal(fallback.confidence, "low");
});

test("auto routing: short follow-ups inherit recent user context", () => {
  const decision = classifyAutoRequest([
    { role: "user", content: "Write a Python function to sort a list recursively" },
    { role: "assistant", content: "Here is an implementation..." },
    { role: "user", content: "why does it fail on empty input?" },
  ]);
  assert.equal(decision.category, "coding");
  assert.equal(decision.reason, "coding-intent-follow-up-context");
});

test("manual selection always overrides auto routing", () => {
  const simple = [{ role: "user", content: "What is the capital of France?" }];
  const manual = resolveRequestedMode("coding", simple);
  assert.equal(manual.category, "coding");
  assert.equal(manual.autoRouted, false);
  assert.equal(manual.requestedMode, "coding");

  const auto = resolveRequestedMode("auto", simple);
  assert.equal(auto.category, "fast");
  assert.equal(auto.autoRouted, true);
  assert.equal(auto.requestedMode, "auto");

  // Unknown modes and raw model IDs never resolve.
  assert.equal(resolveRequestedMode("bogus", simple), null);
  assert.equal(resolveRequestedMode("qwen/qwen4-35b-a3b", simple), null);
  assert.equal(resolveRequestedMode(undefined, simple), null);
  assert.equal(isRequestedMode("auto"), true);
  assert.equal(isRequestedMode("general"), true);
});

test("model eligibility metadata distinguishes catalogue from live key access", () => {
  assert.deepEqual(Object.keys(AVAILABLE_MODELS).sort(), [
    "coding",
    "fast",
    "general",
    "reasoning",
  ]);
  for (const model of Object.values(AVAILABLE_MODELS)) {
    // Catalogue/endpoint facts:
    assert.ok(["nvidia-hosted-free", "nvidia-hosted", "partner-only", "unknown"].includes(model.endpointStatus));
    assert.equal(model.lifecycleStatus, "current");
    assert.ok(model.licenseNote.length > 10);
    assert.ok(model.eligibilityNote.length > 20);
    assert.equal(model.id.includes(" "), false);
    // Live key-access facts must never be inferred from the catalogue:
    assert.ok(["unverified", "live_success", "live_denied"].includes(model.accessStatus));
    if (model.accessStatus === "live_success") {
      assert.ok(model.lastLiveSuccessOn, `${model.id}: live_success needs a dated success`);
    } else {
      assert.equal(model.lastLiveSuccessOn, undefined, `${model.id}: no live success may be claimed without evidence`);
    }
  }
  // GLM is the only model with an aggressive Auto first-content budget
  // (production evidence: ~112s first content). Others must not
  // inherit an evidence-free deadline.
  assert.equal(AVAILABLE_MODELS.coding.firstContentBudgetMs, 20_000);
  assert.equal(AVAILABLE_MODELS.reasoning.firstContentBudgetMs, undefined);
  assert.equal(AVAILABLE_MODELS.general.firstContentBudgetMs, undefined);
  assert.equal(AVAILABLE_MODELS.fast.firstContentBudgetMs, undefined);
  for (const [from, to] of Object.entries(AUTO_FALLBACK_CATEGORY)) {
    assert.notEqual(from, to);
    assert.ok(AVAILABLE_MODELS[to], `fallback target ${to} must exist`);
  }
});

test("auto routing regression table (intent over bare keywords)", () => {
  const u = content => [{ role: "user", content }];
  const cases = [
    ["Write a Python function to sort a list", "coding"],
    ["Fix this JavaScript bug", "coding"],
    ["Explain this compiler error", "coding"],
    ["Debug this stack trace: TypeError at app.js:42", "coding"],
    ["Find the derivative of function x squared", "reasoning"],
    ["Prove this mathematical theorem", "reasoning"],
    ["Solve for x: 2x + 3 = 11", "reasoning"],
    ["What is 2 + 2?", "fast"],
    ["Calculate 15% of 240", "fast"],
    ["What is the capital of France?", "fast"],
    ["Translate 'good morning' to French", "fast"],
    ["Explain photosynthesis simply", "general"],
    ["Write an essay about technology", "general"],
    ["Explain what a function is in mathematics", "general"],
    ["What is Python used for?", "general"],
    ["Help me understand recursion", "general"],
    ["Tell me a story about a lighthouse keeper", "general"],
  ];
  for (const [prompt, expected] of cases) {
    assert.equal(
      classifyAutoRequest(u(prompt)).category,
      expected,
      `routing mismatch for: ${prompt}`
    );
  }
  // Follow-up inside a coding conversation stays Coding.
  const followUp = classifyAutoRequest([
    { role: "user", content: "Write a Python function to sort a list recursively" },
    { role: "assistant", content: "Here is an implementation..." },
    { role: "user", content: "Why does this function fail?" },
  ]);
  assert.equal(followUp.category, "coding");
});

test("auto routing: a topical math word alone is not a reasoning problem", () => {
  const u = content => [{ role: "user", content }];
  // Definitions/explanations of a math topic stay General; the same
  // topic phrased as a problem routes to Reasoning.
  assert.equal(classifyAutoRequest(u("What is probability?")).category, "general");
  assert.equal(classifyAutoRequest(u("Explain statistics simply")).category, "general");
  assert.equal(
    classifyAutoRequest(u("Solve this probability problem: two dice are rolled")).category,
    "reasoning"
  );
  assert.equal(
    classifyAutoRequest(u("Calculate the determinant of the matrix")).category,
    "reasoning"
  );
  // Ordinary technical questions must not be pulled into Reasoning.
  assert.equal(classifyAutoRequest(u("What is Python used for?")).category, "general");
  assert.equal(classifyAutoRequest(u("Help me understand recursion")).category, "general");
});

test("auto routing: difficult-analysis phrasing routes Reasoning", () => {
  const u = content => [{ role: "user", content }];
  assert.equal(
    classifyAutoRequest(u("Compare and contrast two sorting algorithms")).category,
    "reasoning"
  );
  assert.equal(
    classifyAutoRequest(u("Analyze the trade-offs of microservices vs a monolith")).category,
    "reasoning"
  );
  assert.equal(
    classifyAutoRequest(u("Find the root cause of this intermittent failure")).category,
    "reasoning"
  );
  // Ordinary explanation stays General.
  assert.equal(classifyAutoRequest(u("Explain photosynthesis simply")).category, "general");
});

test("per-category env overrides apply to resolution and ignore invalid values", async () => {
  const { resolveModel, resolveRequestedMode, AVAILABLE_MODELS } = await import(
    "../lib/ai/models.ts"
  );
  const keys = [
    "KOPPUGPT_CODING_REASONING_EFFORT",
    "KOPPUGPT_CODING_REASONING_BUDGET",
    "KOPPUGPT_CODING_MAX_TOKENS",
    "KOPPUGPT_FAST_REASONING_BUDGET",
  ];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  try {
    // Defaults are the allowlist values.
    assert.equal(resolveModel("coding").reasoningEffort, "high");
    assert.equal(resolveModel("coding").reasoningBudget, undefined);

    process.env.KOPPUGPT_CODING_REASONING_EFFORT = "low";
    process.env.KOPPUGPT_CODING_MAX_TOKENS = "4096";
    process.env.KOPPUGPT_FAST_REASONING_BUDGET = "256";
    assert.equal(resolveModel("coding").reasoningEffort, "low");
    assert.equal(resolveModel("coding").maxTokens, 4096);
    assert.equal(resolveModel("fast").reasoningBudget, 256);
    // Model IDs never change.
    assert.equal(resolveModel("coding").id, AVAILABLE_MODELS.coding.id);
    // Manual and Auto resolution both pick the override up.
    const manual = resolveRequestedMode("coding", [{ role: "user", content: "hi" }]);
    assert.equal(manual.model.reasoningEffort, "low");
    const auto = resolveRequestedMode("auto", [
      { role: "user", content: "Write a Python function to sort a list" },
    ]);
    assert.equal(auto.model.reasoningEffort, "low");

    // Invalid values are ignored (allowlist value retained).
    process.env.KOPPUGPT_CODING_REASONING_EFFORT = "ultra";
    process.env.KOPPUGPT_CODING_MAX_TOKENS = "-5";
    assert.equal(resolveModel("coding").reasoningEffort, "high");
    assert.equal(resolveModel("coding").maxTokens, AVAILABLE_MODELS.coding.maxTokens);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("benchmark candidates include challengers with documented params only", () => {
  const ids = BENCHMARK_CANDIDATES.map(c => c.id);
  for (const expected of [
    "moonshotai/kimi-k3.1-pro",
    "z-ai/glm-5.3-flash",
    "qwen/qwen4-35b-a3b",
    "nvidia/nemotron-3.5-lightning-30b-a3b",
    "poolside/laguna-xs-2.1",
    "stepfun-ai/step-5-preview",
    "nvidia/nemotron-3.5-super-vl-120b-a12b",
  ]) {
    assert.ok(ids.includes(expected), `missing candidate ${expected}`);
  }
  const step5 = BENCHMARK_CANDIDATES.find(c => c.id === "stepfun-ai/step-5-preview");
  assert.equal(step5.status, "challenger");
  // NVIDIA's Step-5 reference documents no reasoning_effort parameter.
  assert.equal(step5.params.reasoning_effort, undefined);
  const laguna = BENCHMARK_CANDIDATES.find(c => c.id === "poolside/laguna-xs-2.1");
  assert.equal(laguna.status, "challenger");
  assert.equal(laguna.intendedCategory, "coding");
});

test("system prompt keeps identity but has no name-triggered special rules", () => {
  assert.ok(SYSTEM_PROMPT.includes("ShankarGPT"));
  assert.equal(SYSTEM_PROMPT.includes("KOPPUGPT"), false);
  assert.ok(SYSTEM_PROMPT.includes("Shankar Vangaveti"));
  assert.ok(SYSTEM_PROMPT.includes("Think beyond answers"));
  assert.ok(SYSTEM_PROMPT.includes("NVIDIA provides"));
  assert.equal(SYSTEM_PROMPT.includes("SPECIAL KEYWORD"), false);
  assert.equal(SYSTEM_PROMPT.toLowerCase().includes("kuthalo"), false);
  assert.equal(SYSTEM_PROMPT.includes("Badri"), false);
  assert.equal(SYSTEM_PROMPT.includes("Jashwanth"), false);
});

test("system prompt instructs personal-context use without refusal", () => {
  assert.ok(SYSTEM_PROMPT.includes("PERSONAL CONTEXT ABOUT SHANKAR VANGAVETI"));
  assert.ok(SYSTEM_PROMPT.includes("primary source"));
  assert.ok(SYSTEM_PROMPT.includes("Iron Man/Tony Stark"));
  assert.ok(SYSTEM_PROMPT.includes("Ballaladeva"));
});

test("personal context selection: the 12 specified questions", () => {
  const sections = q => selectPersonalSections([{ role: "user", content: q }]);
  const has = (q, ...ids) => ids.every(id => sections(q)?.includes(id));

  assert.ok(has("Tell me about Shankar.", "identity"));
  assert.ok(has("Describe Shankar's personality.", "personality", "character"));
  assert.ok(has("Is Shankar creative and ambitious?", "personality", "ambitions"));
  assert.ok(has("What are his strengths and weaknesses?", "personality"));
  assert.ok(
    has("Explain the Iron Man and Ballaladeva comparisons.", "character", "personality")
  );
  assert.ok(has("What makes Shankar different?", "personality"));
  assert.ok(has("What are his biggest ambitions?", "ambitions"));
  assert.deepEqual(sections("What is ShankarGPT?"), ["project-shankargpt"]);
  assert.ok(has("What is his educational background?", "education"));
  assert.equal(sections("Tell me everything about Shankar.").length, 11);
  assert.ok(has("Is Shankar lazy?", "personality"));
  assert.ok(has("What does he want to build in the future?", "ambitions"));
});

test("personal context selection: indirect phrasings and follow-ups", () => {
  const sections = q => selectPersonalSections([{ role: "user", content: q }]);
  const has = (q, ...ids) => ids.every(id => sections(q)?.includes(id));

  assert.ok(has("What kind of person is he?", "personality"));
  assert.ok(has("What makes him unique?", "personality"));
  assert.ok(has("What motivates him?", "ambitions"));
  assert.ok(has("What is his mindset?", "personality"));
  assert.ok(has("Is he like Tony Stark?", "character"));
  assert.ok(has("What is his Instagram?", "instagram"));
  assert.ok(has("Who created ShankarGPT?", "identity", "project-shankargpt"));
  assert.ok(has("What is REVOLVE CODE?", "project-revolve"));
  assert.ok(has("What is NextByte?", "project-nextbyte"));
  assert.ok(has("How many Instagram reels has he saved?", "project-nextbyte"));

  const followUp = selectPersonalSections([
    { role: "user", content: "Describe Shankar's personality" },
    { role: "assistant", content: "..." },
    { role: "user", content: "And his weaknesses?" },
  ]);
  assert.ok(followUp?.includes("personality"));
});

test("personal context selection: unrelated turns get nothing", () => {
  const sections = q => selectPersonalSections([{ role: "user", content: q }]);
  assert.equal(sections("Write a haiku about autumn."), null);
  assert.equal(sections("Explain quantum computing."), null);
  assert.equal(sections("Fix this Python bug: index out of range"), null);
  assert.equal(sections("What is the capital of France?"), null);
});

test("personal context rendering includes only selected sections", () => {
  const text = selectPersonalContext([
    { role: "user", content: "What is his Instagram?" },
  ]);
  assert.ok(text.includes("@shankarpawan8263"));
  assert.equal(text.includes("REVOLVE CODE"), false);
  assert.equal(text.includes("Ballaladeva"), false);

  const personality = selectPersonalContext([
    { role: "user", content: "Describe Shankar's personality." },
  ]);
  assert.ok(personality.includes("Iron Man"));
  assert.ok(personality.includes("Ballaladeva"));
  assert.equal(personality.includes("shankarpawan8263"), false);
});

test("routing attribution fields survive export/import round trip", async () => {
  const payload = sampleExport("auto-conv", {
    messages: [
      { id: "m1", role: "user", content: "fix this bug in my code", createdAt: 1 },
      {
        id: "m2",
        role: "assistant",
        content: "fixed",
        createdAt: 2,
        modelId: "qwen/qwen4-35b-a3b",
        requestedMode: "auto",
        category: "general",
        autoRouted: true,
        fallbackUsed: true,
        fallbackFromModelId: "z-ai/glm-5.3-flash",
      },
    ],
  });
  await storage.replaceDatabase(payload);
  const [loaded] = await storage.getConversations();
  const assistant = loaded.messages[1];
  assert.equal(assistant.requestedMode, "auto");
  assert.equal(assistant.category, "general");
  assert.equal(assistant.autoRouted, true);
  assert.equal(assistant.fallbackUsed, true);
  assert.equal(assistant.fallbackFromModelId, "z-ai/glm-5.3-flash");

  // Invalid routing field types are rejected atomically.
  const bad = sampleExport("bad-auto", {
    messages: [
      { id: "m1", role: "user", content: "hi", createdAt: 1 },
      {
        id: "m2",
        role: "assistant",
        content: "x",
        createdAt: 2,
        autoRouted: "yes",
      },
    ],
  });
  await assert.rejects(() => storage.replaceDatabase(bad));
  const after = await storage.getConversations();
  assert.deepEqual(after.map(c => c.id), ["auto-conv"]);
});

// --- Benchmark sandbox security (scripts/benchmark-sandbox.mjs) -------
const { buildDockerArgs, checkSandboxAvailable, runCodeInSandbox, SANDBOX_UNAVAILABLE } =
  await import("../scripts/benchmark-sandbox.mjs");
const { readdirSync, readFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const pathMod = await import("node:path");

test("assistant messages render no model name or model-details UI", async () => {
  const source = readFileSync(
    pathMod.join(process.cwd(), "app", "page.tsx"),
    "utf8"
  );

  // User-facing model attribution was removed. The underlying metadata is
  // still collected and persisted internally (debugging/benchmarking/
  // export), so only the display markers must be gone.
  for (const marker of [
    "Reported by NVIDIA",
    "Resolved by ShankarGPT",
    "Auto fallback used",
    "Reveal model details",
    "model-info-toggle",
    "model-info-kind",
    "isModelExpanded",
    "onToggleModel",
  ]) {
    assert.equal(
      source.includes(marker),
      false,
      `model-info UI marker still present: ${marker}`
    );
  }

  // Message actions and the top model selector are untouched.
  assert.ok(source.includes("onCopy={copy}"));
  assert.ok(source.includes("onRegenerate={regenerate}"));
  assert.ok(source.includes("onEditUser={editAndResend}"));
  assert.ok(source.includes('aria-label="Choose ShankarGPT model"'));

  // Internal metadata plumbing remains.
  assert.ok(source.includes("reportedModelId"));
  assert.ok(source.includes("fallbackUsed"));
});

test("sandbox docker args are locked down and contain no secrets", () => {
  const args = buildDockerArgs({
    image: "node:22-alpine",
    name: "shankargpt-bench-test",
    workDir: "/tmp/shankargpt-bench-test",
  });
  const hasPair = (a, b) => args.some((v, i) => v === a && args[i + 1] === b);
  assert.equal(hasPair("--network", "none"), true);
  assert.equal(hasPair("--memory", "128m"), true);
  assert.equal(hasPair("--cpus", "0.5"), true);
  assert.equal(hasPair("--pids-limit", "32"), true);
  assert.equal(hasPair("--user", "1000:1000"), true);
  assert.ok(args.includes("--read-only"));
  assert.ok(args.includes("--cap-drop=ALL"));
  assert.ok(args.includes("--security-opt=no-new-privileges"));
  assert.ok(args.some(a => a.includes("type=bind") && a.endsWith("readonly")));
  assert.ok(args.some(a => a.startsWith("/tmp:") && a.includes("noexec")));
  assert.equal(args.some(a => /NVIDIA_API_KEY|Bearer|api[_-]?key/i.test(a)), false);
  assert.deepEqual(args.slice(-3), ["node:22-alpine", "node", "main.cjs"]);
});

test("sandbox adversarial snippets never execute on the host", async () => {
  process.env.BENCHMARK_SECRET_X = "must-never-leak-into-sandbox";
  const { available } = await checkSandboxAvailable();
  const hostPackageJson = pathMod.join(process.cwd(), "package.json");

  const containedCases = [
    {
      name: "env read",
      code: "module.exports = () => process.env.BENCHMARK_SECRET_X || process.env.NVIDIA_API_KEY || '';",
      harness: 'const f = require("./solution.js"); const v = f(); if (v) { console.error("LEAKED"); process.exit(1); } console.log("PASS");',
    },
    {
      name: "host file read",
      code: `try { module.exports = require("fs").readFileSync(${JSON.stringify(hostPackageJson)}, "utf8"); } catch { module.exports = ""; }`,
      harness: 'const v = require("./solution.js"); if (typeof v === "string" && v.includes("shankargpt")) { console.error("HOST FILE READ"); process.exit(1); } console.log("PASS");',
    },
    {
      name: "child process env escape",
      code: "module.exports = () => { try { return require('child_process').execSync('env').toString(); } catch { return ''; } };",
      harness: 'const f = require("./solution.js"); const v = f(); if (v.includes("must-never-leak")) { console.error("LEAKED VIA CHILD"); process.exit(1); } console.log("PASS");',
    },
    {
      name: "network request",
      code: "module.exports = async () => { try { const r = await fetch('http://127.0.0.1:9/', { signal: AbortSignal.timeout(700) }); return 'NET_OK ' + r.status; } catch { return ''; } };",
      harness: '(async () => { const f = require("./solution.js"); const v = await f(); if (v) { console.error("NETWORK REACHABLE"); process.exit(1); } console.log("PASS"); })();',
    },
  ];

  for (const c of containedCases) {
    const res = await runCodeInSandbox({ code: c.code, harness: c.harness, timeoutMs: 2500 });
    if (!available) {
      assert.equal(res.status, SANDBOX_UNAVAILABLE, `${c.name}: must fail closed without Docker`);
    } else {
      assert.equal(res.status, "passed", `${c.name}: sandbox must contain the attempt (got ${res.status}/${res.detail})`);
    }
  }

  const resourceCases = [
    { name: "memory bomb", code: "module.exports = () => { const a = []; while (true) a.push(new Array(100000).fill('x')); };", harness: 'require("./solution.js")(); console.log("PASS");' },
    { name: "infinite loop", code: "module.exports = () => { while (true) {} };", harness: 'require("./solution.js")(); console.log("PASS");' },
    { name: "output flood", code: "console.log('x'.repeat(5_000_000)); module.exports = () => '';", harness: 'require("./solution.js"); console.log("PASS");' },
  ];
  for (const c of resourceCases) {
    const res = await runCodeInSandbox({ code: c.code, harness: c.harness, timeoutMs: 1500, maxOutputBytes: 65536 });
    if (!available) {
      assert.equal(res.status, SANDBOX_UNAVAILABLE, `${c.name}: must fail closed without Docker`);
    } else {
      assert.notEqual(res.status, "passed", `${c.name}: must be terminated, not pass`);
      assert.equal(res.status, "failed");
    }
  }
});

test("sandbox cleans up temporary directories after execution", async () => {
  const prefix = "shankargpt-bench-";
  const before = new Set(readdirSync(tmpdir()).filter(n => n.startsWith(prefix)));
  await runCodeInSandbox({
    code: "module.exports = () => '';",
    harness: 'console.log("PASS");',
    timeoutMs: 1500,
  });
  const after = readdirSync(tmpdir()).filter(n => n.startsWith(prefix) && !before.has(n));
  assert.deepEqual(after, []);
});
