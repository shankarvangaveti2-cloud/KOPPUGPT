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
  assert.equal(decision.reason, "follow-up-coding-context");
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

test("model eligibility metadata and auto fallback map are consistent", () => {
  assert.deepEqual(Object.keys(AVAILABLE_MODELS).sort(), [
    "coding",
    "fast",
    "general",
    "reasoning",
  ]);
  for (const model of Object.values(AVAILABLE_MODELS)) {
    assert.equal(model.availability, "nvidia-hosted");
    assert.ok(model.endpointVerifiedOn.length > 0);
    assert.ok(model.eligibilityNote.length > 20);
    assert.equal(model.id.includes(" "), false);
  }
  for (const [from, to] of Object.entries(AUTO_FALLBACK_CATEGORY)) {
    assert.notEqual(from, to);
    assert.ok(AVAILABLE_MODELS[to], `fallback target ${to} must exist`);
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
  assert.ok(SYSTEM_PROMPT.includes("Shankar Vangaveti"));
  assert.ok(SYSTEM_PROMPT.includes("Think beyond answers"));
  assert.ok(SYSTEM_PROMPT.includes("NVIDIA provides"));
  assert.equal(SYSTEM_PROMPT.includes("SPECIAL KEYWORD"), false);
  assert.equal(SYSTEM_PROMPT.toLowerCase().includes("kuthalo"), false);
  assert.equal(SYSTEM_PROMPT.includes("Badri"), false);
  assert.equal(SYSTEM_PROMPT.includes("Jashwanth"), false);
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
