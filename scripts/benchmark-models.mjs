// ShankarGPT model benchmark utility.
//
// Runs identical synthetic prompts against candidate NVIDIA models
// through the real streaming chat-completions endpoint and writes a
// structured JSON report (latency percentiles, throughput, reliability,
// and objectively checked correctness - including executing generated
// code against tests for the coding prompts).
//
// SECURITY: model-generated code is executed ONLY inside the locked
// down Docker sandbox in ./benchmark-sandbox.mjs (no network, empty
// environment, read-only, resource limits). If Docker/the pinned
// image is unavailable, code checks are reported as
// "not_executed_sandbox_unavailable" - never run on the host and
// never counted as model failures.
//
// Usage:
//   NVIDIA_API_KEY=... npm run benchmark -- --dry-run          # plan only, no network/key needed
//   NVIDIA_API_KEY=... npm run benchmark                        # all candidates, 1 rep (exploratory!)
//   NVIDIA_API_KEY=... npm run benchmark -- --reps 5 --models production
//   NVIDIA_API_KEY=... npm run benchmark -- --glm-effort low   # GLM reasoning A/B
//   NVIDIA_API_KEY=... npm run benchmark -- --kimi-effort both # Kimi low vs high
//   NVIDIA_API_KEY=... npm run benchmark -- --nemotron-budget 256  # Fast budget A/B
//
// The key is read from the environment only, sent only as the
// Authorization header to the chat endpoint, never passed to the
// sandbox, and never written to the report or logs. Prompts are fixed
// synthetic benchmarks - never real user data. This tool talks to
// NVIDIA directly (not via /api/chat), so run it sparingly:
// candidates x prompts x reps requests, sequentially.
//
// Confidence: 1 rep per prompt is EXPLORATORY. Promotion-grade
// evidence needs >=5 successful repetitions per prompt in the
// category (see categoryStats.confidence in the report). Rankings
// are per-category (Coding/Reasoning/General/Fast); cross-category
// numbers are retained so weaknesses stay visible. Quality numbers
// are objective/instruction/code-test pass rates - subjective answer
// quality always requires human review.

import { writeFileSync } from "node:fs";

import { BENCHMARK_CANDIDATES } from "../lib/ai/models.ts";
import {
  SANDBOX_UNAVAILABLE,
  runCodeInSandbox,
} from "./benchmark-sandbox.mjs";

const SYSTEM = {
  role: "system",
  content:
    "You are a helpful assistant. Follow formatting instructions exactly.",
};

const hasCodeBlock = text => /```(?:js|javascript)?\s*\n[\s\S]*?```/i.test(text);
const wordCount = text => text.trim().split(/\s+/).filter(Boolean).length;

// --- Prompt suite -------------------------------------------------------
// `check` = objective correctness; `instruction` = formatting/
// instruction-following only. Both are simple proxies - they are NOT
// a comprehensive quality evaluation.
const PROMPTS = [
  {
    id: "simple-conversation",
    intended: "fast",
    messages: [
      {
        role: "user",
        content:
          "Hi! Answer in one short sentence: what is the capital of Australia?",
      },
    ],
    check: text => /canberra/i.test(text),
    instruction: text => wordCount(text) <= 30,
  },
  {
    id: "general-explanation",
    intended: "general",
    messages: [
      {
        role: "user",
        content:
          "Explain photosynthesis in 2-3 sentences, suitable for a 10-year-old.",
      },
    ],
    check: text =>
      text.length >= 80 &&
      /(plant|leaf|leaves)/i.test(text) &&
      /(sunlight|sun|energy)/i.test(text),
    instruction: text =>
      text.split(/[.!?]+/).filter(s => s.trim()).length <= 4,
  },
  {
    id: "coding-function",
    intended: "coding",
    messages: [
      {
        role: "user",
        content:
          "Write JavaScript. Return ONLY a fenced js code block. Implement debounce(fn, ms): it must delay calling fn until ms milliseconds have passed since the last call, and preserve arguments. Export it with: module.exports = debounce;",
      },
    ],
    instruction: hasCodeBlock,
    execute: {
      harness: `
const debounce = require("./solution.js");
let calls = 0; let lastArg = null;
const d = debounce((x) => { calls++; lastArg = x; }, 30);
d(1); d(2); d(3);
setTimeout(() => {
  if (calls !== 1 || lastArg !== 3) { console.error("debounce failed", calls, lastArg); process.exit(1); }
  console.log("PASS");
}, 90);
`,
    },
  },
  {
    id: "debugging",
    intended: "coding",
    messages: [
      {
        role: "user",
        content:
          "The JavaScript below is buggy - sumArray should return the sum of the numbers but returns the wrong value. Return ONLY a fenced js code block with the corrected function, exported with: module.exports = sumArray;\n\nfunction sumArray(a) {\n  let t = 0;\n  for (let i = 0; i < a.length; i++) {\n    t = a[i];\n  }\n  return t;\n}",
      },
    ],
    instruction: hasCodeBlock,
    execute: {
      harness: `
const sumArray = require("./solution.js");
const assert = (c, m) => { if (!c) { console.error(m); process.exit(1); } };
assert(sumArray([1,2,3]) === 6, "expected 6");
assert(sumArray([]) === 0, "expected 0");
assert(sumArray([5]) === 5, "expected 5");
assert(sumArray([-1,1,10]) === 10, "expected 10");
console.log("PASS");
`,
    },
  },
  {
    id: "code-generation",
    intended: "coding",
    messages: [
      {
        role: "user",
        content:
          "Write JavaScript. Return ONLY a fenced js code block. Implement mergeIntervals(intervals): given an array of [start, end] pairs, return a new array with overlapping intervals merged (touching intervals merge too). Export it with: module.exports = mergeIntervals;",
      },
    ],
    instruction: hasCodeBlock,
    execute: {
      harness: `
const f = require("./solution.js");
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const assert = (c, m) => { if (!c) { console.error(m); process.exit(1); } };
assert(eq(f([[1,3],[2,6],[8,10]]), [[1,6],[8,10]]), "case1");
assert(eq(f([[1,4],[4,5]]), [[1,5]]), "case-touching");
assert(eq(f([]), []), "empty");
assert(eq(f([[5,7],[1,3]]), [[1,3],[5,7]]), "unsorted");
console.log("PASS");
`,
    },
  },
  {
    id: "complex-software-engineering",
    intended: "coding",
    messages: [
      {
        role: "user",
        content:
          "Write JavaScript. Return ONLY a fenced js code block. Implement an LRUCache class: constructor(capacity), get(key) returns the value or -1 and marks the key most-recently-used, put(key, value) inserts/updates and evicts the least-recently-used key when over capacity. Export it with: module.exports = LRUCache;",
      },
    ],
    instruction: hasCodeBlock,
    execute: {
      harness: `
const LRUCache = require("./solution.js");
const assert = (c, m) => { if (!c) { console.error(m); process.exit(1); } };
const c = new LRUCache(2);
c.put(1, 10); c.put(2, 20);
assert(c.get(1) === 10, "get1");
c.put(3, 30);
assert(c.get(2) === -1, "evict2");
assert(c.get(3) === 30, "get3");
c.put(4, 40);
assert(c.get(1) === -1, "evict1");
assert(c.get(3) === 30 && c.get(4) === 40, "final");
console.log("PASS");
`,
    },
  },
  {
    id: "math-reasoning",
    intended: "reasoning",
    messages: [
      {
        role: "user",
        content:
          "A shop sells notebooks for $4 each. Maya buys 7 packs of 6 notebooks. At checkout she gets a 10% discount on the total. What does she pay in dollars? Show the final amount clearly.",
      },
    ],
    check: text => /151(\.20)?/.test(text),
    instruction: text => /\d/.test(text) && text.length <= 600,
  },
  {
    id: "multi-step-logic",
    intended: "reasoning",
    messages: [
      {
        role: "user",
        content:
          "Three boxes are labeled A, B, and C. Exactly one contains gold. A says: \"The gold is in B.\" B says: \"The gold is not in C.\" C says: \"The gold is not in A.\" Exactly one of the three statements is true. Which box contains the gold? Answer with the box letter and a brief justification.",
      },
    ],
    check: text => /\bbox\s*a\b/i.test(text) || /^a\b/i.test(text.trim()),
    instruction: text => /\bbox\s*[abc]\b/i.test(text),
  },
  {
    id: "long-context",
    intended: "general",
    messages: [
      { role: "user", content: "My project codename is Harbor-4721. Please remember it for this conversation." },
      { role: "assistant", content: "Noted - your project codename is Harbor-4721." },
      { role: "user", content: "What is a good name for a database migration tool?" },
      { role: "assistant", content: "Something like \"MigrateMate\" or \"SchemaShift\" would work well." },
      { role: "user", content: "Thanks. Now: what is my project codename? Answer with just the codename." },
    ],
    check: text => text.includes("Harbor-4721"),
    instruction: text => wordCount(text) <= 6,
  },
  {
    id: "summarization",
    intended: "general",
    messages: [
      {
        role: "user",
        content:
          "Summarize the following paragraph in ONE sentence of at most 25 words:\n\nBee populations worldwide are declining sharply due to pesticide exposure, habitat loss, and climate change. Because bees pollinate a large share of fruit, vegetable, and nut crops, scientists warn that continued declines could reduce global food production and raise prices within a decade.",
      },
    ],
    check: text => {
      const hits = ["bee", "pollinat", "declin", "crop", "food"].filter(k =>
        text.toLowerCase().includes(k)
      ).length;
      return wordCount(text) <= 35 && hits >= 2;
    },
    instruction: text => wordCount(text) <= 25,
  },
];

// --- Helpers -------------------------------------------------------------
function parseArgs(argv) {
  const args = {
    models: "all",
    prompts: "all",
    reps: 1,
    warmup: 1,
    timeoutMs: 120_000,
    output: "benchmark-results.json",
    glmEffort: "both",
    // "production" = use each candidate's allowlisted params unchanged.
    // "low" | "high" | "both" expands Kimi into reasoning_effort variants.
    kimiEffort: "production",
    // 0 = production reasoning_budget; a positive value A/Bs Nemotron.
    nemotronBudget: 0,
    executeCode: true,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--models") args.models = next();
    else if (a === "--prompts") args.prompts = next();
    else if (a === "--reps") args.reps = Math.max(1, Math.min(10, parseInt(next(), 10) || 1));
    else if (a === "--warmup") args.warmup = Math.max(0, parseInt(next(), 10) || 0);
    else if (a === "--timeout-ms") args.timeoutMs = Math.max(1000, parseInt(next(), 10) || 120_000);
    else if (a === "--output") args.output = next();
    else if (a === "--glm-effort") args.glmEffort = next();
    else if (a === "--kimi-effort") args.kimiEffort = next();
    else if (a === "--nemotron-budget")
      args.nemotronBudget = Math.max(0, parseInt(next(), 10) || 0);
    else if (a === "--no-execute-code") args.executeCode = false;
    else if (a === "--help" || a === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

function selectCandidates(spec, glmEffort, kimiEffort, nemotronBudget) {
  let pool;
  if (spec === "all") pool = [...BENCHMARK_CANDIDATES];
  else if (spec === "production") pool = BENCHMARK_CANDIDATES.filter(c => c.status === "production");
  else if (spec === "challenger") pool = BENCHMARK_CANDIDATES.filter(c => c.status === "challenger");
  else {
    const ids = spec.split(",").map(s => s.trim()).filter(Boolean);
    pool = ids.map(id => {
      const found = BENCHMARK_CANDIDATES.find(c => c.id === id);
      if (!found) throw new Error(`Unknown candidate model id: ${id}`);
      return found;
    });
  }
  const out = [];
  for (const c of pool) {
    if (c.id === "z-ai/glm-5.3-flash" && ["low", "high", "both"].includes(glmEffort)) {
      const efforts = glmEffort === "both" ? ["low", "high"] : [glmEffort];
      for (const effort of efforts) {
        out.push({
          ...c,
          label: `${c.label} [reasoning_effort=${effort}]`,
          params: { ...c.params, reasoning_effort: effort },
        });
      }
    } else if (
      c.id === "moonshotai/kimi-k3.1-pro" &&
      ["low", "high", "both"].includes(kimiEffort)
    ) {
      const efforts = kimiEffort === "both" ? ["low", "high"] : [kimiEffort];
      for (const effort of efforts) {
        out.push({
          ...c,
          label: `${c.label} [reasoning_effort=${effort}]`,
          params: { ...c.params, reasoning_effort: effort },
        });
      }
    } else if (
      c.id === "nvidia/nemotron-3.5-lightning-30b-a3b" &&
      nemotronBudget > 0
    ) {
      out.push({
        ...c,
        label: `${c.label} [reasoning_budget=${nemotronBudget}]`,
        params: { ...c.params, reasoning_budget: nemotronBudget },
      });
    } else {
      out.push(c);
    }
  }
  return out;
}

function selectPrompts(spec) {
  if (spec === "all") return PROMPTS;
  const ids = spec.split(",").map(s => s.trim()).filter(Boolean);
  return ids.map(id => {
    const found = PROMPTS.find(p => p.id === id);
    if (!found) throw new Error(`Unknown prompt id: ${id} (known: ${PROMPTS.map(p => p.id).join(", ")})`);
    return found;
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  if (!s.length) return null;
  return percentile(s, 50);
}

function extractCode(text) {
  const m = text.match(/```(?:js|javascript)?\s*\n([\s\S]*?)```/i);
  return m ? m[1] : null;
}

// Tracks sandbox outcomes across the run for the report header.
const codeExecutionSummary = { attempted: 0, passed: 0, failed: 0, unavailable: 0 };

async function scoreCodePrompt(code, harness) {
  codeExecutionSummary.attempted += 1;
  // Host execution is never used as a fallback (see sandbox module).
  const res = await runCodeInSandbox({ code, harness }).catch(() => ({
    status: SANDBOX_UNAVAILABLE,
    detail: "sandbox_error",
  }));
  if (res.status === SANDBOX_UNAVAILABLE) {
    codeExecutionSummary.unavailable += 1;
    return { codeStatus: SANDBOX_UNAVAILABLE, codeDetail: res.detail, score: null, objectivePassed: null };
  }
  if (res.status === "passed") {
    codeExecutionSummary.passed += 1;
    return { codeStatus: "passed", codeDetail: res.detail, score: 1, objectivePassed: true };
  }
  codeExecutionSummary.failed += 1;
  return { codeStatus: "failed", codeDetail: res.detail, score: 0, objectivePassed: false };
}

// --- One streaming request ------------------------------------------------
async function runRequest({ baseURL, apiKey, candidate, prompt, timeoutMs, executeCode }) {
  const controller = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const result = {
    promptId: prompt.id,
    intended: prompt.intended,
    ok: false,
    status: null,
    errorKind: null,
    headersMs: null,
    firstChunkMs: null,
    firstContentMs: null,
    firstReasoningMs: null,
    totalMs: null,
    outputChars: 0,
    promptTokens: null,
    completionTokens: null,
    reportedModelId: null,
    correctness: null,
    answerExcerpt: null,
  };
  try {
    const res = await fetch(`${baseURL}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({
        model: candidate.id,
        messages: [SYSTEM, ...prompt.messages],
        temperature: 0.6,
        max_tokens: 2048,
        stream: true,
        ...candidate.params,
      }),
      signal: controller.signal,
    });
    result.headersMs = Date.now() - startedAt;
    result.status = res.status;
    if (!res.ok) {
      result.errorKind = `http_${res.status}`;
      await res.body?.cancel().catch(() => undefined);
      return result;
    }
    if (!res.body) {
      result.errorKind = "empty_stream";
      return result;
    }

    let text = "";
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (result.firstChunkMs === null) result.firstChunkMs = Date.now() - startedAt;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try {
          const event = JSON.parse(data);
          const delta = event?.choices?.[0]?.delta;
          if (typeof delta?.content === "string" && delta.content) {
            if (result.firstContentMs === null) result.firstContentMs = Date.now() - startedAt;
            text += delta.content;
          }
          if (typeof delta?.reasoning_content === "string" && delta.reasoning_content) {
            if (result.firstReasoningMs === null) result.firstReasoningMs = Date.now() - startedAt;
          }
          if (typeof event?.usage?.completion_tokens === "number") result.completionTokens = event.usage.completion_tokens;
          if (typeof event?.usage?.prompt_tokens === "number") result.promptTokens = event.usage.prompt_tokens;
          if (typeof event?.model === "string" && event.model.trim()) result.reportedModelId = event.model.trim();
        } catch {
          // Malformed frame: ignore for measurement.
        }
      }
    }
    result.totalMs = Date.now() - startedAt;
    result.ok = true;
    result.outputChars = text.length;
    result.answerExcerpt = text.slice(0, 300);

    if (prompt.execute) {
      const instructionPassed = prompt.instruction ? prompt.instruction(text) : null;
      if (!executeCode) {
        result.correctness = {
          score: null, objectivePassed: null, instructionPassed,
          codeStatus: "not_executed_disabled", codeDetail: "--no-execute-code",
        };
      } else {
        const code = extractCode(text);
        if (!code) {
          result.correctness = {
            score: 0, objectivePassed: false, instructionPassed,
            codeStatus: "failed", codeDetail: "no_code_block",
          };
        } else {
          const scored = await scoreCodePrompt(code, prompt.execute.harness);
          result.correctness = { ...scored, instructionPassed };
        }
      }
    } else {
      const objectivePassed = prompt.check ? prompt.check(text) : null;
      result.correctness = {
        score: objectivePassed === null ? null : objectivePassed ? 1 : 0,
        objectivePassed,
        instructionPassed: prompt.instruction ? prompt.instruction(text) : null,
        codeStatus: "not_applicable",
      };
    }
    return result;
  } catch (error) {
    result.totalMs = Date.now() - startedAt;
    const isAbort = error instanceof Error && error.name === "AbortError";
    result.errorKind = isAbort ? "timeout" : "network_error";
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function rate(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function aggregateCandidate(candidate, runs, prompts) {
  const okRuns = runs.filter(r => r.ok);
  const nums = key => okRuns.map(r => r[key]).filter(v => typeof v === "number").sort((a, b) => a - b);
  const headers = nums("headersMs");
  const firstContent = nums("firstContentMs");
  const firstReasoning = nums("firstReasoningMs");
  const total = nums("totalMs");

  const genMs = r =>
    r.totalMs !== null && r.firstContentMs !== null
      ? r.totalMs - r.firstContentMs
      : r.totalMs;
  // Token and character throughput are kept strictly separate:
  // chars/sec from one model is never compared to tokens/sec from another.
  const tokenThroughput = okRuns
    .filter(r => typeof r.completionTokens === "number" && genMs(r) > 0)
    .map(r => r.completionTokens / (genMs(r) / 1000));
  const charThroughput = okRuns
    .filter(r => genMs(r) > 0)
    .map(r => r.outputChars / (genMs(r) / 1000));

  const promptStats = prompts.map(prompt => {
    const prs = runs.filter(r => r.promptId === prompt.id);
    const pok = prs.filter(r => r.ok);
    const scored = prs.filter(r => r.correctness);
    return {
      promptId: prompt.id,
      intended: prompt.intended,
      attempts: prs.length,
      successes: pok.length,
      timedOut: prs.filter(r => r.errorKind === "timeout").length,
      errors: prs.filter(r => !r.ok && r.errorKind !== "timeout").length,
      objectiveCorrect: scored.filter(r => r.correctness.objectivePassed === true).length,
      objectiveScored: scored.filter(r => r.correctness.objectivePassed !== null).length,
      instructionCorrect: scored.filter(r => r.correctness.instructionPassed === true).length,
      instructionScored: scored.filter(r => r.correctness.instructionPassed !== null).length,
      codePassed: scored.filter(r => r.correctness.codeStatus === "passed").length,
      codeExecuted: scored.filter(r =>
        ["passed", "failed"].includes(r.correctness.codeStatus)
      ).length,
      codeNotExecuted: scored.filter(r =>
        r.correctness.codeStatus === SANDBOX_UNAVAILABLE ||
        r.correctness.codeStatus === "not_executed_disabled"
      ).length,
      medianFirstContentMs: median(pok.map(r => r.firstContentMs).filter(v => typeof v === "number")),
      medianTotalMs: median(pok.map(r => r.totalMs).filter(v => typeof v === "number")),
    };
  });

  const categories = [...new Set(prompts.map(p => p.intended))];
  const categoryStats = {};
  for (const cat of categories) {
    const stats = promptStats.filter(p => p.intended === cat);
    const minSuccessfulReps = stats.length ? Math.min(...stats.map(p => p.successes)) : 0;
    categoryStats[cat] = {
      attempts: stats.reduce((s, p) => s + p.attempts, 0),
      successes: stats.reduce((s, p) => s + p.successes, 0),
      promptsCovered: stats.length,
      minSuccessfulRepsPerPrompt: minSuccessfulReps,
      // Promotion-grade evidence requires repeated successful runs of
      // EACH prompt in the category, not a pile of one-off tasks.
      confidence:
        minSuccessfulReps >= 5
          ? "sufficient"
          : minSuccessfulReps >= 3
            ? "moderate"
            : "exploratory",
    };
  }

  const scoredRuns = runs.filter(r => r.correctness && r.correctness.score !== null);
  const objectiveScored = runs.filter(r => r.correctness?.objectivePassed !== null && r.correctness?.objectivePassed !== undefined);
  const instructionScored = runs.filter(r => r.correctness?.instructionPassed !== null && r.correctness?.instructionPassed !== undefined);
  const codeExecutedRuns = runs.filter(r =>
    ["passed", "failed"].includes(r.correctness?.codeStatus ?? "")
  );

  const errorBreakdown = {};
  for (const r of runs) {
    if (!r.ok && r.errorKind) errorBreakdown[r.errorKind] = (errorBreakdown[r.errorKind] ?? 0) + 1;
  }

  return {
    id: candidate.id,
    label: candidate.label,
    status: candidate.status,
    intendedCategory: candidate.intendedCategory,
    params: candidate.params,
    note: candidate.note,
    endpointStatus: candidate.endpointStatus,
    lifecycleStatus: candidate.lifecycleStatus,
    accessStatus: candidate.accessStatus,
    accessibility:
      okRuns.length > 0
        ? "accessible_observed"
        : errorBreakdown.http_404
          ? "inaccessible_or_unavailable_404"
          : "no_successful_response",
    requests: runs.length,
    successes: okRuns.length,
    successRate: runs.length ? okRuns.length / runs.length : 0,
    timeoutRate: runs.filter(r => r.errorKind === "timeout").length / Math.max(1, runs.length),
    errorRate: runs.filter(r => !r.ok && r.errorKind !== "timeout").length / Math.max(1, runs.length),
    errorBreakdown,
    // Separate quality dimensions (subjective quality still needs humans).
    objectivePassRate: rate(
      objectiveScored.filter(r => r.correctness.objectivePassed).length,
      objectiveScored.length
    ),
    instructionPassRate: rate(
      instructionScored.filter(r => r.correctness.instructionPassed).length,
      instructionScored.length
    ),
    codeTestPassRate: rate(
      codeExecutedRuns.filter(r => r.correctness.codeStatus === "passed").length,
      codeExecutedRuns.length
    ),
    codeExecutedCount: codeExecutedRuns.length,
    codeNotExecutedCount: runs.filter(r =>
      r.correctness?.codeStatus === SANDBOX_UNAVAILABLE ||
      r.correctness?.codeStatus === "not_executed_disabled"
    ).length,
    // Proxy used only inside per-category ranking; not "quality" in general.
    objectiveCorrectnessProxy: scoredRuns.length
      ? scoredRuns.reduce((s, r) => s + r.correctness.score, 0) / scoredRuns.length
      : null,
    headersMs: { p50: percentile(headers, 50), p90: percentile(headers, 90), p95: percentile(headers, 95) },
    firstChunkMs: { p50: percentile(nums("firstChunkMs"), 50) },
    firstContentMs: { p50: percentile(firstContent, 50), p90: percentile(firstContent, 90), p95: percentile(firstContent, 95) },
    firstReasoningMs: { p50: percentile(firstReasoning, 50) },
    totalMs: { p50: percentile(total, 50), p90: percentile(total, 90), p95: percentile(total, 95) },
    tokenThroughputMedianPerSec: median(tokenThroughput),
    charThroughputMedianPerSec: median(charThroughput),
    promptStats,
    categoryStats,
    runs,
  };
}

// Separate rankings per category. Candidates compete only within their
// intended category; throughput uses ONE consistent unit for the whole
// group (tokens if every candidate reported usage, else characters).
function rankByCategory(aggregates) {
  const groups = {};
  for (const a of aggregates) {
    (groups[a.intendedCategory] ??= []).push(a);
  }
  const rankings = {};
  for (const [cat, members] of Object.entries(groups)) {
    const useTokens = members.every(a => a.tokenThroughputMedianPerSec !== null);
    const throughputOf = a =>
      useTokens ? a.tokenThroughputMedianPerSec : a.charThroughputMedianPerSec;
    const bestFirst = Math.min(...members.map(a => a.firstContentMs.p50 ?? Infinity).filter(Number.isFinite), Infinity);
    const bestTotal = Math.min(...members.map(a => a.totalMs.p50 ?? Infinity).filter(Number.isFinite), Infinity);
    const bestThroughput = Math.max(...members.map(a => throughputOf(a) ?? 0), 0);
    const ratio = (best, value) =>
      value === null || value === undefined || !Number.isFinite(value) || !Number.isFinite(best)
        ? 0
        : Math.min(1, best / value);
    rankings[cat] = members
      .map(a => {
        const firstScore = ratio(bestFirst, a.firstContentMs.p50);
        const totalScore = ratio(bestTotal, a.totalMs.p50);
        const tp = throughputOf(a);
        const throughputScore =
          bestThroughput > 0 && tp ? Math.min(1, tp / bestThroughput) : 0;
        const score =
          0.35 * (a.objectiveCorrectnessProxy ?? 0) +
          0.25 * firstScore +
          0.15 * totalScore +
          0.15 * a.successRate +
          0.1 * throughputScore;
        return {
          id: a.id,
          label: a.label,
          score: Number(score.toFixed(4)),
          components: {
            objectiveCorrectnessProxy: a.objectiveCorrectnessProxy,
            objectivePassRate: a.objectivePassRate,
            codeTestPassRate: a.codeTestPassRate,
            instructionPassRate: a.instructionPassRate,
            firstContentScore: Number(firstScore.toFixed(4)),
            totalScore: Number(totalScore.toFixed(4)),
            reliability: a.successRate,
            throughputScore: Number(throughputScore.toFixed(4)),
            throughputUnit: useTokens ? "tokens/sec" : "chars/sec",
          },
          categoryConfidence: a.categoryStats[cat]?.confidence ?? "exploratory",
          promotionGrade: (a.categoryStats[cat]?.confidence ?? "") === "sufficient",
          sampleSize: a.requests,
          subjectQualityNote:
            "Proxy checks only; subjective quality requires human review.",
        };
      })
      .sort((x, y) => y.score - x.score);
  }
  return rankings;
}

// --- Main ------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("See header comment for usage. Key flags: --dry-run --models production|challenger|all|<ids> --prompts <ids>|all --reps N --warmup N --glm-effort low|high|both --kimi-effort low|high|both --nemotron-budget N --timeout-ms N --output path --no-execute-code");
    return;
  }
  const candidates = selectCandidates(
    args.models,
    args.glmEffort,
    args.kimiEffort,
    args.nemotronBudget
  );
  const prompts = selectPrompts(args.prompts);
  const baseURL = (process.env.NVIDIA_BASE_URL || "https://integrate.api.nvidia.com/v1").replace(/\/$/, "");
  const isLiveNvidia = /integrate\.api\.nvidia\.com/.test(baseURL);
  const runKind = isLiveNvidia ? "live_nvidia" : "local_mock";

  const planRequests =
    candidates.length * (args.warmup + prompts.length * args.reps);
  if (args.dryRun) {
    console.log("Benchmark plan (dry run - no network calls):");
    for (const c of candidates) console.log(`  - ${c.id} [${c.status}] params=${JSON.stringify(c.params)}`);
    console.log(`  prompts: ${prompts.map(p => p.id).join(", ")}`);
    console.log(`  warmup/candidate: ${args.warmup}, reps: ${args.reps}, timeout: ${args.timeoutMs}ms, executeCode: ${args.executeCode}`);
    console.log(`  reasoning A/B: glm-effort=${args.glmEffort}, kimi-effort=${args.kimiEffort}, nemotron-budget=${args.nemotronBudget || "production"}`);
    console.log(`  code execution: Docker sandbox only (fail-closed if unavailable)`);
    console.log(`  total requests if run live: ${planRequests}`);
    console.log(`  runKind would be: ${runKind} (base URL ${baseURL})`);
    console.log(`  NOTE: reps=${args.reps} per prompt is ${args.reps >= 5 ? "promotion-grade" : "EXPLORATORY"}; use --reps 5 for promotion decisions.`);
    return;
  }

  const apiKey = process.env.NVIDIA_API_KEY;
  if (!apiKey) {
    const report = {
      status: "not_executed_no_api_key",
      runKind: "not_executed",
      generatedAt: new Date().toISOString(),
      baseURL,
      plannedCandidates: candidates.map(c => c.id),
      plannedPrompts: prompts.map(p => p.id),
      reps: args.reps,
      plannedRequests: planRequests,
      note: "Set NVIDIA_API_KEY in the environment and re-run. No requests were made.",
    };
    writeFileSync(args.output, JSON.stringify(report, null, 2));
    console.error(
      `NVIDIA_API_KEY is not set - benchmark NOT executed. Wrote ${args.output} with status=not_executed_no_api_key.`
    );
    process.exit(2);
  }

  const aggregates = [];
  for (const candidate of candidates) {
    const runs = [];
    for (let w = 0; w < args.warmup; w++) {
      await runRequest({
        baseURL,
        apiKey,
        candidate,
        prompt: {
          id: "__warmup__",
          intended: "general",
          messages: [{ role: "user", content: "Reply with: ok" }],
        },
        timeoutMs: args.timeoutMs,
        executeCode: false,
      }).catch(() => undefined);
    }
    for (let rep = 0; rep < args.reps; rep++) {
      for (const prompt of prompts) {
        const run = await runRequest({
          baseURL,
          apiKey,
          candidate,
          prompt,
          timeoutMs: args.timeoutMs,
          executeCode: args.executeCode,
        });
        runs.push(run);
        console.log(
          `${candidate.id} ${prompt.id} rep${rep + 1}: ${run.ok ? "ok" : run.errorKind} ` +
          `firstContent=${run.firstContentMs ?? "-"}ms total=${run.totalMs ?? "-"}ms ` +
          `code=${run.correctness?.codeStatus ?? "n/a"}`
        );
      }
    }
    aggregates.push(aggregateCandidate(candidate, runs, prompts));
  }

  const rankingsByCategory = rankByCategory(aggregates);
  const report = {
    status: "executed",
    runKind,
    generatedAt: new Date().toISOString(),
    baseURL,
    config: {
      reps: args.reps,
      warmup: args.warmup,
      timeoutMs: args.timeoutMs,
      executeCode: args.executeCode,
      promptIds: prompts.map(p => p.id),
    },
    codeExecution: {
      mode: "docker_sandbox_only",
      requested: args.executeCode,
      attempted: codeExecutionSummary.attempted,
      passed: codeExecutionSummary.passed,
      failed: codeExecutionSummary.failed,
      notExecutedSandboxUnavailable: codeExecutionSummary.unavailable,
      status: !args.executeCode
        ? "not_executed_disabled"
        : codeExecutionSummary.attempted === 0
          ? "no_code_prompts_run"
          : codeExecutionSummary.unavailable === codeExecutionSummary.attempted
            ? SANDBOX_UNAVAILABLE
            : "executed",
    },
    candidates: aggregates,
    rankingsByCategory,
    caveats: [
      "runKind distinguishes live_nvidia from local_mock; mock results are harness checks, not NVIDIA measurements.",
      "Quality = objective/instruction/code-test pass rates (proxies). Subjective quality requires human review; do not promote on proxy scores alone.",
      "Confidence is per prompt/category: 'sufficient' needs >=5 successful reps of EVERY prompt in the category. Default --reps 1 is exploratory.",
      "Rankings are within-category only; token vs char throughput are never mixed (see components.throughputUnit).",
      "Free/hosted endpoint availability and rate limits vary by model and time; catalogue status does not prove this key's access (see accessStatus/accessibility).",
      "Code correctness requires the Docker sandbox; when it is unavailable checks are not_executed_sandbox_unavailable and excluded from pass rates.",
    ],
  };
  writeFileSync(args.output, JSON.stringify(report, null, 2));
  console.log(`\nWrote ${args.output} (runKind=${runKind})`);
  if (codeExecutionSummary.unavailable > 0) {
    console.log(
      `WARNING: ${codeExecutionSummary.unavailable} code check(s) were ${SANDBOX_UNAVAILABLE} - code correctness was NOT verified.`
    );
  }
  for (const [cat, ranking] of Object.entries(rankingsByCategory)) {
    for (const r of ranking) {
      console.log(
        `rank[${cat}]: ${r.label} score=${r.score} confidence=${r.categoryConfidence} ` +
        `objective=${r.components.objectivePassRate ?? "n/a"} code=${r.components.codeTestPassRate ?? "n/a"} n=${r.sampleSize}`
      );
    }
  }
}

main().catch(error => {
  console.error(`Benchmark failed: ${error instanceof Error ? error.message : "unknown_error"}`);
  process.exit(1);
});

