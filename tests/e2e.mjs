// End-to-end API tests against a local mock NVIDIA upstream.
//
// Requires a production build first (`npm run build`). Spawns the
// built app (`next start`) with NVIDIA_BASE_URL pointed at an in-process
// SSE mock, then verifies: per-mode upstream model IDs + transparency
// headers, streaming integrity, timing-log presence (and that prompt
// content never appears in logs), upstream-404 handling, body-size and
// payload validation, client-abort cancellation reaching the upstream,
// and per-IP rate limiting. No real NVIDIA credentials are used or
// required; this does NOT verify live NVIDIA behaviour.

import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

if (!existsSync(path.join(root, ".next/BUILD_ID"))) {
  console.error("No production build found. Run `npm run build` first.");
  process.exit(1);
}

let failures = 0;
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`ok - ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL - ${name} ${detail}`);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

// --- Mock NVIDIA upstream -------------------------------------------------
const receivedModels = [];
const receivedBodies = [];
let upstreamAborts = 0;

const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", chunk => (body += chunk));
  req.on("end", () => {
    let json = {};
    try {
      json = JSON.parse(body);
    } catch {}
    receivedModels.push(json.model);
    receivedBodies.push(json);
    res.on("error", () => undefined);
    const text = JSON.stringify(json.messages || []);

    if (text.includes("AUTOFALLBACK") && json.model === "z-ai/glm-5.3-flash") {
      // Primary (Coding/GLM) fails before any content; Auto should retry once with General.
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "mock glm down" } }));
      return;
    }

    if (text.includes("AUTOMIDFAIL")) {
      // Content begins, then the stream dies: never eligible for fallback.
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ model: json.model, choices: [{ delta: { content: "partial " } }] })}\n\n`);
      setTimeout(() => { try { res.destroy(); } catch {} }, 60);
      return;
    }

    if (text.includes("REASONINGONLY") && json.model === "z-ai/glm-5.3-flash") {
      // Reasoning deltas forever (2s), never visible content.
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const tick = () =>
        res.write(`data: ${JSON.stringify({ model: json.model, choices: [{ delta: { reasoning_content: "thinking " } }] })}\n\n`);
      tick();
      const iv = setInterval(tick, 100);
      const stop = setTimeout(() => {
        clearInterval(iv);
        try { res.write("data: [DONE]\n\n"); res.end(); } catch {}
      }, 2_000);
      res.on("close", () => {
        clearInterval(iv); clearTimeout(stop);
        if (!res.writableFinished) upstreamAborts += 1;
      });
      return;
    }

    if (text.includes("REASONINGALL")) {
      // Every model streams reasoning only for 4s (overall-deadline test).
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const tick = () =>
        res.write(`data: ${JSON.stringify({ model: json.model, choices: [{ delta: { reasoning_content: "thinking " } }] })}\n\n`);
      tick();
      const iv = setInterval(tick, 100);
      const stop = setTimeout(() => {
        clearInterval(iv);
        try { res.write("data: [DONE]\n\n"); res.end(); } catch {}
      }, 4_000);
      res.on("close", () => { clearInterval(iv); clearTimeout(stop); });
      return;
    }

    if (text.includes("EARLYSTREAM") && json.model === "z-ai/glm-5.3-flash") {
      // Reasoning-only prefix for ~900ms, then visible content. Lets the
      // tests distinguish "committed at headers" from "committed at first
      // visible content" by timing when response headers arrive.
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const tick = () =>
        res.write(`data: ${JSON.stringify({ model: json.model, choices: [{ delta: { reasoning_content: "thinking " } }] })}\n\n`);
      tick();
      const iv = setInterval(tick, 50);
      const stop = setTimeout(() => {
        clearInterval(iv);
        try {
          res.write(`data: ${JSON.stringify({ model: json.model, choices: [{ delta: { content: "now visible" } }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        } catch {}
      }, 900);
      res.on("close", () => { clearInterval(iv); clearTimeout(stop); });
      return;
    }

    if (text.includes("EMPTYGLM") && json.model === "z-ai/glm-5.3-flash") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end();
      return;
    }

    if (text.includes("DELAYEDHEADERS") && json.model === "z-ai/glm-5.3-flash") {
      // Simulate provider queueing: no response headers for 4s.
      setTimeout(() => {
        if (res.destroyed) return;
        try {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ model: json.model, choices: [{ delta: { content: "late" } }] })}\n\n`);
        } catch {}
      }, 4_000);
      return;
    }

    if (text.includes("UPSTREAM404")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "model not found" } }));
      return;
    }

    const errMatch = text.match(/ERR(401|403|429|500)/);
    if (errMatch) {
      res.writeHead(Number(errMatch[1]), {
        "Content-Type": "application/json",
      });
      res.end(JSON.stringify({ error: { message: "mock upstream error" } }));
      return;
    }

    if (text.includes("EMPTY200")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end();
      return;
    }

    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = content =>
      `data: ${JSON.stringify({
        model: json.model,
        choices: [{ delta: { content } }],
      })}\n\n`;

    if (text.includes("SLOWSTREAM")) {
      res.write(chunk("first "));
      const timer = setTimeout(() => {
        res.write(chunk("second"));
        res.write("data: [DONE]\n\n");
        res.end();
      }, 8_000);
      res.on("close", () => {
        if (!res.writableFinished) {
          upstreamAborts += 1;
          clearTimeout(timer);
        }
      });
      return;
    }

    if (text.includes("MALFORMED")) {
      res.write("this is not an sse frame\n\n");
      res.write("data: {broken json\n\n");
    }
    res.write(chunk("Mock reply "));
    res.write(chunk(`from ${json.model}`));
    res.write(
      `data: ${JSON.stringify({
        model: json.model,
        choices: [{ delta: {} }],
        usage: { completion_tokens: 7, prompt_tokens: 11 },
      })}\n\n`
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });
});

await new Promise(resolve => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;

// --- App server management ------------------------------------------------
let appChild = null;
let appLog = "";

async function startApp(extraEnv = {}) {
  const port = await freePort();
  appLog = "";
  const nextBin = path.join(root, "node_modules/next/dist/bin/next");
  appChild = spawn(process.execPath, [nextBin, "start", "-p", String(port)], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      NVIDIA_API_KEY: "fake-test-key",
      NVIDIA_BASE_URL: `http://127.0.0.1:${mockPort}/v1`,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  appChild.stdout.on("data", d => (appLog += d));
  appChild.stderr.on("data", d => (appLog += d));

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return base;
    } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error("app server did not start");
}

async function stopApp() {
  if (!appChild) return;
  const child = appChild;
  appChild = null;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise(r => child.once("exit", r)),
    new Promise(r => setTimeout(r, 5_000)).then(() => child.kill("SIGKILL")),
  ]);
}

const postChat = (base, payload, raw) =>
  fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: raw ?? JSON.stringify(payload),
  });

const EXPECTED = {
  reasoning: ["moonshotai/kimi-k3.1-pro", "Kimi K3.1 Pro"],
  coding: ["z-ai/glm-5.3-flash", "GLM-5.3-Flash"],
  general: ["qwen/qwen4-35b-a3b", "Qwen4-35B-A3B"],
  fast: ["nvidia/nemotron-3.5-lightning-30b-a3b", "Nemotron 3.5 Lightning 30B A3B"],
};

try {
  // Phase A: generous rate limit so only the dedicated phase-B checks fire.
  const base = await startApp({ KOPPUGPT_RATE_LIMIT_PER_MINUTE: "1000" });

  // 1) All four modes: correct upstream ID, headers, intact stream.
  receivedModels.length = 0;
  for (const [mode, [modelId, modelName]] of Object.entries(EXPECTED)) {
    const res = await postChat(base, {
      messages: [{ role: "user", content: "hi" }],
      model: mode,
    });
    const body = await res.text();
    check(`${mode}: status 200`, res.status === 200, `got ${res.status}`);
    check(
      `${mode}: resolved-model headers`,
      res.headers.get("x-shankargpt-model-id") === modelId &&
        res.headers.get("x-shankargpt-model-name") === modelName,
      `id=${res.headers.get("x-shankargpt-model-id")}`
    );
    check(
      `${mode}: streamed content intact`,
      body.includes("Mock reply") && body.includes(`from ${modelId}`) &&
        body.includes("[DONE]")
    );
  }
  check(
    "upstream received the correct model ID per mode",
    JSON.stringify(receivedModels) ===
      JSON.stringify(Object.values(EXPECTED).map(([id]) => id)),
    JSON.stringify(receivedModels)
  );

  // 1b) Per-model generation parameters actually sent upstream.
  {
    const byModel = modelId =>
      receivedBodies.find(b => b.model === modelId);
    const kimi = byModel("moonshotai/kimi-k3.1-pro");
    const glm = byModel("z-ai/glm-5.3-flash");
    const qwen = byModel("qwen/qwen4-35b-a3b");
    const nemotron = byModel("nvidia/nemotron-3.5-lightning-30b-a3b");
    check(
      "Kimi: reasoning_effort=high + stream_options.include_usage",
      kimi?.reasoning_effort === "high" &&
        kimi?.stream_options?.include_usage === true &&
        kimi?.max_tokens === 8192
    );
    check(
      "GLM: reasoning_effort=high (not provider default max) + clear_thinking",
      glm?.reasoning_effort === "high" &&
        glm?.chat_template_kwargs?.clear_thinking === true &&
        glm?.max_tokens === 8192
    );
    check(
      "Nemotron: reasoning_budget capped at 1024, max_tokens 2048",
      nemotron?.reasoning_budget === 1024 && nemotron?.max_tokens === 2048
    );
    check(
      "Qwen: no reasoning overrides sent (defaults kept), max_tokens 4096",
      qwen?.reasoning_effort === undefined &&
        qwen?.reasoning_budget === undefined &&
        qwen?.max_tokens === 4096
    );
  }


  // 1c) Auto routing: deterministic category selection + headers.
  {
    const autoReq = async (content, model = "auto") => {
      const res = await postChat(base, {
        messages: [{ role: "user", content }],
        model,
      });
      const body = await res.text();
      return { res, body };
    };

    let r = await autoReq("Please fix this bug in my Python function");
    check(
      "auto: coding request routed to Coding/GLM",
      r.res.status === 200 &&
        r.res.headers.get("x-shankargpt-category") === "coding" &&
        r.res.headers.get("x-shankargpt-requested-mode") === "auto" &&
        r.res.headers.get("x-shankargpt-auto-routed") === "true" &&
        r.res.headers.get("x-shankargpt-model-id") === "z-ai/glm-5.3-flash"
    );

    r = await autoReq("Prove the theorem about the integral of x^2");
    check(
      "auto: math request routed to Reasoning/Kimi",
      r.res.status === 200 &&
        r.res.headers.get("x-shankargpt-category") === "reasoning" &&
        r.res.headers.get("x-shankargpt-model-id") === "moonshotai/kimi-k3.1-pro"
    );

    r = await autoReq("What is the capital of France?");
    check(
      "auto: simple question routed to Fast/Nemotron",
      r.res.status === 200 &&
        r.res.headers.get("x-shankargpt-category") === "fast" &&
        r.res.headers.get("x-shankargpt-model-id") ===
          "nvidia/nemotron-3.5-lightning-30b-a3b"
    );

    r = await autoReq("Tell me a story about a lighthouse keeper and the sea");
    check(
      "auto: uncertain request defaults to General/Qwen",
      r.res.status === 200 &&
        r.res.headers.get("x-shankargpt-category") === "general" &&
        r.res.headers.get("x-shankargpt-model-id") === "qwen/qwen4-35b-a3b"
    );

    r = await autoReq("What is the capital of France?", "coding");
    check(
      "manual mode overrides auto routing",
      r.res.status === 200 &&
        r.res.headers.get("x-shankargpt-requested-mode") === "coding" &&
        r.res.headers.get("x-shankargpt-auto-routed") === "false" &&
        r.res.headers.get("x-shankargpt-category") === "coding"
    );

    // 1d) Controlled Auto fallback: primary 500 before content -> one
    // retry with the fallback category, disclosed in headers.
    {
      const callsBefore = receivedModels.length;
      const { res, body } = await autoReq(
        "AUTOFALLBACK: fix this bug in my code function"
      );
      check(
        "auto fallback: GLM 500 -> General succeeds, disclosed",
        res.status === 200 &&
          res.headers.get("x-shankargpt-model-id") === "qwen/qwen4-35b-a3b" &&
          res.headers.get("x-shankargpt-category") === "general" &&
          res.headers.get("x-shankargpt-fallback-used") === "true" &&
          res.headers.get("x-shankargpt-fallback-from-model-id") ===
            "z-ai/glm-5.3-flash" &&
          body.includes("from qwen/qwen4-35b-a3b"),
        `status=${res.status} model=${res.headers.get("x-shankargpt-model-id")}`
      );
      check(
        "auto fallback: exactly two upstream calls (GLM then Qwen)",
        JSON.stringify(receivedModels.slice(callsBefore)) ===
          JSON.stringify(["z-ai/glm-5.3-flash", "qwen/qwen4-35b-a3b"]),
        JSON.stringify(receivedModels.slice(callsBefore))
      );
    }

    // 1e) Auth failures are never retried via fallback (Auto).
    {
      const callsBefore = receivedModels.length;
      const res = await postChat(base, {
        messages: [
          {
            role: "user",
            content: "ERR401 please fix this bug in my code function",
          },
        ],
        model: "auto",
      });
      await res.text();
      check(
        "auto: upstream 401 -> no fallback attempt",
        res.status === 401 &&
          receivedModels.length === callsBefore + 1 &&
          res.headers.get("x-shankargpt-fallback-used") === null
      );
    }

    // 1f) No fallback after partial output has streamed.
    {
      const callsBefore = receivedModels.length;
      let streamError = false;
      try {
        const res = await postChat(base, {
          messages: [
            {
              role: "user",
              content: "AUTOMIDFAIL fix this bug in my code",
            },
          ],
          model: "auto",
        });
        const reader = res.body.getReader();
        for (;;) {
          const { done } = await reader.read();
          if (done) break;
        }
      } catch {
        streamError = true;
      }
      await new Promise(r2 => setTimeout(r2, 300));
      check(
        "auto: mid-stream failure -> no second upstream attempt",
        receivedModels.length === callsBefore + 1,
        `calls=${receivedModels.length - callsBefore} streamError=${streamError}`
      );
    }
  }

  // 1g) Auto: 429 is NOT fallback-eligible (account-wide limit), and an
  // empty stream before visible content IS (one disclosed retry).
  {
    const callsBefore429 = receivedModels.length;
    const res429 = await postChat(base, {
      messages: [
        { role: "user", content: "ERR429 fix this bug in my code function" },
      ],
      model: "auto",
    });
    await res429.text();
    check(
      "auto: upstream 429 -> no fallback attempt",
      res429.status === 429 &&
        receivedModels.length === callsBefore429 + 1 &&
        res429.headers.get("x-shankargpt-fallback-used") === null
    );

    const callsBeforeEmpty = receivedModels.length;
    const resEmpty = await postChat(base, {
      messages: [
        { role: "user", content: "EMPTYGLM fix this bug in my code function" },
      ],
      model: "auto",
    });
    const emptyBody = await resEmpty.text();
    check(
      "auto: empty stream before content -> fallback succeeds",
      resEmpty.status === 200 &&
        resEmpty.headers.get("x-shankargpt-fallback-used") === "true" &&
        resEmpty.headers.get("x-shankargpt-model-id") === "qwen/qwen4-35b-a3b" &&
        emptyBody.includes("from qwen/qwen4-35b-a3b") &&
        JSON.stringify(receivedModels.slice(callsBeforeEmpty)) ===
          JSON.stringify(["z-ai/glm-5.3-flash", "qwen/qwen4-35b-a3b"])
    );
  }

  // 2) Timing logs exist, carry first-content timing, never the prompt.
  const sentinel = "SENTINEL_PROMPT_DO_NOT_LOG_98765";
  const sentinelRes = await postChat(base, {
    messages: [{ role: "user", content: sentinel }],
    model: "general",
  });
  await sentinelRes.text();
  await new Promise(r => setTimeout(r, 400));

  const timingLines = appLog
    .split("\n")
    .filter(line => line.includes('"event":"koppugpt_chat_timing"'))
    .map(line => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const successes = timingLines.filter(t => t.outcome === "success");
  check("timing log emitted for streamed requests", successes.length >= 4);
  check(
    "timing log carries firstContentMs + totals (no invented values)",
    successes.every(
      t =>
        typeof t.totalMs === "number" &&
        typeof t.firstContentMs === "number" &&
        typeof t.firstChunkMs === "number" &&
        t.modelId
    )
  );
  check(
    "timing log separates application overhead from provider latency",
    successes.every(
      t =>
        typeof t.rateLimitMs === "number" &&
        typeof t.bodyReadMs === "number" &&
        typeof t.parseMs === "number" &&
        typeof t.routeMs === "number" &&
        typeof t.contextMs === "number" &&
        typeof t.backendOverheadMs === "number" &&
        typeof t.firstByteForwardedMs === "number" &&
        t.backendOverheadMs <= t.totalMs &&
        t.firstByteForwardedMs <= t.totalMs
    ),
    JSON.stringify(
      successes.slice(0, 1).map(t => ({
        backendOverheadMs: t.backendOverheadMs,
        firstByteForwardedMs: t.firstByteForwardedMs,
        totalMs: t.totalMs,
      }))
    )
  );
  check("timing log never contains prompt content", !appLog.includes(sentinel));
  check(
    "timing log carries auto routing + fallback fields",
    timingLines.some(
      t =>
        t.requestedMode === "auto" &&
        t.autoRouted === true &&
        t.fallbackUsed === true &&
        t.fallbackFromModelId === "z-ai/glm-5.3-flash" &&
        Array.isArray(t.attemptedModelIds) &&
        t.attemptedModelIds.length === 2
    ) &&
      timingLines.some(t => t.requestedMode === "auto" && t.category === "fast"),
    JSON.stringify(timingLines.filter(t => t.requestedMode === "auto").slice(0, 3))
  );
  check(
    "timing log carries resolved + NVIDIA-reported model IDs and usage",
    successes.some(
      t =>
        t.resolvedModelId === t.modelId &&
        t.reportedModelId === t.modelId &&
        t.completionTokens === 7 &&
        t.promptTokens === 11
    )
  );

  // 3) Upstream 404: clear error, attribution, exactly one upstream call.
  const before404 = receivedModels.length;
  const res404 = await postChat(base, {
    messages: [{ role: "user", content: "UPSTREAM404" }],
    model: "coding",
  });
  const body404 = await res404.json();
  check("upstream 404 surfaces as 404", res404.status === 404);
  check(
    "404 names the unavailable model + ID",
    typeof body404.error === "string" &&
      body404.error.includes("z-ai/glm-5.3-flash") &&
      body404.error.includes("unavailable")
  );
  check(
    "404 attribution via header + body",
    res404.headers.get("x-shankargpt-model-id") === "z-ai/glm-5.3-flash" &&
      body404.modelId === "z-ai/glm-5.3-flash"
  );
  check(
    "no silent fallback model was tried",
    receivedModels.length === before404 + 1
  );

  // 3b) Upstream error mapping: 401/403/429 pass through, 500 -> 502,
  // each still attributed to the resolved model, no fallback call.
  for (const [marker, expected] of [
    ["ERR401", 401],
    ["ERR403", 403],
    ["ERR429", 429],
    ["ERR500", 502],
  ]) {
    const callsBefore = receivedModels.length;
    const res = await postChat(base, {
      messages: [{ role: "user", content: marker }],
      model: "general",
    });
    const body = await res.json().catch(() => ({}));
    check(
      `upstream ${marker} -> ${expected}`,
      res.status === expected &&
        res.headers.get("x-shankargpt-model-id") === "qwen/qwen4-35b-a3b" &&
        body.modelId === "qwen/qwen4-35b-a3b",
      `status=${res.status}`
    );
    check(
      `upstream ${marker}: exactly one upstream call (no fallback)`,
      receivedModels.length === callsBefore + 1
    );
  }

  // 3c) Empty upstream stream: 200 with no frames (client renders its
  // empty-response path), headers still attributed.
  {
    const res = await postChat(base, {
      messages: [{ role: "user", content: "EMPTY200" }],
      model: "fast",
    });
    const body = await res.text();
    check(
      "empty upstream stream passes through as empty 200",
      res.status === 200 &&
        body === "" &&
        res.headers.get("x-shankargpt-model-id") ===
          "nvidia/nemotron-3.5-lightning-30b-a3b"
    );
  }

  // 3d) Malformed SSE frames from upstream are proxied untouched; the
  // valid frames around them remain intact for the client parser.
  {
    const res = await postChat(base, {
      messages: [{ role: "user", content: "MALFORMED" }],
      model: "general",
    });
    const body = await res.text();
    check(
      "malformed frames pass through, valid frames intact",
      res.status === 200 &&
        body.includes("this is not an sse frame") &&
        body.includes("Mock reply")
    );
  }

  // 3e) Concurrent requests for different modes all succeed
  // independently (backend carries no shared per-request state).
  {
    const results = await Promise.all(
      Object.entries(EXPECTED).map(async ([mode, [modelId]]) => {
        const res = await postChat(base, {
          messages: [{ role: "user", content: "concurrent hi" }],
          model: mode,
        });
        const body = await res.text();
        return (
          res.status === 200 &&
          res.headers.get("x-shankargpt-model-id") === modelId &&
          body.includes(`from ${modelId}`)
        );
      })
    );
    check("four concurrent mode requests succeed independently", results.every(Boolean));
  }

  // 4) Invalid payloads.
  const upstreamBeforeInvalid = receivedModels.length;

  let res = await postChat(base, {
    messages: [{ role: "user", content: "hi" }],
    model: "bogus",
  });
  check("unknown model category -> 400", res.status === 400);
  await res.text();

  res = await postChat(base, {
    messages: [{ role: "user", content: "hi" }],
    model: "evil/model-x",
  });
  check("client-supplied raw model ID -> 400", res.status === 400);
  await res.text();

  res = await postChat(base, null, "{not valid json");
  check("malformed JSON -> 400", res.status === 400);
  await res.text();

  res = await postChat(base, {
    messages: Array.from({ length: 41 }, () => ({
      role: "user",
      content: "x",
    })),
    model: "general",
  });
  check("41 messages -> 400", res.status === 400);
  await res.text();

  res = await postChat(base, {
    messages: Array.from({ length: 5 }, () => ({
      role: "user",
      content: "a".repeat(25_000),
    })),
    model: "general",
  });
  check("total input over cap -> 400", res.status === 400);
  await res.text();

  res = await postChat(base, {
    messages: [{ role: "user", content: "a".repeat(300_000) }],
    model: "general",
  });
  check("body over byte cap -> 413", res.status === 413);
  await res.text();

  check(
    "invalid requests never reached upstream",
    receivedModels.length === upstreamBeforeInvalid
  );

  // 5) Stop: aborting the client fetch cancels the upstream request.
  const abortBaseline = upstreamAborts;
  const controller = new AbortController();
  const slowRes = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "user", content: "SLOWSTREAM" }],
      model: "fast",
    }),
    signal: controller.signal,
  });
  const reader = slowRes.body.getReader();
  const first = await reader.read();
  check(
    "slow stream delivers first chunk before abort",
    !first.done && first.value && first.value.length > 0
  );
  controller.abort();
  let propagated = false;
  for (let i = 0; i < 20 && !propagated; i++) {
    await new Promise(r => setTimeout(r, 150));
    propagated = upstreamAborts > abortBaseline;
  }
  check("client abort cancels the upstream NVIDIA request", propagated);

  // The same server handles a fresh request normally after an abort.
  {
    const res = await postChat(base, {
      messages: [{ role: "user", content: "hi again" }],
      model: "fast",
    });
    const body = await res.text();
    check(
      "request after abort succeeds (retry path)",
      res.status === 200 && body.includes("Mock reply")
    );
  }

  await stopApp();

  // Phase B: rate limiting (fresh instance, tiny budget).
  const limitedBase = await startApp({ KOPPUGPT_RATE_LIMIT_PER_MINUTE: "3" });
  let lastStatus = 0;
  let retryAfter = null;
  for (let i = 0; i < 4; i++) {
    const res = await postChat(limitedBase, {
      messages: [{ role: "user", content: "hi" }],
      model: "general",
    });
    lastStatus = res.status;
    retryAfter = res.headers.get("retry-after");
    await res.text();
  }
  check("4th request over a 3/min budget -> 429", lastStatus === 429);
  check("429 carries Retry-After", Number(retryAfter) >= 1);
  await stopApp();

  // Phase C: upstream idle timeout. With a 400ms idle budget, a stream
  // that stalls for 8s between chunks must be cut off promptly (not
  // after the mock's full delay), and the timing log must say timeout.
  {
    const timeoutBase = await startApp({
      KOPPUGPT_RATE_LIMIT_PER_MINUTE: "1000",
      KOPPUGPT_UPSTREAM_IDLE_TIMEOUT_MS: "400",
    });
    const started = Date.now();
    let terminatedEarly = false;
    let readError = false;
    try {
      const res = await postChat(timeoutBase, {
        messages: [{ role: "user", content: "SLOWSTREAM" }],
        model: "fast",
      });
      const reader = res.body.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {
      readError = true; // stream errored by the server-side abort
    }
    const elapsed = Date.now() - started;
    terminatedEarly = elapsed < 7_000;
    check(
      "stalled stream is cut off by idle timeout (not mock's 8s delay)",
      terminatedEarly && (readError || elapsed >= 400),
      `elapsed=${elapsed}ms readError=${readError}`
    );
    await new Promise(r => setTimeout(r, 300));
    const timeoutLogged = appLog
      .split("\n")
      .some(line => line.includes('"outcome":"timeout"'));
    check("timeout outcome recorded in timing log", timeoutLogged);
    await stopApp();
  }

  // Phase D: upstream headers timeout. With a 500ms headers budget, a
  // provider that withholds response headers for 4s (queueing/cold
  // start) must produce a prompt 504, logged with
  // timeoutPhase=awaiting_response - distinct from a streaming stall.
  {
    const headersBase = await startApp({
      KOPPUGPT_RATE_LIMIT_PER_MINUTE: "1000",
      KOPPUGPT_UPSTREAM_HEADERS_TIMEOUT_MS: "500",
    });
    const started = Date.now();
    const res = await postChat(headersBase, {
      messages: [{ role: "user", content: "DELAYEDHEADERS" }],
      model: "coding",
    });
    const elapsed = Date.now() - started;
    const body = await res.json().catch(() => ({}));
    check(
      "delayed upstream headers -> 504 before mock responds",
      res.status === 504 && elapsed < 4_000,
      `status=${res.status} elapsed=${elapsed}ms`
    );
    check(
      "504 attributes the attempted resolved model",
      res.headers.get("x-shankargpt-model-id") === "z-ai/glm-5.3-flash" &&
        body.modelId === "z-ai/glm-5.3-flash"
    );
    await new Promise(r => setTimeout(r, 300));
    const phaseLogged = appLog
      .split("\n")
      .some(line => line.includes('"timeoutPhase":"awaiting_response"'));
    check("headers timeout logged with timeoutPhase", phaseLogged);
    await stopApp();
  }
  // Phase E: headers timeout in Auto mode. GLM withholds headers for
  // 4s; with a 500ms headers budget the primary times out in the
  // awaiting_response phase and Auto falls back once to General.
  {
    const fbBase = await startApp({
      KOPPUGPT_RATE_LIMIT_PER_MINUTE: "1000",
      KOPPUGPT_UPSTREAM_HEADERS_TIMEOUT_MS: "500",
    });
    const started = Date.now();
    const res = await postChat(fbBase, {
      messages: [
        {
          role: "user",
          content: "DELAYEDHEADERS fix this bug in my code function",
        },
      ],
      model: "auto",
    });
    const body = await res.text();
    const elapsed = Date.now() - started;
    check(
      "auto: headers timeout -> fallback succeeds promptly",
      res.status === 200 &&
        elapsed < 4_000 &&
        res.headers.get("x-shankargpt-fallback-used") === "true" &&
        res.headers.get("x-shankargpt-model-id") === "qwen/qwen4-35b-a3b" &&
        body.includes("Mock reply"),
      `status=${res.status} elapsed=${elapsed}ms`
    );
    await stopApp();
  }
  // Phase F: Auto first-visible-content budget. REASONINGONLY streams
  // reasoning deltas but no visible content on GLM; with a 600ms
  // Auto budget the attempt must abort and fall back to General.
  // Manual mode in the same env must NOT apply the budget or fall back.
  {
    const fcBase = await startApp({
      KOPPUGPT_RATE_LIMIT_PER_MINUTE: "1000",
      KOPPUGPT_AUTO_FIRST_CONTENT_TIMEOUT_MS: "600",
    });

    const callsF = receivedModels.length;
    const startedF = Date.now();
    const resF = await postChat(fcBase, {
      messages: [
        { role: "user", content: "REASONINGONLY fix this bug in my code function" },
      ],
      model: "auto",
    });
    const bodyF = await resF.text();
    const elapsedF = Date.now() - startedF;
    check(
      "auto: reasoning-only stream + first-content budget -> fallback",
      resF.status === 200 &&
        elapsedF < 2_500 &&
        resF.headers.get("x-shankargpt-fallback-used") === "true" &&
        resF.headers.get("x-shankargpt-fallback-from-model-id") ===
          "z-ai/glm-5.3-flash" &&
        resF.headers.get("x-shankargpt-model-id") === "qwen/qwen4-35b-a3b" &&
        bodyF.includes("Mock reply") &&
        JSON.stringify(receivedModels.slice(callsF)) ===
          JSON.stringify(["z-ai/glm-5.3-flash", "qwen/qwen4-35b-a3b"]),
      `status=${resF.status} elapsed=${elapsedF}ms calls=${JSON.stringify(receivedModels.slice(callsF))}`
    );
    await new Promise(r => setTimeout(r, 300));
    check(
      "first-content timeout logged with timeoutPhase",
      appLog.includes('"timeoutPhase":"awaiting_first_content"') ||
        appLog.includes('"autoFirstContentBudgetMs":600')
    );

    // Manual: no budget, no fallback; reasoning-only stream passes through.
    const callsM = receivedModels.length;
    const resM = await postChat(fcBase, {
      messages: [
        { role: "user", content: "REASONINGONLY fix this bug in my code function" },
      ],
      model: "coding",
    });
    const bodyM = await resM.text();
    check(
      "manual: reasoning-only stream passes through, no fallback/budget",
      resM.status === 200 &&
        resM.headers.get("x-shankargpt-fallback-used") === null &&
        receivedModels.length === callsM + 1 &&
        bodyM.includes("reasoning_content"),
      `status=${resM.status} calls=${receivedModels.length - callsM}`
    );

    // Cancellation during pre-content buffering: abort while the
    // server is still pulling GLM reasoning chunks; no fallback may
    // be attempted afterwards.
    const callsC = receivedModels.length;
    const abortsBefore = upstreamAborts;
    const ac = new AbortController();
    const pending = fetch(`${fcBase}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [
          { role: "user", content: "REASONINGONLY fix this bug in my code function" },
        ],
        model: "auto",
      }),
      signal: ac.signal,
    }).catch(() => undefined);
    await new Promise(r => setTimeout(r, 250));
    ac.abort();
    await pending;
    await new Promise(r => setTimeout(r, 1_200));
    check(
      "cancel during pre-content buffering -> upstream aborted, no fallback",
      upstreamAborts > abortsBefore &&
        JSON.stringify(receivedModels.slice(callsC)) ===
          JSON.stringify(["z-ai/glm-5.3-flash"]),
      `calls=${JSON.stringify(receivedModels.slice(callsC))} upstreamAbortsDelta=${upstreamAborts - abortsBefore}`
    );
    await stopApp();
  }

  // Phase G: one overall deadline spans both Auto attempts. Both
  // models stream reasoning only; first-content budgets (600ms each)
  // exhaust the single fallback, then 504 - no third attempt and no
  // deadline extension from the fallback.
  {
    const overallBase = await startApp({
      KOPPUGPT_RATE_LIMIT_PER_MINUTE: "1000",
      KOPPUGPT_AUTO_FIRST_CONTENT_TIMEOUT_MS: "600",
      KOPPUGPT_UPSTREAM_OVERALL_TIMEOUT_MS: "2500",
    });
    const callsG = receivedModels.length;
    const startedG = Date.now();
    const resG = await postChat(overallBase, {
      messages: [
        { role: "user", content: "REASONINGALL fix this bug in my code function" },
      ],
      model: "auto",
    });
    const bodyG = await resG.json().catch(() => ({}));
    const elapsedG = Date.now() - startedG;
    check(
      "overall deadline spans attempts: 504 after fallback budget, exactly 2 calls",
      resG.status === 504 &&
        elapsedG < 2_400 &&
        bodyG.modelId === "qwen/qwen4-35b-a3b" &&
        bodyG.fallbackUsed === true &&
        JSON.stringify(receivedModels.slice(callsG)) ===
          JSON.stringify(["z-ai/glm-5.3-flash", "qwen/qwen4-35b-a3b"]),
      `status=${resG.status} elapsed=${elapsedG}ms body=${JSON.stringify(bodyG)}`
    );
    await stopApp();
  }

  // Phase G: personal-context injection (lib/ai/personal-context.ts).
  // A question about Shankar's personality must add a personal-context
  // system message upstream containing personality facts (and ONLY the
  // relevant sections); an unrelated question must add none.
  {
    const pcBase = await startApp({
      KOPPUGPT_RATE_LIMIT_PER_MINUTE: "1000",
    });

    const before = receivedBodies.length;
    const res = await postChat(pcBase, {
      messages: [
        { role: "user", content: "Describe Shankar's personality." },
      ],
      model: "general",
    });
    await res.text();
    const upstreamMessages =
      receivedBodies[receivedBodies.length - 1]?.messages || [];
    const systemContents = upstreamMessages
      .filter(m => m.role === "system")
      .map(m => m.content);
    const personal = systemContents.find(c =>
      c.startsWith(
        "PERSONAL CONTEXT ABOUT SHANKAR VANGAVETI (relevant sections only)"
      )
    );
    check(
      "personal context: injected for personality question",
      res.status === 200 &&
        receivedBodies.length > before &&
        Boolean(personal) &&
        personal.includes("Ballaladeva") &&
        personal.includes("Iron Man"),
      `status=${res.status} systems=${systemContents.length}`
    );
    check(
      "personal context: only relevant sections (no Instagram leak)",
      Boolean(personal) && !personal.includes("shankarpawan8263"),
      personal ? "" : "no personal context message"
    );
    check(
      "personal context: main system prompt still present first",
      systemContents[0]?.includes("You are ShankarGPT") === true,
      systemContents[0]?.slice(0, 40)
    );

    const res2 = await postChat(pcBase, {
      messages: [{ role: "user", content: "Write a haiku about autumn." }],
      model: "general",
    });
    await res2.text();
    const unrelatedMessages =
      receivedBodies[receivedBodies.length - 1]?.messages || [];
    const unrelatedSystems = unrelatedMessages
      .filter(m => m.role === "system")
      .map(m => m.content);
    check(
      "personal context: not injected for unrelated question",
      res2.status === 200 &&
        !unrelatedSystems.some(c =>
          c.startsWith(
            "PERSONAL CONTEXT ABOUT SHANKAR VANGAVETI (relevant sections only)"
          )
        ),
      `status=${res2.status} systems=${unrelatedSystems.length}`
    );

    await stopApp();
  }

  // Phase H: early streaming. Manual mode commits as soon as upstream
  // headers arrive (response headers well before the 900ms reasoning
  // prefix ends); Auto keeps the pre-content pull so its fallback stays
  // safe and headers wait for visible content. KOPPUGPT_EARLY_STREAM=all
  // opts Auto into early streaming for operators who accept that trade.
  {
    const earlyBase = await startApp({ KOPPUGPT_RATE_LIMIT_PER_MINUTE: "1000" });
    const marker = "EARLYSTREAM fix this bug in my code function";

    const tManual = Date.now();
    const resManual = await postChat(earlyBase, {
      messages: [{ role: "user", content: marker }],
      model: "coding",
    });
    const manualHeadersMs = Date.now() - tManual;
    const bodyManual = await resManual.text();
    check(
      "manual early stream: response headers arrive before visible content",
      resManual.status === 200 && manualHeadersMs < 800,
      `headersMs=${manualHeadersMs}`
    );
    check(
      "manual early stream: reasoning prefix and content forwarded intact",
      bodyManual.includes("reasoning_content") && bodyManual.includes("now visible")
    );

    const tAuto = Date.now();
    const resAuto = await postChat(earlyBase, {
      messages: [{ role: "user", content: marker }],
      model: "auto",
    });
    const autoHeadersMs = Date.now() - tAuto;
    const bodyAuto = await resAuto.text();
    check(
      "auto default: pre-content buffering waits for visible content",
      resAuto.status === 200 &&
        autoHeadersMs >= 800 &&
        resAuto.headers.get("x-shankargpt-category") === "coding",
      `headersMs=${autoHeadersMs}`
    );
    check("auto default: content intact", bodyAuto.includes("now visible"));
    await stopApp();

    const allBase = await startApp({
      KOPPUGPT_RATE_LIMIT_PER_MINUTE: "1000",
      KOPPUGPT_EARLY_STREAM: "all",
    });
    const tAll = Date.now();
    const resAll = await postChat(allBase, {
      messages: [{ role: "user", content: marker }],
      model: "auto",
    });
    const allHeadersMs = Date.now() - tAll;
    const bodyAll = await resAll.text();
    check(
      "KOPPUGPT_EARLY_STREAM=all: auto commits at headers",
      resAll.status === 200 && allHeadersMs < 800 && bodyAll.includes("now visible"),
      `headersMs=${allHeadersMs}`
    );
    await new Promise(r => setTimeout(r, 300));
    check(
      "early-stream requests are labelled in the timing log",
      appLog.includes('"earlyStream":true')
    );
    await stopApp();

    const offBase = await startApp({
      KOPPUGPT_RATE_LIMIT_PER_MINUTE: "1000",
      KOPPUGPT_EARLY_STREAM: "off",
    });
    const tOff = Date.now();
    const resOff = await postChat(offBase, {
      messages: [{ role: "user", content: marker }],
      model: "coding",
    });
    const offHeadersMs = Date.now() - tOff;
    await resOff.text();
    check(
      "KOPPUGPT_EARLY_STREAM=off: manual keeps pre-content buffering",
      resOff.status === 200 && offHeadersMs >= 800,
      `headersMs=${offHeadersMs}`
    );
    await stopApp();
  }
} catch (error) {
  failures += 1;
  console.error("E2E ERROR:", error);
} finally {
  await stopApp().catch(() => undefined);
  mock.close();
}

if (failures > 0) {
  console.log(`\n${failures} E2E check(s) FAILED`);
  process.exit(1);
}
console.log("\nAll E2E checks passed");
