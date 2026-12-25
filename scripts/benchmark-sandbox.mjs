// Isolated execution sandbox for benchmark-generated code.
//
// Model-generated JavaScript is NEVER executed on the host. It runs
// only inside a locked-down Docker container (no network, read-only
// rootfs and bind mount, memory/CPU/PID limits, no capabilities,
// non-root user, tmpfs scratch, empty environment - the parent
// benchmark process's NVIDIA_API_KEY is never passed in).
//
// Fail-closed: if Docker or the pinned image is unavailable locally,
// execution is refused and reported as
// "not_executed_sandbox_unavailable" - never silently downgraded to
// host execution, and never counted as a model failure. The image is
// preflight-checked with `docker image inspect`; nothing is pulled
// automatically during a benchmark run.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const SANDBOX_UNAVAILABLE = "not_executed_sandbox_unavailable";

// Pinned image (tag-pinned; override with BENCHMARK_SANDBOX_IMAGE for a
// digest-pinned local image in your own environment).
export const DEFAULT_SANDBOX_IMAGE = "node:22-alpine";

export const SANDBOX_LIMITS = {
  memory: "128m",
  cpus: "0.5",
  pidsLimit: 32,
  timeoutMs: 5000,
  maxOutputBytes: 64 * 1024,
};

export function sandboxImage() {
  return process.env.BENCHMARK_SANDBOX_IMAGE || DEFAULT_SANDBOX_IMAGE;
}

/**
 * Docker CLI arguments for one sandboxed run. Pure function of its
 * inputs (unit-testable): no shell anywhere, and no host environment
 * or secrets are included - the only --env entries are fixed strings.
 */
export function buildDockerArgs({ image, name, workDir }) {
  return [
    "run",
    "--rm",
    "--name", name,
    "--network", "none",
    "--read-only",
    "--memory", SANDBOX_LIMITS.memory,
    "--cpus", SANDBOX_LIMITS.cpus,
    "--pids-limit", String(SANDBOX_LIMITS.pidsLimit),
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--user", "1000:1000",
    "--mount", `type=bind,src=${workDir},dst=/work,readonly`,
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m",
    "--env", "HOME=/tmp",
    "--env", "NODE_ENV=production",
    "--workdir", "/work",
    image,
    "node",
    "main.cjs",
  ];
}

function spawnCollect(cmd, args, { timeoutMs = 10_000 } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      // env: {} - the Docker client itself receives NO host secrets.
      child = spawn(cmd, args, { env: {}, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      resolve({ code: -1, error: "spawn_failed" });
      return;
    }
    let out = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
        resolve({ code: -1, error: "timeout" });
      }
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { out += d; });
    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: -1, error: "spawn_failed", out });
    });
    child.on("close", code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, out });
    });
  });
}

async function forceRemoveContainer(name) {
  // Kill the whole named container, not just the Docker client.
  await spawnCollect("docker", ["rm", "-f", name], { timeoutMs: 10_000 }).catch(
    () => undefined
  );
}

/**
 * Check Docker CLI + pinned image presence WITHOUT pulling anything.
 * Returns { available, detail }.
 */
export async function checkSandboxAvailable(image = sandboxImage()) {
  const version = await spawnCollect("docker", ["--version"], {});
  if (version.error || version.code !== 0) {
    return { available: false, detail: "docker_unavailable" };
  }
  const inspect = await spawnCollect("docker", ["image", "inspect", image], {});
  if (inspect.error || inspect.code !== 0) {
    return {
      available: false,
      detail: "sandbox_image_not_present_locally",
    };
  }
  return { available: true, detail: "ok" };
}

/**
 * Run harness+code in the sandbox.
 * Returns one of:
 *  - { status: "passed", detail: "tests_passed" }
 *  - { status: "failed", detail: "exit_<n>" | "timeout" | "output_limit_exceeded" | "spawn_failed" }
 *  - { status: "not_executed_sandbox_unavailable", detail }
 * Temporary files are deleted only after the container/client process
 * has fully exited (close awaited) or was force-removed.
 */
export async function runCodeInSandbox({
  code,
  harness,
  timeoutMs = SANDBOX_LIMITS.timeoutMs,
  maxOutputBytes = SANDBOX_LIMITS.maxOutputBytes,
  image = sandboxImage(),
} = {}) {
  const preflight = await checkSandboxAvailable(image);
  if (!preflight.available) {
    return { status: SANDBOX_UNAVAILABLE, detail: preflight.detail };
  }

  const dir = mkdtempSync(path.join(tmpdir(), "shankargpt-bench-"));
  const name = `shankargpt-bench-${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(path.join(dir, "solution.js"), code);
    writeFileSync(path.join(dir, "main.cjs"), harness);
    const args = buildDockerArgs({ image, name, workDir: dir });

    return await new Promise(resolve => {
      let child;
      try {
        child = spawn("docker", args, {
          env: {},
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch {
        resolve({ status: "failed", detail: "spawn_failed" });
        return;
      }

      let outputBytes = 0;
      let output = "";
      let killReason = null; // "timeout" | "output_limit_exceeded"
      let settled = false;

      const killContainer = reason => {
        if (killReason) return;
        killReason = reason;
        void forceRemoveContainer(name);
        try { child.kill("SIGKILL"); } catch { /* container removal is the real stop */ }
      };

      const timer = setTimeout(() => killContainer("timeout"), timeoutMs);
      timer.unref?.();

      const onData = chunk => {
        outputBytes += chunk.length;
        if (outputBytes <= maxOutputBytes) output += chunk.toString();
        if (outputBytes > maxOutputBytes && !killReason) {
          killContainer("output_limit_exceeded");
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);

      child.on("error", async () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        await forceRemoveContainer(name);
        resolve({ status: "failed", detail: "spawn_failed" });
      });

      child.on("close", async codeNum => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // Ensure no container lingers even on the normal path (--rm
        // should have removed it; force-remove is idempotent).
        if (killReason) await forceRemoveContainer(name);
        if (killReason === "timeout") {
          resolve({ status: "failed", detail: "timeout" });
        } else if (killReason === "output_limit_exceeded") {
          resolve({ status: "failed", detail: "output_limit_exceeded" });
        } else if (codeNum === 0 && output.includes("PASS")) {
          resolve({ status: "passed", detail: "tests_passed" });
        } else {
          resolve({ status: "failed", detail: `exit_${codeNum ?? -1}` });
        }
      });
    });
  } finally {
    // Only reached after the child close/error path above has settled
    // (container exited or force-removed).
    rmSync(dir, { recursive: true, force: true });
  }
}
