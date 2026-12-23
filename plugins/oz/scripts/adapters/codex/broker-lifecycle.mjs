// Modified for oz.
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { binaryAvailable, isAlive, spawnCommand, terminateProcessTree } from "../../lib/process.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../../lib/broker-endpoint.mjs";
import { home, atomicWrite, tryLock } from "../../core/store.mjs";
import { resolveWorkspaceRoot } from "../../lib/workspace.mjs";

function stateFile(cwd) {
  const key = createHash("sha256").update(resolveWorkspaceRoot(cwd)).digest("hex");
  return path.join(home(), "brokers", key + ".json");
}

function readSession(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

export function loadBrokerSession(cwd) {
  return readSession(stateFile(cwd));
}

export function codexVersion(cwd, env = process.env) {
  return binaryAvailable("codex", ["--version"], { cwd, env }).detail;
}

// Only the listening broker publishes its endpoint. A simultaneous cold start
// that loses this lock exits before spawning a second shared app-server.
export function claimBroker(cwd, endpoint, pidFile) {
  const file = stateFile(cwd);
  const release = tryLock("broker-" + path.basename(file, ".json"));
  if (!release) return null;
  const sessionDir = path.dirname(pidFile);
  return {
    publish(version) {
      fs.writeFileSync(pidFile, process.pid + "\n");
      atomicWrite(file, { endpoint, pidFile, pid: process.pid, sessionDir, codexVersion: version });
    },
    close() {
      const current = readSession(file);
      if (current?.pid === process.pid && current.endpoint === endpoint) fs.unlinkSync(file);
      release();
      fs.rmSync(pidFile, { force: true });
      fs.rmdirSync(sessionDir);
    }
  };
}

function connect(endpoint) {
  return net.createConnection({ path: parseBrokerEndpoint(endpoint).path });
}

function unavailable(error) {
  return error.code === "ENOENT" || error.code === "ECONNREFUSED";
}

function ready(endpoint) {
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint);
    socket.on("connect", () => {
      socket.end();
      resolve(true);
    });
    socket.on("error", error => {
      if (unavailable(error)) resolve(false);
      else reject(error);
    });
  });
}

export async function sendBrokerShutdown(endpoint) {
  await new Promise((resolve, reject) => {
    const socket = connect(endpoint);
    socket.on("connect", () => socket.end('{"id":1,"method":"broker/shutdown","params":{}}\n'));
    socket.resume();
    socket.on("error", error => {
      if (!unavailable(error)) reject(error);
    });
    socket.on("close", () => resolve());
  });
}

// Returns null when the caller should connect directly.
export async function ensureBrokerSession(cwd, { env = process.env, start = true } = {}) {
  const existing = loadBrokerSession(cwd);
  if (existing && existing.codexVersion === codexVersion(cwd, env)) {
    if (await ready(existing.endpoint)) return existing;
  } else if (existing && isAlive(existing.pid)) {
    // After a Codex upgrade the old broker may still serve another window.
    // Connecting, even to probe it, would restart its idle timeout.
    return null;
  }
  if (!start) return null;

  // Unix socket paths have a 104-byte limit on macOS, independent of OZ_HOME.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oz-"));
  const endpoint = createBrokerEndpoint(dir);
  const script = fileURLToPath(new URL("./app-server-broker.mjs", import.meta.url));
  const pidFile = path.join(dir, "broker.pid");
  let child;
  let listening = false;
  try {
    child = spawnCommand(process.execPath, [script, "serve", "--cwd", cwd, "--endpoint", endpoint, "--pid-file", pidFile], {
      cwd, env: { ...env, OZ_HOME: home() }, detached: true, stdio: "ignore"
    });
    await once(child, "spawn");
    child.unref();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) return null;
      if (await ready(endpoint)) {
        listening = true;
        return loadBrokerSession(cwd);
      }
      await sleep(50);
    }
    return null;
  } finally {
    if (!listening) {
      if (child?.pid && child.exitCode === null && child.signalCode === null) terminateProcessTree(child.pid);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
