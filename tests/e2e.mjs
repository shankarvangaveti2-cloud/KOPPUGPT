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
    const text = JSON.stringify(json.messages || []);

    if (text.includes("UPSTREAM404")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "model not found" } }));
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

    res.write(chunk("Mock reply "));
    res.write(chunk(`from ${json.model}`));
    res.write(
      `data: ${JSON.stringify({
        model: json.model,
        choices: [{ delta: {} }],
        usage: { completion_tokens: 7 },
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
      res.headers.get("x-koppugpt-model-id") === modelId &&
        res.headers.get("x-koppugpt-model-name") === modelName,
      `id=${res.headers.get("x-koppugpt-model-id")}`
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
  check("timing log never contains prompt content", !appLog.includes(sentinel));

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
    res404.headers.get("x-koppugpt-model-id") === "z-ai/glm-5.3-flash" &&
      body404.modelId === "z-ai/glm-5.3-flash"
  );
  check(
    "no silent fallback model was tried",
    receivedModels.length === before404 + 1
  );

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
