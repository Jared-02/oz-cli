// Modified for oz.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { initGitRepo, makeTempDir } from "./helpers.mjs";
import { stub } from "./stub.mjs";
import { main } from "../plugins/oz/scripts/core/cli.mjs";
import { cancel, checkOrphan } from "../plugins/oz/scripts/core/jobs.mjs";
import { home, listJobs, readJob, save, sessionKey } from "../plugins/oz/scripts/core/store.mjs";

let cwd;
test.beforeEach(() => {
  cwd = makeTempDir();
  process.env.OZ_HOME = makeTempDir();
  process.env.XDG_CONFIG_HOME = process.env.APPDATA = makeTempDir();
});

const run = ["run", "--target", "stub"];
function cli(...args) {
  return main([...args, "--cwd", cwd], [stub]);
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

async function contenders(t, ...inputs) {
  const children = inputs.map(args => {
    const child = fork(new URL("./stub.mjs", import.meta.url), args, { cwd, silent: true, execArgv: [] });
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => stdout += data);
    child.stderr.on("data", data => stderr += data);
    const done = once(child, "close").then(([code]) => ({ code, stdout, stderr }));
    return { child, ready: once(child, "message"), done };
  });
  await Promise.all(children.map(child => child.ready));
  for (const { child } of children) child.send("start");
  return children;
}

async function running() {
  for (let attempt = 0; attempt < 200; attempt++) {
    const job = listJobs().find(row => row.status === "running" && row.remoteTurnId);
    if (job) return job;
    await sleep(20);
  }
  assert.fail("No running job with a remote session");
}

test("global storage honors OZ_HOME and the platform data directory", () => {
  const root = makeTempDir();
  assert.equal(home(), process.env.OZ_HOME);
  delete process.env.OZ_HOME;
  process.env.XDG_DATA_HOME = process.env.LOCALAPPDATA = root;
  assert.equal(home(), path.join(root, "oz"));
});

for (const [state, block, skip] of [
  ["cannot be created", dir => {
    fs.writeFileSync(dir, "");
    return path.join(dir, "oz");
  }, false],
  // Neither root nor Windows heeds the permission bits.
  ["is read-only", dir => {
    fs.mkdirSync(dir, { mode: 0o500 });
    return dir;
  }, process.platform === "win32" || process.getuid() === 0]
]) {
  test(`every command stops with the path and cause when the state directory ${state}`, { skip }, async () => {
    const dir = process.env.OZ_HOME = block(path.join(makeTempDir(), "state"));
    const adapter = new Proxy({ id: "stub" }, { get(target, key) {
      if (key in target) return target[key];
      throw new Error("adapter was used");
    } });
    const id = "job-12345678";
    for (const args of [
      [...run, "go"], [...run, "--background", "go"], [...run, "--resume-last", "go"],
      ["review", "--target", "stub", "--adversarial"], ["sessions"], ["status"], ["status", id, "--wait"],
      ["result", id], ["cancel"], ["cancel", id], ["setup"], ["transfer", "--target", "stub", "--source", "file"]
    ]) {
      await assert.rejects(main([...args, "--cwd", cwd], [adapter]), error => {
        assert.ok(error.message.includes(dir), error.message);
        assert.match(error.message, /\(E[A-Z]+\).*sandbox/);
        return true;
      }, args.join(" "));
    }
    assert.match((await main(["--help"], [])).text, /oz run/);
    assert.deepEqual(listJobs(), []);
  });
}

test("a command leaves nothing but the state directory behind when there is no job", async () => {
  const dir = process.env.OZ_HOME = path.join(makeTempDir(), "new", "state");
  assert.deepEqual((await cli("sessions")).data, []);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("five concurrent CLI processes keep five complete records and logs", async t => {
  const children = await contenders(t, ...Array.from({ length: 5 }, () => [...run, "overlap"]));
  for (const { done } of children) {
    const result = await done;
    assert.equal(result.code, 0, result.stderr);
  }
  const jobs = listJobs();
  assert.equal(jobs.length, 5);
  for (const job of jobs) {
    assert.match(job.id, /^job-[0-9a-f]{8}$/);
    assert.equal(job.status, "completed");
    assert.equal(job.request.prompt, "overlap");
    assert.equal(job.output.finalMessage, "Task finished");
    assert.match(fs.readFileSync(job.logFile, "utf8"), /log-only detail/);
  }
  assert.deepEqual(fs.readdirSync(path.join(home(), "locks")), []);
});

test("malformed job files surface and temp files are ignored", () => {
  const dir = path.join(home(), "jobs");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "job-12345678.json.partial.tmp"), "{");
  assert.deepEqual(listJobs(), []);
  fs.writeFileSync(path.join(dir, "job-12345678.json"), "{");
  assert.throws(listJobs, SyntaxError);
});

test("retention prunes terminal jobs with their logs and keeps running and queued jobs", async () => {
  write(path.join(cwd, ".oz.json"), { retention: 1 });
  const jobs = [];
  for (const status of ["running", "queued", "completed"]) {
    const { data } = await cli(...run, status);
    const job = readJob(data.jobId);
    job.status = status;
    job.pid = status === "completed" ? null : process.pid;
    save(job);
    jobs.push(job);
  }
  await cli(...run, "latest");
  assert.equal(listJobs().length, 3);
  for (const job of jobs) {
    assert.equal(fs.existsSync(job.logFile), job.status !== "completed");
    assert.equal(fs.existsSync(job.logFile.replace(/\.log$/, ".events.ndjson")), job.status !== "completed");
    assert.equal(listJobs().some(row => row.id === job.id), job.status !== "completed");
  }
});

test("status prioritizes active jobs and caps the list at ten or --limit", async () => {
  const { data } = await cli(...run, "oldest");
  const oldest = readJob(data.jobId);
  save({ ...oldest, status: "running", pid: process.pid });
  let latest;
  for (let i = 0; i < 11; i++) latest = (await cli(...run, "finished")).data;
  assert.equal((await cli("status")).data.length, 10);
  assert.deepEqual((await cli("status", "--limit", "2")).data.map(row => row.jobId), [oldest.id, latest.jobId]);
});

test("a live queued worker and a newly handed-off PID survive stale orphan checks", async () => {
  const { data } = await cli(...run, "slow");
  const job = readJob(data.jobId);
  Object.assign(job, { status: "queued", pid: process.pid, createdAt: "2000-01-01T00:00:00.000Z" });
  save(job);
  assert.equal(checkOrphan({ ...job, pid: 2147483647 }).status, "queued");
  assert.equal((await cli("status", job.id)).data.status, "queued");
});

for (const command of ["sessions", "status", "result"]) {
  test(`${command} detects dead owners and preserves orphaned terminal state`, async t => {
    const [{ child, done }] = await contenders(t, [...run, "hold"]);
    const job = await running();
    child.kill("SIGKILL");
    await done;
    const response = await cli(command);
    if (command === "status") assert.match(response.text, /orphaned/);
    const orphan = readJob(job.id);
    assert.equal(orphan.status, "failed");
    assert.equal(orphan.failureKind, "orphaned");
    assert.equal(orphan.pid, null);
    assert.match(orphan.output.rendered, /orphaned/);
    assert.equal((await cli("status", job.id)).data.failureKind, "orphaned");
  });
}

test("simultaneous stale lock reclaim admits exactly one resume", async t => {
  const id = randomUUID();
  const lock = path.join(home(), "locks", sessionKey("stub", id) + ".lock");
  write(lock, 2147483647);
  write(lock.replace(/\.lock$/, ".reap.lock"), 2147483647);
  const args = [...run, "--resume", id, "hold"];
  const children = await contenders(t, args, args);
  const job = await running();
  const loser = children.find(({ child }) => child.pid !== job.pid);
  const result = await loser.done;
  assert.equal(result.code, 1, result.stderr);
  assert.match(JSON.parse(result.stdout).errorMessage, /is in use/);
  assert.equal(Number(fs.readFileSync(lock)), job.pid);
  assert.equal((await cli("cancel", job.id)).data.status, "cancelled");
  assert.deepEqual(fs.readdirSync(path.dirname(lock)), []);
});

test("fresh and resumed jobs exclude competing job, UUID and resume-last attempts", async t => {
  const [owner] = await contenders(t, [...run, "hold"]);
  const job = await running();
  for (const args of [["--resume", job.id], ["--resume", job.remoteSessionId], ["--resume-last"]]) {
    const result = await cli(...run, ...args, "overlap");
    assert.equal(result.exitCode, 1);
    assert.ok(result.data.errorMessage.includes("PID " + job.pid));
    assert.match(result.data.errorMessage, /oz status.*--fresh/);
  }
  assert.equal((await cli("cancel")).data.status, "cancelled");
  await owner.done;
  const [resuming] = await contenders(t, [...run, "--resume", job.id, "hold"]);
  const resumed = await running();
  assert.equal(resumed.remoteSessionId, job.remoteSessionId);
  assert.match((await cli(...run, "--resume", job.id, "overlap")).data.errorMessage, /is in use/);
  await cli("cancel", resumed.id);
  await resuming.done;
});

test("cancel uses the adapter fallback only after a dead owner left no terminal state", async t => {
  const [{ child, done }] = await contenders(t, [...run, "hold"]);
  const job = await running();
  child.kill("SIGKILL");
  await done;
  await cli("cancel", job.id);
  assert.equal(readJob(job.id).status, "cancelled");
  assert.match(fs.readFileSync(job.logFile, "utf8"), /fallback called/);
});

test("a job whose adapter has no cancel fallback is still cancelled after its owner died", async t => {
  const [{ child, done }] = await contenders(t, [...run, "hold"]);
  const job = await running();
  child.kill("SIGKILL");
  await done;
  const { cancel: _, ...adapter } = stub;
  assert.equal((await cancel(job, adapter)).status, "cancelled");
  assert.equal(readJob(job.id).status, "cancelled");
});

test("oz cancel stops a job on a target this version does not know", async t => {
  for (const [args, orphan] of [[id => [id], false], [id => [id], true], [() => [], false]]) {
    const [{ child, done }] = await contenders(t, [...run, "hold"]);
    const job = await running();
    if (orphan) {
      child.kill("SIGKILL");
      await done;
    }
    const { data } = await main(["cancel", ...args(job.id), "--cwd", cwd], []);
    await done;
    assert.equal(data.jobId, job.id);
    assert.equal(readJob(job.id).status, "cancelled");
    assert.doesNotMatch(fs.readFileSync(job.logFile, "utf8"), /fallback called/);
  }
});

test("repeated SIGHUP is survived and a second SIGINT ends a stuck owner", { skip: process.platform === "win32" }, async t => {
  const [{ child, done }] = await contenders(t, [...run, "ignore abort"]);
  await running();
  for (const signal of ["SIGHUP", "SIGHUP", "SIGINT"]) {
    child.kill(signal);
    await sleep(100);
  }
  assert.equal(child.signalCode, null);
  child.kill("SIGINT");
  await done;
  assert.equal(child.signalCode, "SIGINT");
});

test("records without effective fields render the requested values", async () => {
  const { data } = await cli(...run, "--model", "picked", "go");
  assert.match(data.effectiveModel === null && readJob(data.jobId).output.rendered, /Model: picked \| Effort: inherited/);
  const { effectiveModel, effectiveEffort, ...old } = readJob(data.jobId);
  save({ ...old, status: "running", pid: process.pid, output: null });
  const status = await cli("status", data.jobId);
  assert.match(status.text, /Model: picked \| Effort: inherited/);
  assert.equal(status.data.effectiveModel, null);
  save(old);
});

test("cancel escalates a stuck owner and invokes fallback only after its exit", async t => {
  const [{ child, done }] = await contenders(t, [...run, "ignore abort"]);
  const job = await running();
  const adapter = { ...stub, async cancel(snapshot) {
    assert.equal(snapshot.pid, child.pid);
    assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
    return stub.cancel(snapshot);
  } };
  const result = await cancel(job, adapter, 100);
  await done;
  assert.equal(result.status, "cancelled");
  assert.match(fs.readFileSync(job.logFile, "utf8"), /fallback called/);
  assert.equal((await cli(...run, "--resume", job.id, "try again")).data.status, "completed");
});

test("injected adapter handles run, adversarial review, sessions, status, result and resume", async () => {
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "sample.txt"), "example content");
  const initial = await cli(...run, "first");
  assert.equal(initial.data.status, "completed");
  assert.equal(initial.data.resumeCommand, "stub reopen " + initial.data.remoteSessionId);
  const review = ["review", "--target", "stub"];
  await assert.rejects(cli(...review), /--adversarial/);
  const reviewed = await cli(...review, "--adversarial", "coverage");
  const record = readJob(reviewed.data.jobId);
  assert.equal(record.mode, "readonly");
  assert.match(record.request.prompt, /example content/);
  assert.match(record.request.prompt, /coverage/);
  assert.doesNotMatch(record.request.prompt, /Codex/);
  assert.ok(record.request.outputSchema.properties.verdict);
  assert.equal((await cli("sessions")).text.split("\n").length, 2);
  assert.match((await cli("sessions", "--limit", "1")).text, /^job-[a-f0-9]+ \| stub \| completed \| .* \| Review finished$/);
  assert.equal((await cli("status", record.id)).data.status, "completed");
  const result = await cli("result", record.id);
  assert.equal(result.text, record.output.rendered);
  assert.doesNotMatch(result.text, /log-only detail/);
  assert.match((await cli("result", record.id, "--verbose")).text, /log-only detail/);
  const resumed = await cli(...run, "--resume", record.id, "fix");
  assert.equal(resumed.data.remoteSessionId, record.remoteSessionId);
  assert.equal(resumed.data.mode, "readonly");
});

test("resume inherits latest settings including nulls and cwd across workspaces", async () => {
  const worktree = makeTempDir();
  const first = await main([...run, "--cwd", worktree, "--mode", "readonly", "--network", "off",
    "--add-dir", "one", "--add-dir=two", "--model", "v1", "initial"], [stub]);
  const second = await main([...run, "--resume", first.data.jobId, "--model", "v2", "next"], [stub]);
  assert.equal(second.data.remoteSessionId, first.data.remoteSessionId);
  write(path.join(worktree, ".oz.json"), { targets: { stub: { effort: "new-default" } } });
  const third = await main([...run, "--resume", first.data.jobId, "continue"], [stub]);
  const job = readJob(third.data.jobId);
  assert.equal(job.workspaceRoot, worktree);
  assert.equal(job.cwd, worktree);
  assert.equal(job.mode, "readonly");
  assert.deepEqual(job.addDirs, ["one", "two"].map(dir => path.join(worktree, dir)));
  assert.equal(job.network, "off");
  assert.equal(job.model, "v2");
  assert.equal(job.effort, null);
  const override = await cli(...run, "--resume", job.remoteSessionId, "--add-dir", "other", "--mode", "native", "edit");
  assert.equal(override.data.network, "native");
  const changed = await cli(...run, "--resume-last", "--mode", "auto", "new mode");
  assert.equal(changed.data.network, "on");
  const explicit = await cli(...run, "--resume-last", "--mode", "native", "--network", "off", "edit");
  assert.equal(explicit.data.network, "off");
  assert.equal(readJob(override.data.jobId).cwd, cwd);
  assert.deepEqual(readJob(override.data.jobId).addDirs, [path.join(cwd, "other")]);
});

test("target and resume syntax are explicit and an unknown UUID is resumable", async () => {
  await assert.rejects(cli("cancel", "--all"), /Unknown option/);
  for (const verb of ["run", "review"]) await assert.rejects(cli(verb), /--target/);
  await assert.rejects(cli("run", "--target", "unknown"), /Unknown target/);
  for (const value of ["continue", "job-one", "job-1234567z", "../../foo", "not-a-uuid"]) {
    await assert.rejects(cli(...run, "--resume", value, "go"), /job ID or UUID/);
  }
  await assert.rejects(cli(...run, "--resume-last", "--fresh", "go"), /mutually exclusive/);
  await assert.rejects(cli(...run, "--resume", randomUUID(), "--resume-last", "go"), /mutually exclusive/);
  const id = randomUUID();
  const result = await cli(...run, "--resume", id, "go");
  assert.equal(result.data.remoteSessionId, id);
  assert.equal(result.data.mode, "auto");
});

test("config layers, full exception and exact explicit aliases", async () => {
  const user = path.join(process.env.XDG_CONFIG_HOME, "oz", "config.json");
  const project = path.join(cwd, ".oz.json");
  write(user, { targets: { stub: { model: "user", mode: "native", effort: "user", aliases: { short: "large" } } } });
  write(project, { targets: { stub: { model: "short", mode: "full", aliases: { beta: "beta-1" } } } });
  const first = (await cli(...run, "a")).data;
  assert.equal(first.mode, "native");
  assert.equal(first.network, "native");
  assert.equal(first.model, "short");
  assert.equal(first.effort, "user");
  for (const [name, resolved] of [["short", "large"], ["Short", "Short"], ["beta", "beta-1"], ["a=b", "a=b"]]) {
    const row = (await cli(...run, "--mode", "full", "--model=" + name, "--effort", "custom", "go")).data;
    assert.equal(row.mode, "full");
    assert.equal(row.model, resolved);
    assert.equal(row.effort, "custom");
  }
  write(user, { targets: { stub: { mode: "full" } } });
  assert.equal((await cli(...run, "go")).data.mode, "full");
  write(user, {});
  assert.equal((await cli(...run, "go")).data.mode, "auto");
  await assert.rejects(cli(...run, "--mode", "bad", "go"), /mode/);
  await assert.rejects(cli(...run, "--network", "bad", "go"), /network/);
});

test("depth_limit precedes adapter calls, with environment above config", async () => {
  const adapter = { ...stub, checkAvailability() { throw new Error("adapter was called"); } };
  const invoke = () => main([...run, "--cwd", cwd, "test"], [adapter]);
  process.env.OZ_DEPTH = "2";
  try {
    assert.equal((await invoke()).data.failureKind, "depth_limit");
    write(path.join(cwd, ".oz.json"), { maxDepth: 3 });
    assert.equal((await invoke()).data.errorMessage, "adapter was called");
    process.env.OZ_MAX_DEPTH = "1";
    const blocked = await invoke();
    assert.equal(blocked.data.failureKind, "depth_limit");
    assert.equal(blocked.exitCode, 1);
    assert.equal(listJobs().length, 1);
  } finally {
    delete process.env.OZ_DEPTH;
    delete process.env.OZ_MAX_DEPTH;
  }
});

test("host filters isolate nested and null sessions while --all and direct IDs span roots", async () => {
  Object.assign(process.env, { OZ_HOST: "host", OZ_HOST_SESSION_ID: "outer", OZ_TRANSCRIPT_PATH: "transcript" });
  let env;
  const adapter = { ...stub, runTask(request, callbacks) {
    env = request.env;
    return stub.runTask(request, callbacks);
  } };
  const outer = await main([...run, "--cwd", cwd, "outer"], [adapter]);
  for (const key of ["OZ_HOST", "OZ_HOST_SESSION_ID", "OZ_TRANSCRIPT_PATH"]) {
    assert.equal(env[key], undefined);
    delete process.env[key];
  }
  assert.equal(env.OZ_DEPTH, "1");
  const nested = await cli(...run, "nested");
  await main([...run, "--cwd", makeTempDir(), "other root"], [stub]);
  await cli(...run, "--host-session", "second", "other host");
  assert.deepEqual((await cli("sessions")).data.map(row => row.jobId), [nested.data.jobId]);
  assert.equal((await cli("status", "--all")).data.length, 4);
  assert.equal((await cli("result", outer.data.jobId)).data.finalMessage, "Task finished");
  const scoped = ["--host-session", "outer"];
  assert.deepEqual((await main(["status", ...scoped], [stub])).data.map(row => row.jobId), [outer.data.jobId]);
  assert.equal((await cli(...run, ...scoped, "--resume-last", "again")).data.remoteSessionId, outer.data.remoteSessionId);
  assert.equal((await cli(...run, "--resume-last", "again")).data.remoteSessionId, nested.data.remoteSessionId);
});

test("cancel and orphan checks leave a terminal write by the exiting owner intact", async () => {
  const { data } = await cli(...run, "done");
  const original = readJob(data.jobId);
  const stale = { ...original, status: "running", pid: 2147483647, output: null };
  assert.deepEqual(checkOrphan(stale), original);
  const result = await cli("cancel", data.jobId);
  assert.equal(result.data.status, "completed");
  assert.deepEqual(readJob(data.jobId), original);
  assert.doesNotMatch(fs.readFileSync(original.logFile, "utf8"), /fallback called/);
});
