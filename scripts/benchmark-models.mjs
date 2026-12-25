// KOPPUGPT model benchmark utility.
//
// Runs identical synthetic prompts against candidate NVIDIA models
// through the real streaming chat-completions endpoint and writes a
// structured JSON report (latency percentiles, throughput, reliability,
// and objectively checked correctness - including executing generated
// code against tests for the coding prompts).
//
// Usage:
//   NVIDIA_API_KEY=... npm run benchmark -- --dry-run          # plan only, no network/key needed
//   NVIDIA_API_KEY=... npm run benchmark                        # all candidates, 1 rep
//   NVIDIA_API_KEY=... npm run benchmark -- --reps 3 --models production
//   NVIDIA_API_KEY=... npm run benchmark -- --glm-effort low   # GLM reasoning A/B
//
// The key is read from the environment only, sent only as the
// Authorization header, and never written to the report or logs.
// Prompts are fixed synthetic benchmarks - never real user data.
// This tool talks to NVIDIA directly (not via /api/chat), so run it
// sparingly: candidates x prompts x reps requests, sequentially.

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { BENCHMARK_CANDIDATES } from "../lib/ai/models.ts";

const SYSTEM = {
  role: "system",
  content:
    "You are a helpful assistant. Follow formatting instructions exactly.",
};

// --- Prompt suite -------------------------------------------------------
// Each prompt has a programmatic correctness check. Coding prompts are
// additionally executed against hidden tests (unless --no-execute-code).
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
    execute: {
      exportHint: "debounce",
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
    execute: {
      exportHint: "sumArray",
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
    execute: {
      exportHint: "mergeIntervals",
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
    execute: {
      exportHint: "LRUCache",
      harness: `
const LRUCache = require("./solution.js");
const assert = (c, m) => { if (!c) { console.error(m); process.exit(1); } };
const c = new LRUCache(2);
c.put(1, 10); c.put(2, 20);
assert(c.get(1) === 10, "get1");
c.put(3, 30); // evicts key 2
assert(c.get(2) === -1, "evict2");
assert(c.get(3) === 30, "get3");
c.put(4, 40); // evicts key 1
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
      const words = text.trim().split(/\s+/).filter(Boolean).length;
      const hits = ["bee", "pollinat", "declin", "crop", "food"].filter(k =>
        text.toLowerCase().includes(k)
      ).length;
      return words <= 35 && hits >= 2;
    },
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
    executeCode: true,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--models") args.models = next();
    else if (a === "--prompts") args.prompts = next();
    else if (a === "--reps") args.reps = Math.max(1, Math.min(5, parseInt(next(), 10) || 1));
    else if (a === "--warmup") args.warmup = Math.max(0, parseInt(next(), 10) || 0);
    else if (a === "--timeout-ms") args.timeoutMs = Math.max(1000, parseInt(next(), 10) || 120_000);
    else if (a === "--output") args.output = next();
    else if (a === "--glm-effort") args.glmEffort = next();
    else if (a === "--no-execute-code") args.executeCode = false;
    else if (a === "--help" || a === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

function selectCandidates(spec, glmEffort) {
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
  // GLM reasoning-effort A/B (only documented values low/high/max).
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

function executeSnippet(code, harness) {
  return new Promise(resolve => {
    const dir = mkdtempSync(path.join(tmpdir(), "koppugpt-bench-"));
    try {
      writeFileSync(path.join(dir, "solution.js"), code);
      writeFileSync(path.join(dir, "main.cjs"), harness);
      const child = spawn(process.execPath, ["main.cjs"], { cwd: dir, timeout: 5000 });
      let out = "";
      child.stdout.on("data", d => (out += d));
      child.stderr.on("data", d => (out += d));
      child.on("error", () => resolve({ passed: false, detail: "spawn_error" }));
      child.on("close", codeNum => {
        resolve({
          passed: codeNum === 0 && out.includes("PASS"),
          detail: codeNum === 0 ? "tests_passed" : `exit_${codeNum}`,
        });
      });
    } catch {
      resolve({ passed: false, detail: "harness_error" });
    } finally {
      // Best-effort cleanup after spawn settles via close handler timing;
      // temp dirs are tiny and in the OS temp area.
      setTimeout(() => rmSync(dir, { recursive: true, force: true }), 100);
    }
  });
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
    let reasoningChars = 0;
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
            reasoningChars += delta.reasoning_content.length;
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

    // Correctness: text checks, and code execution where configured.
    if (prompt.execute && executeCode) {
      const code = extractCode(text);
      if (!code) {
        result.correctness = { passed: false, score: 0, executed: false, detail: "no_code_block" };
      } else {
        const exec = await executeSnippet(code, prompt.execute.harness);
        result.correctness = {
          passed: exec.passed,
          score: exec.passed ? 1 : 0,
          executed: true,
          detail: exec.detail,
        };
      }
    } else if (prompt.check) {
      const passed = prompt.check(text);
      result.correctness = { passed, score: passed ? 1 : 0, executed: false };
    }
    void reasoningChars;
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

function aggregateCandidate(candidate, runs) {
  const okRuns = runs.filter(r => r.ok);
  const nums = key => okRuns.map(r => r[key]).filter(v => typeof v === "number").sort((a, b) => a - b);
  const headers = nums("headersMs");
  const firstContent = nums("firstContentMs");
  const total = nums("totalMs");
  const throughputs = okRuns.map(r => {
    const genMs = r.totalMs !== null && r.firstContentMs !== null ? r.totalMs - r.firstContentMs : r.totalMs;
    if (!genMs || genMs <= 0) return null;
    if (typeof r.completionTokens === "number") return r.completionTokens / (genMs / 1000);
    return r.outputChars / (genMs / 1000);
  }).filter(v => typeof v === "number");
  const scored = runs.filter(r => r.correctness);
  const quality = scored.length
    ? scored.reduce((sum, r) => sum + r.correctness.score, 0) / scored.length
    : null;
  return {
    id: candidate.id,
    label: candidate.label,
    status: candidate.status,
    intendedCategory: candidate.intendedCategory,
    params: candidate.params,
    note: candidate.note,
    requests: runs.length,
    successes: okRuns.length,
    successRate: runs.length ? okRuns.length / runs.length : 0,
    timeoutRate: runs.filter(r => r.errorKind === "timeout").length / Math.max(1, runs.length),
    errorRate: runs.filter(r => !r.ok && r.errorKind !== "timeout").length / Math.max(1, runs.length),
    quality,
    headersMs: { p50: percentile(headers, 50), p90: percentile(headers, 90), p95: percentile(headers, 95) },
    firstContentMs: { p50: percentile(firstContent, 50), p90: percentile(firstContent, 90), p95: percentile(firstContent, 95) },
    totalMs: { p50: percentile(total, 50), p90: percentile(total, 90), p95: percentile(total, 95) },
    medianThroughputPerSec: median(throughputs),
    runs,
  };
}

// Weighted score per the overhaul criteria:
// quality 35%, first-content latency 25%, total time 15%,
// reliability 15%, throughput 10%. Latency/throughput are scored
// relative to the best candidate in the run (1.0 = best observed).
function rankCandidates(aggregates) {
  const bestFirst = Math.min(...aggregates.map(a => a.firstContentMs.p50 ?? Infinity).filter(Number.isFinite), Infinity);
  const bestTotal = Math.min(...aggregates.map(a => a.totalMs.p50 ?? Infinity).filter(Number.isFinite), Infinity);
  const bestThroughput = Math.max(...aggregates.map(a => a.medianThroughputPerSec ?? 0), 0);
  const ratio = (best, value) =>
    value === null || !Number.isFinite(value) || !Number.isFinite(best) ? 0 : Math.min(1, best / value);
  return aggregates
    .map(a => {
      const firstScore = ratio(bestFirst, a.firstContentMs.p50);
      const totalScore = ratio(bestTotal, a.totalMs.p50);
      const throughputScore = bestThroughput > 0 && a.medianThroughputPerSec
        ? Math.min(1, a.medianThroughputPerSec / bestThroughput)
        : 0;
      const score =
        0.35 * (a.quality ?? 0) +
        0.25 * firstScore +
        0.15 * totalScore +
        0.15 * a.successRate +
        0.1 * throughputScore;
      return {
        id: a.id,
        label: a.label,
        score: Number(score.toFixed(4)),
        components: {
          quality: a.quality,
          firstContentScore: Number(firstScore.toFixed(4)),
          totalScore: Number(totalScore.toFixed(4)),
          reliability: a.successRate,
          throughputScore: Number(throughputScore.toFixed(4)),
        },
        sampleSize: a.requests,
        lowConfidence: a.requests < 10,
      };
    })
    .sort((x, y) => y.score - x.score);
}

// --- Main ------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("See header comment for usage. Key flags: --dry-run --models production|challenger|all|<ids> --prompts <ids>|all --reps N --warmup N --glm-effort low|high|both --timeout-ms N --output path --no-execute-code");
    return;
  }
  const candidates = selectCandidates(args.models, args.glmEffort);
  const prompts = selectPrompts(args.prompts);
  const baseURL = (process.env.NVIDIA_BASE_URL || "https://integrate.api.nvidia.com/v1").replace(/\/$/, "");

  const planRequests =
    candidates.length * (args.warmup + prompts.length * args.reps);
  if (args.dryRun) {
    console.log("Benchmark plan (dry run - no network calls):");
    for (const c of candidates) console.log(`  - ${c.id} [${c.status}] params=${JSON.stringify(c.params)}`);
    console.log(`  prompts: ${prompts.map(p => p.id).join(", ")}`);
    console.log(`  warmup/candidate: ${args.warmup}, reps: ${args.reps}, timeout: ${args.timeoutMs}ms, executeCode: ${args.executeCode}`);
    console.log(`  total requests if run live: ${planRequests}`);
    return;
  }

  const apiKey = process.env.NVIDIA_API_KEY;
  if (!apiKey) {
    const report = {
      status: "not_executed_no_api_key",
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
          `correct=${run.correctness ? run.correctness.passed : "n/a"}`
        );
      }
    }
    aggregates.push(aggregateCandidate(candidate, runs));
  }

  const ranking = rankCandidates(aggregates);
  const report = {
    status: "executed",
    generatedAt: new Date().toISOString(),
    baseURL,
    config: {
      reps: args.reps,
      warmup: args.warmup,
      timeoutMs: args.timeoutMs,
      executeCode: args.executeCode,
      promptIds: prompts.map(p => p.id),
    },
    candidates: aggregates,
    ranking,
    caveats: [
      "Scores are relative within this run; lowConfidence=true when requests < 10.",
      "Free/hosted endpoint availability and rate limits vary by model and time; re-run before promoting a challenger.",
    ],
  };
  writeFileSync(args.output, JSON.stringify(report, null, 2));
  console.log(`\nWrote ${args.output}`);
  for (const r of ranking) {
    console.log(`rank: ${r.label} score=${r.score} quality=${r.components.quality ?? "n/a"} n=${r.sampleSize}${r.lowConfidence ? " (low confidence)" : ""}`);
  }
}

main().catch(error => {
  console.error(`Benchmark failed: ${error instanceof Error ? error.message : "unknown_error"}`);
  process.exit(1);
});
