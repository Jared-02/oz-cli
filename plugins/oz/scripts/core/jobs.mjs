import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isAlive, spawnCommand, terminateProcessTree } from "../lib/process.mjs";
import { active, eventsFile, home, lockOwner, prune, readJob, save, sessionKey, tryLock } from "./store.mjs";
import { agentEnv } from "./config.mjs";
import { render, summary } from "./render.mjs";

const entry = fileURLToPath(new URL("../oz.mjs", import.meta.url));

/** @returns {import("./contract").JobRecord} */
export function newJob({ hostSessionId, target, jobClass, request, retention, title }) {
  const id = "job-" + randomBytes(4).toString("hex");
  const now = new Date().toISOString();
  const { cwd, workspaceRoot, mode, network, model, effort, depth } = request;
  const logFile = path.join(home(), "logs", id + ".log");
  fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  for (const file of [logFile, eventsFile(logFile)]) {
    fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  }
  return {
    id, host: process.env.OZ_HOST ?? "cli", hostSessionId, target, jobClass,
    status: "queued", phase: "queued", workspaceRoot, cwd,
    remoteSessionId: null, remoteTurnId: null, resumeCommand: null, ephemeral: Boolean(request.target),
    mode, network: request.target ? "native" : network, addDirs: request.addDirs ?? [], model, effort,
    effectiveModel: null, effectiveEffort: null, depth, title, summary: title,
    touchedFiles: [], denials: [], pendingQuestions: [], failureKind: null, errorMessage: null,
    request: { ...request, jobId: id, retention }, output: null, pid: process.pid, logFile,
    createdAt: now, updatedAt: now, completedAt: null
  };
}

function log(job, message) {
  fs.appendFileSync(job.logFile, `[${new Date().toISOString()}] ${message}\n`);
}

function finish(job, status, failureKind = null, errorMessage = null, finalMessage = "", notes = []) {
  Object.assign(job, {
    status, phase: status, failureKind, errorMessage, pid: null,
    completedAt: new Date().toISOString(), output: { finalMessage, rendered: "", notes }
  });
  job.summary = summary(finalMessage || errorMessage || job.title);
  job.output.rendered = render(job);
  log(job, [status, errorMessage, ...notes].filter(Boolean).join("\n"));
  save(job);
  prune(job.request.retention);
  return job;
}

export function checkOrphan(job) {
  if (!active(job) || isAlive(job.pid)) return job;
  const release = tryLock(job.id);
  if (!release) return readJob(job.id);
  try {
    // The launcher may have handed off, or the owner finished, since our read.
    const latest = readJob(job.id);
    if (!active(latest) || latest.pid !== job.pid) return latest;
    return finish(latest, "failed", "orphaned", `Job owner ${latest.pid} exited without a final result.`);
  } finally {
    release();
  }
}

export async function background(job) {
  save(job);
  // EOF releases the worker only after the new PID is durable. If the
  // launcher dies before publication the worker will see a PID mismatch.
  let child;
  try {
    child = spawnCommand(process.execPath, [entry, "worker", job.id], {
      cwd: job.cwd, env: { ...process.env, OZ_HOME: home() }, detached: true, stdio: ["pipe", "ignore", "ignore"]
    });
    await once(child, "spawn");
  } catch (error) {
    return finish(job, "failed", "other", error.message);
  }
  child.unref();
  job.pid = child.pid;
  try {
    save(job);
  } finally {
    child.stdin.end();
  }
  return job;
}

export async function runJob(job, adapter) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on("SIGTERM", abort);
  // Closing a terminal can deliver SIGHUP twice, from the shell and the kernel.
  process.on("SIGHUP", abort);
  // Intercepted once, so a second Ctrl+C still ends a stuck process.
  process.once("SIGINT", abort);
  const { signal } = controller;
  const { retention, requestedNetwork, ...request } = job.request;
  const notes = adapter.controlsNetwork === false && requestedNetwork
    ? [`${adapter.id} decides network access through its own rules. --network had no effect.`] : [];
  /** @type {(() => void) | null} */
  let release = null;
  function lock(id) {
    const key = sessionKey(job.target, id);
    release = tryLock(key);
    if (!release) {
      const pid = lockOwner(key);
      const owner = isAlive(Number(pid)) ? " by another oz process (PID " + pid + ")" : "";
      throw new Error("Session " + id + " on " + job.target + " is in use" + owner +
        ". oz status lists running jobs. --fresh starts a new session.");
    }
  }

  /** @type {import("./contract").AdapterCallbacks} */
  const callbacks = {
    onRemoteSession({ remoteSessionId, remoteTurnId, network, model, effort }) {
      if (!release) lock(remoteSessionId);
      job.remoteSessionId = remoteSessionId;
      job.remoteTurnId = remoteTurnId;
      if (network) job.network = network;
      if (model !== undefined) job.effectiveModel = model;
      if (effort !== undefined) job.effectiveEffort = effort;
      job.resumeCommand = job.ephemeral ? null : adapter.formatResumeCommand(remoteSessionId);
      save(job);
    },
    onProgress({ message, phase }) {
      log(job, message);
      if (phase && phase !== job.phase) {
        job.phase = phase;
        save(job);
      }
    },
    onEvent(event) { fs.appendFileSync(eventsFile(job.logFile), JSON.stringify(event) + "\n"); },
    onLog(title, body) { log(job, title + "\n" + body); },
    onDenial(denial) { job.denials.push(denial); save(job); },
    onQuestion(question) { job.pendingQuestions.push(question); save(job); }
  };

  try {
    job.status = "running";
    job.phase = "starting";
    save(job);
    let result;
    try {
      if (request.resumeRemoteSessionId) lock(request.resumeRemoteSessionId);
      const availability = await adapter.checkAvailability(job.cwd);
      if (!availability.available) {
        result = { status: "failed", failureKind: "cli_unavailable", errorMessage: availability.detail };
      } else if (!signal.aborted) {
        const input = { ...request, signal, env: agentEnv(job.depth) };
        result = request.target ? await adapter.runReview(input, callbacks) : await adapter.runTask(input, callbacks);
        job.remoteSessionId = result.remoteSessionId ?? job.remoteSessionId;
        job.remoteTurnId = result.remoteTurnId ?? job.remoteTurnId;
        job.ephemeral = result.ephemeral;
        job.resumeCommand = job.remoteSessionId && !job.ephemeral ? adapter.formatResumeCommand(job.remoteSessionId) : null;
        job.touchedFiles = result.touchedFiles;
      }
    } catch (error) {
      result = { status: "failed", failureKind: "other", errorMessage: error instanceof Error ? error.message : String(error) };
    }
    notes.push(...result?.notes ?? []);
    if (signal.aborted) return finish(job, "cancelled", null, result?.errorMessage, result?.finalMessage, notes);
    return finish(job, result.status, result.failureKind, result.errorMessage, result.finalMessage, notes);
  } finally {
    release?.();
    for (const name of ["SIGTERM", "SIGINT", "SIGHUP"]) process.off(name, abort);
  }
}

async function waitForExit(pid, timeout) {
  const end = Date.now() + timeout;
  while (isAlive(pid) && Date.now() < end) await sleep(25);
  return !isAlive(pid);
}

/** Without an adapter for the job's target, only its fallback is skipped. */
export async function cancel(job, adapter, timeout = 3000) {
  const release = tryLock(job.id);
  if (!release) throw new Error(`Job ${job.id} is already being stopped.`);
  try {
    job = readJob(job.id);
    while (active(job)) {
      const pid = job.pid;
      if (isAlive(pid) && process.platform !== "win32") {
        try {
          process.kill(pid, "SIGTERM");
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
        await waitForExit(pid, timeout);
      }
      if (isAlive(pid)) {
        terminateProcessTree(pid, { signal: "SIGKILL" });
        if (!await waitForExit(pid, 500)) throw new Error(`Owner ${pid} is still running.`);
      }
      // Only a read after this PID's death can authorize a fallback write.
      // A launcher may instead have handed ownership to a live worker.
      job = readJob(job.id);
      if (active(job) && job.pid === pid) {
        const result = finish({ ...job }, "cancelled");
        const fallback = await adapter?.cancel?.(job);
        if (fallback && fs.existsSync(job.logFile)) log(job, fallback.detail);
        return result;
      }
    }
    return job;
  } finally {
    release();
  }
}
