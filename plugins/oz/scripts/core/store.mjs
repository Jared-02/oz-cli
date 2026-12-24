import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { isAlive } from "../lib/process.mjs";

export const JOB_ID = /^job-[0-9a-f]{8}$/;

export function home() {
  if (process.env.OZ_HOME) return path.resolve(process.env.OZ_HOME);
  const base = process.platform === "win32" ? process.env.LOCALAPPDATA
    : process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.resolve(base, "oz");
}

/**
 * Writes a file because nothing less shows whether oz can work here. A sandbox may
 * hide the directory, which then reads as no jobs, and fs.access ignores Windows ACLs.
 */
export function checkHome() {
  const dir = home();
  const probe = path.join(dir, randomUUID() + ".tmp");
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      // A full disk still takes an empty file.
      fs.writeFileSync(probe, "oz", { flag: "wx", mode: 0o600 });
    } finally {
      fs.rmSync(probe, { force: true });
    }
  } catch (error) {
    throw new Error(`Cannot write to the oz state directory ${dir} (${error.code}). ` +
      "If this command ran in a terminal sandbox, retry it outside the sandbox.", { cause: error });
  }
}

export function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify(data) + "\n", { flag: "wx", mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, file);
        return;
      } catch (error) {
        if (process.platform !== "win32" || attempt >= 4 || !["EPERM", "EBUSY"].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function jobFile(id) {
  if (!JOB_ID.test(id)) throw new Error(`Invalid job ID: ${id}`);
  return path.join(home(), "jobs", id + ".json");
}

export function save(job) {
  job.updatedAt = new Date().toISOString();
  atomicWrite(jobFile(job.id), job);
}

export function readJob(id) {
  return JSON.parse(fs.readFileSync(jobFile(id), "utf8"));
}

export function listJobs() {
  const dir = path.join(home(), "jobs");
  if (!fs.existsSync(dir)) return [];
  const jobs = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json") || !JOB_ID.test(name.slice(0, -5))) continue;
    try {
      jobs.push(readJob(name.slice(0, -5)));
    } catch (error) {
      // Retention may remove a finished job between readdir and read.
      if (error.code !== "ENOENT") throw error;
    }
  }
  return jobs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function active(job) {
  return job.status === "running" || job.status === "queued";
}

export function inScope(job, hostSessionId, workspaceRoot) {
  return job.hostSessionId === hostSessionId && (hostSessionId !== null || job.workspaceRoot === workspaceRoot);
}

export function eventsFile(logFile) {
  return logFile.replace(/\.log$/, ".events.ndjson");
}

export function prune(retention = 200) {
  for (const job of listJobs().filter(job => !active(job)).slice(retention)) {
    fs.rmSync(jobFile(job.id), { force: true });
    fs.rmSync(eventsFile(job.logFile), { force: true });
    fs.rmSync(job.logFile, { force: true });
  }
}

export function sessionKey(target, remoteSessionId) {
  return createHash("sha256").update(JSON.stringify([target, remoteSessionId])).digest("hex");
}

export function lockOwner(key) {
  try {
    return fs.readFileSync(path.join(home(), "locks", key + ".lock"), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

// A contender must see a dead owner both before and under the reclaim lock.
// A stale reclaim lock is itself reclaimable by exactly the same protocol.
export function tryLock(key) {
  const dir = path.join(home(), "locks");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, key + ".lock");
  function create() {
    // Create the lock inode with O_EXCL, then publish it without replacing
    // an existing owner. A crash can never expose a lock with no PID.
    const temp = path.join(dir, randomUUID() + ".tmp");
    fs.writeFileSync(temp, String(process.pid), { flag: "wx", mode: 0o600 });
    try {
      fs.linkSync(temp, file);
      return () => fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      return null;
    } finally {
      fs.unlinkSync(temp);
    }
  }
  const release = create();
  if (release) return release;
  const stale = lockOwner(key);
  if (stale === null) return create();
  if (isAlive(Number(stale))) return null;
  const guard = tryLock(key + ".reap");
  if (!guard) return null;
  try {
    if (lockOwner(key) === stale && !isAlive(Number(stale))) fs.unlinkSync(file);
    return create();
  } finally {
    guard();
  }
}
