import { test } from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";

const { AVAILABLE_MODELS, resolveModel, isModelCategory } = await import(
  "../lib/ai/models.ts"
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
