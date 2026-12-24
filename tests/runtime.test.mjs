// Modified for oz.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { isAlive } from "../plugins/oz/scripts/lib/process.mjs";
import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "../plugins/oz/scripts/adapters/codex/app-server.mjs";
import { ensureBrokerSession, loadBrokerSession, sendBrokerShutdown } from "../plugins/oz/scripts/adapters/codex/broker-lifecycle.mjs";
import { listJobs, readJob, save } from "../plugins/oz/scripts/core/store.mjs";
import { sessionVariables } from "../plugins/oz/scripts/hosts.mjs";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "oz");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "oz.mjs");
const SESSION_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs");

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition.");
}

const serverPidFiles = [];
const brokerClients = [];

test.beforeEach(() => {
  process.env.OZ_HOME = makeTempDir("oz-");
  process.env.XDG_CONFIG_HOME = process.env.APPDATA = makeTempDir();
});

test.afterEach(async () => {
  for (const client of brokerClients.splice(0)) await client.close();
  const dir = path.join(process.env.OZ_HOME, "brokers");
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir).filter(name => name.endsWith(".json"))) {
      const session = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      await sendBrokerShutdown(session.endpoint);
      await waitFor(() => !isAlive(session.pid));
      assert.equal(fs.existsSync(session.sessionDir), false);
    }
  }
  for (const file of serverPidFiles.splice(0)) {
    if (!fs.existsSync(file)) continue;
    const pids = fs.readFileSync(file, "utf8").trim().split("\n").map(Number);
    await waitFor(() => !pids.some(isAlive));
  }
});

function fixture(behavior, { direct = false } = {}) {
  const cwd = makeTempDir();
  const bin = makeTempDir();
  installFakeCodex(bin, behavior);
  serverPidFiles.push(path.join(bin, "fake-codex-state.json.pids"));
  const env = buildEnv(bin);
  // A missing broker endpoint exercises the existing direct transport fallback.
  if (direct) env.CODEX_COMPANION_APP_SERVER_ENDPOINT = "unix:" + path.join(bin, "missing.sock");
  const cli = (...args) => run(process.execPath, [SCRIPT, ...args], { cwd, env, timeout: 10000 });
  function json(...args) {
    const result = cli(...args, "--json");
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  }
  return {
    cwd, env, cli, json,
    order() {
      const file = path.join(bin, "fake-codex-state.json.order");
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
    },
    state: () => JSON.parse(fs.readFileSync(path.join(bin, "fake-codex-state.json"), "utf8"))
  };
}

const task = ["run", "--target", "codex"];
const review = ["review", "--target", "codex"];

test("oz on PATH runs from the caller's directory", () => {
  const cwd = makeTempDir("oz workspace ");
  const bin = path.join(PLUGIN_ROOT, "bin");
  const result = run("oz", ["sessions", "--json"], {
    cwd, env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), []);
});

test("depth_limit refuses background work before launching a worker or an agent", () => {
  const { env, cli } = fixture();
  env.OZ_DEPTH = "2";
  const result = cli(...task, "--background", "blocked", "--json");
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).failureKind, "depth_limit");
  assert.deepEqual(listJobs(), []);
  assert.equal(fs.existsSync(path.join(env.PATH.split(path.delimiter)[0], "fake-codex-state.json")), false);
});

for (const [behavior, provider, detail] of [
  ["review-ok", "openai", /ChatGPT login active/],
  ["api-key-account-only", "openai", /API key configured \(unverified\)/],
  ["provider-no-auth", "ollama", /Ollama is configured and does not require OpenAI authentication/],
  ["env-key-provider", "openai-custom", /OpenAI custom is configured and does not require OpenAI authentication/]
]) {
  test(`setup reports provider and auth via app-server (${behavior})`, () => {
    const { json } = fixture(behavior);
    const [report] = json("setup", "--target", "codex");
    assert.equal(report.available, true);
    assert.equal(report.version, "codex-cli test");
    assert.equal(report.auth.authenticated, true);
    assert.equal(report.auth.provider, provider);
    assert.match(report.auth.detail, detail);
  });
}

test("setup checks the selected CLI without npm", () => {
  const { env, json } = fixture();
  const bin = env.PATH.split(path.delimiter)[0];
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  env.PATH = bin;
  assert.equal(json("setup", "--target", "codex")[0].auth.authenticated, true);
});

test("setup reports the install command when the CLI is missing", () => {
  const { cli, env } = fixture();
  env.PATH = makeTempDir();
  const result = cli("setup");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /npm install -g @openai\/codex/);
});

test("setup reports how to authenticate when the provider requires login", () => {
  const result = fixture("logged-out").cli("setup", "--target", "codex");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /codex login/);
});

test("setup surfaces config read failures", () => {
  const result = fixture("config-read-fails").cli("setup", "--target", "codex");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /config\/read failed for cwd/);
});

test("transfer delegates the current Claude session directly to native import", () => {
  const home = makeTempDir();
  const repo = path.join(home, "repo");
  const binDir = makeTempDir();
  const sessionId = "sess-native-transfer";
  fs.mkdirSync(repo, { recursive: true });
  const projectDir = path.join(home, ".claude", "projects", "-repo");
  const sourcePath = path.join(projectDir, `${sessionId}.jsonl`);
  fs.mkdirSync(projectDir, { recursive: true });
  installFakeCodex(binDir);
  initGitRepo(repo);

  fs.writeFileSync(
    sourcePath,
    [
      { type: "custom-title", customTitle: "Native transfer" },
      { type: "user", cwd: repo, message: { role: "user", content: "Initial request" } },
      { type: "assistant", cwd: repo, message: { role: "assistant", content: "Initial answer" } },
      { type: "user", cwd: repo, message: { role: "user", content: "/oz:transfer" } }
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    "utf8"
  );
  const result = run("node", [SCRIPT, "transfer", "--target", "codex", "--json"], {
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      HOME: home,
      CODEX_HOME: path.join(home, ".codex"),
      OZ_TRANSCRIPT_PATH: sourcePath
    }
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  const canonicalSourcePath = fs.realpathSync(sourcePath);
  assert.equal(payload.remoteSessionId, "thr_1");
  assert.equal(payload.resumeCommand, "codex resume thr_1");

  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.threads.length, 1);
  assert.equal(fakeState.threads[0].ephemeral, false);
  assert.equal(fakeState.threads[0].name, "Native transfer");
  assert.equal(fakeState.lastExternalAgentImport.sourcePath, canonicalSourcePath);
  assert.deepEqual(
    fakeState.threads[0].visibleMessages.map((message) => message.text),
    ["Initial request", "Initial answer", "/oz:transfer"]
  );
});

test("transfer reports an actionable upgrade error when native import is unsupported", () => {
  const home = makeTempDir();
  const repo = path.join(home, "repo");
  const binDir = makeTempDir();
  const projectDir = path.join(home, ".claude", "projects", "-repo");
  const sourcePath = path.join(projectDir, "session.jsonl");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  installFakeCodex(binDir, "external-import-unsupported");
  initGitRepo(repo);
  fs.writeFileSync(
    sourcePath,
    `${JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "Continue this work." } })}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "transfer", "--target", "codex", "--source", sourcePath], {
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      HOME: home,
      CODEX_HOME: path.join(home, ".codex")
    }
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not support Claude session transfer/);
  assert.match(result.stderr, /@openai\/codex@latest/);
});

test("transfer fails visibly when native import completes without a ledger record", () => {
  const home = makeTempDir();
  const repo = path.join(home, "repo");
  const binDir = makeTempDir();
  const projectDir = path.join(home, ".claude", "projects", "-repo");
  const sourcePath = path.join(projectDir, "session.jsonl");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  installFakeCodex(binDir, "external-import-fails");
  initGitRepo(repo);
  fs.writeFileSync(
    sourcePath,
    `${JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "Do not lose this request." } })}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "transfer", "--target", "codex", "--source", sourcePath], {
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      HOME: home,
      CODEX_HOME: path.join(home, ".codex")
    }
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /did not record an imported thread/);
});

test("transfer rejects sources outside the Claude projects directory", () => {
  const home = makeTempDir();
  const repo = path.join(home, "repo");
  const binDir = makeTempDir();
  const sourcePath = path.join(home, "session.jsonl");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(home, ".claude", "projects"), { recursive: true });
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(
    sourcePath,
    `${JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "Outside source." } })}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "transfer", "--target", "codex", "--source", sourcePath], {
    cwd: repo,
    env: { ...buildEnv(binDir), HOME: home }
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /only from .*\.claude.*projects/);
});

for (const behavior of ["refreshable-auth", "provider-no-auth"]) {
  test(`run skips auth preflight (${behavior})`, () => {
    const { json } = fixture(behavior);
    assert.match(json(...task, "check").finalMessage, /Handled the requested task/);
  });
}

test("run surfaces the original authentication error", () => {
  const { cli } = fixture("auth-run-fails");
  const result = cli(...task, "check");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /authentication expired; run codex login/);
});

test("run preserves prompts, arbitrary model and effort, and sends null by default", () => {
  const { json, cli, cwd, state } = fixture();
  const prompt = "  What's \"here\"?\n\n";
  fs.writeFileSync(path.join(cwd, "request"), prompt);
  json(...task, "--prompt-file", "request");
  assert.equal(state().lastTurnStart.prompt, prompt);
  assert.equal(state().lastTurnStart.model, null);
  assert.equal(state().lastTurnStart.effort, null);
  json(...task, "--fresh", "--model", "spark", "--effort", "Next-Level", "exact");
  assert.equal(state().lastTurnStart.model, "spark");
  assert.equal(state().lastTurnStart.effort, "Next-Level");
  assert.equal(state().lastTurnStart.prompt, "exact");
  const literal = cli(...task, "--", "--json");
  assert.match(literal.stdout, /^# Oz Result/);
  assert.equal(state().lastTurnStart.prompt, "--json");
});

test("two independent sessions resume by job ID and resume-last in one host", () => {
  const { json, env, state, cli } = fixture();
  env.OZ_HOST_SESSION_ID = "one";
  const a = json(...task, "topic a");
  const b = json(...task, "topic b");
  for (const job of [a, b]) {
    json(...task, "--resume", job.jobId, "follow up");
    assert.equal(state().lastTurnStart.threadId, job.remoteSessionId);
    assert.equal(state().lastTurnStart.prompt, "follow up");
  }
  assert.equal(json(...task, "--resume-last", "again").remoteSessionId, b.remoteSessionId);
  env.OZ_HOST_SESSION_ID = "two";
  assert.equal(cli(...task, "--resume-last", "again").status, 1);
  assert.deepEqual(json("status"), []);
  assert.equal(json("status", "--all").length, 5);
});

test("native review uses working tree and base targets, logs reasoning and is ephemeral", () => {
  const { cwd, cli, json } = fixture("with-reasoning");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "change"), "hello");
  const first = json(...review);
  assert.match(first.finalMessage, /Reviewed uncommitted changes/);
  assert.equal(first.resumeCommand, null);
  assert.equal(readJob(first.jobId).ephemeral, true);
  assert.equal(cli(...task, "--resume", first.jobId, "again").status, 1);
  assert.match(json(...review, "--base", "main").finalMessage, /against main/);
  assert.match(json(...review, "check auth").finalMessage, /custom target/);
  assert.doesNotMatch(cli("result", first.jobId).stdout, /highest-risk|likely regression/);
  assert.match(json("result", first.jobId, "--verbose").log, /likely regression paths/);
  assert.match(json("result", first.jobId, "--verbose").log, /Review output/);
  for (const flags of [[], ["--adversarial"]]) {
    assert.match(cli(...review, ...flags, "--scope", "staged").stderr, /Unsupported review scope/);
  }
});

test("adversarial review includes git context, focus and schema and can be resumed", () => {
  const { cwd, json, state } = fixture();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "tracked"), "initial");
  run("git", ["add", "tracked"], { cwd });
  run("git", ["commit", "-m", "initial"], { cwd });
  const result = json(...review, "--adversarial", "--base", "main", "assess retries");
  assert.match(state().lastTurnStart.prompt, /branch diff against main/);
  assert.match(state().lastTurnStart.prompt, /assess retries/);
  assert.equal(JSON.parse(result.finalMessage).verdict, "needs-attention");
  assert.equal(json(...task, "--resume", result.jobId, "fix").remoteSessionId, result.remoteSessionId);
  for (const file of ["one", "two", "three"]) fs.writeFileSync(path.join(cwd, file), "new");
  json(...review, "--adversarial");
  assert.match(state().lastTurnStart.prompt, /lightweight summary/);
});

test("result keeps reasoning and full messages in verbose log only", () => {
  const { cli, json } = fixture("with-reasoning");
  const job = json(...task, "test");
  const result = cli("result");
  assert.match(result.stdout, /Handled the requested task/);
  assert.match(result.stdout, /codex resume thr_1/);
  assert.doesNotMatch(result.stdout, /Inspected the prompt/);
  assert.equal(json("result").finalMessage, job.finalMessage);
  assert.match(cli("result", job.jobId, "--verbose").stdout, /Inspected the prompt/);
  assert.match(fs.readFileSync(job.logFile, "utf8"), /Assistant message/);
  const verbose = json("result", job.jobId, "--verbose");
  assert.equal(verbose.eventsFile, job.logFile.replace(/\.log$/, ".events.ndjson"));
  assert.ok(cli("result", job.jobId, "--verbose").stdout.includes(verbose.eventsFile));
  assert.doesNotMatch(verbose.log, /item\/completed|turn\/completed/);
  const events = fs.readFileSync(verbose.eventsFile, "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(events.some(event => event.method === "item/completed" && event.params.item.type === "reasoning"));
  assert.equal(events.at(-1).method, "turn/completed");
});

for (const [behavior, description] of [
  ["with-subagent", "waits for the main answer after a subagent finishes"],
  ["with-late-subagent-message", "keeps the main answer when a subagent speaks last"],
  ["with-subagent-early-completion", "handles main turn completion before the start reply"]
]) {
  test("direct capture " + description, () => {
    const { json } = fixture(behavior, { direct: true });
    const job = json(...task, "check");
    assert.equal(job.finalMessage, "Handled the requested task.\nTask prompt accepted.");
    const log = fs.readFileSync(job.logFile, "utf8");
    assert.match(log, /Starting subagent design-challenger via collaboration tool: wait/);
    assert.match(log, /Subagent design-challenger reasoning summary\n- Questioned the retry strategy/);
    assert.match(log, /Subagent design-challenger message\nThe design assumes retries/);
  });
}

test("long OZ_HOME keeps broker metadata at home and the socket under tmpdir", () => {
  process.env.OZ_HOME = path.join(process.env.OZ_HOME, "x".repeat(120));
  const { json } = fixture();
  json(...task, "check");
  const dir = path.join(process.env.OZ_HOME, "brokers");
  const [name] = fs.readdirSync(dir);
  const record = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  assert.equal(path.dirname(record.sessionDir), os.tmpdir());
  if (process.platform !== "win32") assert.equal(record.endpoint, "unix:" + path.join(record.sessionDir, "broker.sock"));
});

test("broker starts lazily and is reused across review, adversarial review, run and setup", () => {
  const { cwd, json, state } = fixture();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "change"), "test");
  json("sessions");
  json("status");
  assert.equal(fs.existsSync(path.join(process.env.OZ_HOME, "brokers")), false);
  json(...review);
  assert.equal(state().appServerStarts, 1);
  json(...review, "--adversarial");
  json(...task, "check");
  json("setup", "--target", "codex");
  assert.equal(state().appServerStarts, 1);
});

for (const behavior of ["with-subagent", "with-late-subagent-message", "with-subagent-early-completion"]) {
  test(`shared broker returns the main answer and logs subagent work (${behavior})`, () => {
    const { json, state } = fixture(behavior);
    json(...task, "first");
    const result = json(...task, "second");
    assert.match(result.finalMessage, /^Handled the requested task/);
    assert.doesNotMatch(result.finalMessage, /duplicate side effects/);
    assert.match(fs.readFileSync(result.logFile, "utf8"), /Subagent design-challenger reasoning summary/);
    assert.match(fs.readFileSync(result.logFile, "utf8"), /duplicate side effects/);
    assert.equal(state().appServerStarts, 1);
  });
}

test("setup reuses the workspace broker and the broker receives only nested identity", () => {
  const { json, env, state, cwd } = fixture();
  Object.assign(env, { OZ_HOST: "claude", OZ_HOST_SESSION_ID: "host", OZ_TRANSCRIPT_PATH: "file", OZ_DEPTH: "1",
    CODEX_SESSION_ID: "main", CODEX_THREAD_ID: "child" });
  json(...task, "first");
  assert.deepEqual(state().env, { OZ_DEPTH: "2" });
  json("setup", "--target", "codex", "--cwd", cwd);
  assert.equal(state().appServerStarts, 1);
});

test("jobs belong to the session of the host that ran oz", () => {
  const { env, cli, json } = fixture();
  Object.assign(env, { OZ_HOST: "claude", OZ_HOST_SESSION_ID: "claude-session" });
  const jobs = [json(...task, "from Claude Code").jobId];
  for (const session of ["one", "two"]) {
    env.CODEX_SESSION_ID = session;
    assert.deepEqual(json("sessions"), []);
    assert.match(cli(...task, "--resume-last", "go").stderr, /No resumable session/);
    const { jobId } = json(...task, "from Codex");
    const { host, hostSessionId } = readJob(jobId);
    assert.deepEqual([host, hostSessionId], ["codex", session]);
    assert.deepEqual(json("sessions").map(row => row.jobId), [jobId]);
    jobs.push(jobId);
  }
  assert.deepEqual(json("sessions", "--all").map(row => row.jobId).sort(), jobs.sort());
});

test("an empty session ID counts as none", () => {
  const { env, json, cwd } = fixture();
  Object.assign(env, { OZ_HOST_SESSION_ID: "", CODEX_SESSION_ID: "", ANTIGRAVITY_CONVERSATION_ID: "" });
  assert.equal(readJob(json(...task, "go").jobId).hostSessionId, null);
  assert.equal(json("sessions").length, 1);
  assert.deepEqual(json("sessions", "--cwd", path.dirname(cwd)), []);
});

test("between agy and Codex started inside each other, cancel and --resume-last spare the outer session", async () => {
  const { env, cli, json } = fixture("interruptible-slow-task");
  env.CODEX_SESSION_ID = "outer";
  const { jobId } = json(...task, "--background", "wait");
  await waitFor(() => readJob(jobId).remoteTurnId);
  Object.assign(env, { OZ_HOST: "codex", OZ_HOST_SESSION_ID: "outer", ANTIGRAVITY_CONVERSATION_ID: "inner" });
  assert.match(cli("cancel").stderr, /No active job/);
  assert.match(cli(...task, "--resume-last", "go").stderr, /No resumable session/);
  assert.deepEqual(json("sessions"), []);
  assert.equal(readJob(jobId).status, "running");
  assert.equal(json("cancel", jobId).status, "cancelled");
});

test("background hand-off persists the request and status waits for completion", () => {
  const { json } = fixture("slow-task");
  const job = json(...task, "--background", "keep this prompt");
  assert.equal(job.status, "queued");
  assert.equal(readJob(job.jobId).request.prompt, "keep this prompt");

  const final = json("status", job.jobId, "--wait", "--timeout-ms", "5000");
  assert.equal(final.status, "completed");
  assert.match(final.finalMessage, /Handled/);
});

test("status --wait times out while the job keeps running", async () => {
  const { json } = fixture("interruptible-slow-task");
  const job = json(...task, "--background", "wait");
  await waitFor(() => readJob(job.jobId).remoteTurnId);
  const result = json("status", job.jobId, "--wait", "--timeout-ms", "30");
  assert.equal(result.jobId, job.jobId);
  assert.equal(result.status, "running");
  assert.equal(result.waitTimedOut, true);
  assert.equal(json("cancel", job.jobId).status, "cancelled");
});

test("background review is tracked through completion", () => {
  const { cwd, json } = fixture();
  initGitRepo(cwd);
  const job = json(...review, "--scope", "working-tree", "--background");
  assert.match(json("status", job.jobId, "--wait", "--timeout-ms", "5000").finalMessage, /uncommitted/);
});

test("a worker spawn failure leaves a failed job with the original error", () => {
  const { cli, cwd } = fixture();
  const failure = cli(...task, "--cwd", path.join(cwd, "missing"), "--background", "test", "--json");
  assert.equal(failure.status, 1);
  const [job] = listJobs();
  assert.equal(job.status, "failed");
  assert.match(job.errorMessage, /ENOENT/);
});

for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"]) {
  test(`${signal} to a foreground run interrupts the remote turn and records cancelled`, { skip: process.platform === "win32" }, async () => {
    const { cwd, env, state } = fixture("interruptible-slow-task");
    const child = spawn(process.execPath, [SCRIPT, ...task, "wait"], { cwd, env });
    const exited = new Promise(resolve => child.on("exit", resolve));
    const job = await waitFor(() => listJobs().find(job => job.remoteTurnId));
    child.kill(signal);
    await exited;
    assert.equal(readJob(job.id).status, "cancelled");
    assert.equal(state().lastInterrupt.turnId, job.remoteTurnId);
  });
}

test("cancel of a foreground non-leader interrupts its own turn and stays cancelled", async () => {
  const { cwd, env, json, state } = fixture("interruptible-slow-task");
  const child = spawn(process.execPath, [SCRIPT, ...task, "wait"], { cwd, env });
  const exited = new Promise(resolve => child.on("exit", resolve));
  const job = await waitFor(() => listJobs().find(job => job.remoteTurnId));
  assert.equal(job.pid, child.pid);
  const cancellation = spawn(process.execPath, [SCRIPT, "cancel", job.id], { cwd, env });
  assert.equal(await new Promise(resolve => cancellation.on("exit", resolve)), 0);
  await exited;
  const { lastInterrupt, lastTurnStart } = state();
  assert.equal(lastInterrupt.pid, lastTurnStart.pid);
  assert.equal(lastInterrupt.turnId, job.remoteTurnId);
  assert.equal(json("result", job.id).status, "cancelled");
  assert.equal(readJob(job.id).status, "cancelled");
});

test("SessionStart quotes identity, transcript and PATH without exporting plugin data", () => {
  const { cwd, env } = fixture();
  const file = path.join(cwd, "env");
  const result = run(process.execPath, [SESSION_HOOK, "SessionStart"], {
    cwd, env: { ...env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_ENV_FILE: file, CLAUDE_PLUGIN_DATA: "unused" },
    input: JSON.stringify({ session_id: "a'b", transcript_path: "path with spaces" })
  });
  assert.equal(result.status, 0, result.stderr);
  const source = fs.readFileSync(file, "utf8");
  assert.match(source, /export OZ_HOST=claude/);
  assert.ok(source.includes("OZ_HOST_SESSION_ID='a'\\''b'"));
  assert.match(source, /OZ_TRANSCRIPT_PATH='path with spaces'/);
  assert.ok(source.includes(`export PATH='${PLUGIN_ROOT}/bin':"$PATH"`));
  assert.doesNotMatch(source, /CLAUDE_PLUGIN_DATA/);
});

test("repeated SessionStart keeps one oz block and every other line", () => {
  const { cwd, env } = fixture();
  const file = path.join(cwd, "env");
  const start = session_id => assert.equal(run(process.execPath, [SESSION_HOOK, "SessionStart"], {
    cwd, env: { ...env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_ENV_FILE: file }, input: JSON.stringify({ session_id })
  }).status, 0);
  fs.writeFileSync(file, "export BEFORE=1");
  start("one");
  fs.appendFileSync(file, "export AFTER=2\n\n");
  for (const id of ["two", "three", "four"]) start(id);
  const source = fs.readFileSync(file, "utf8");
  assert.equal(source.match(/OZ_HOST_SESSION_ID/g).length, 1);
  assert.match(source, /OZ_HOST_SESSION_ID='four'/);
  assert.ok(source.startsWith("export BEFORE=1\nexport AFTER=2\n\n# >>> oz >>>\n"));
  if (process.platform !== "win32") {
    const outer = Object.fromEntries(sessionVariables.map(name => [name, "outer"]));
    const loaded = run("bash", ["-c", '. "$0"; env', file], { env: { ...process.env, ...outer } }).stdout.split("\n");
    for (const line of ["OZ_HOST=claude", "OZ_HOST_SESSION_ID=four"]) assert.ok(loaded.includes(line), line);
    assert.deepEqual(loaded.filter(line => sessionVariables.includes(line.split("=")[0])), []);
  }
});

test("SessionEnd keeps jobs on clear and resume and cancels them for every other reason", async () => {
  const { cwd, env, json } = fixture("interruptible-slow-task");
  env.OZ_HOST_SESSION_ID = "owned";
  const end = reason => assert.equal(run(process.execPath, [SESSION_HOOK, "SessionEnd"], {
    cwd, env, input: JSON.stringify({ session_id: "owned", reason })
  }).status, 0);
  for (const reason of ["prompt_input_exit", "other", undefined]) {
    const { jobId } = json(...task, "--background", "hold");
    await waitFor(() => readJob(jobId).remoteTurnId);
    for (const kept of ["clear", "resume"]) {
      end(kept);
      assert.equal(readJob(jobId).status, "running", kept);
    }
    end(reason);
    assert.equal(readJob(jobId).status, "cancelled", reason);
  }
});

test("SessionEnd cancels only its jobs and preserves records, resume and the broker", async () => {
  const { cwd, env, json, state } = fixture("interruptible-slow-task");
  env.OZ_HOST_SESSION_ID = "owned";
  const first = json(...task, "--background", "run");
  await waitFor(() => readJob(first.jobId).remoteTurnId);
  const other = json(...task, "--host-session", "other", "--background", "wait");
  await waitFor(() => readJob(other.jobId).remoteTurnId);
  const direct = state().lastTurnStart;
  assert.deepEqual(state().env, { OZ_DEPTH: "1" });
  const result = run(process.execPath, [SESSION_HOOK, "SessionEnd"], {
    cwd, env, input: JSON.stringify({ session_id: "owned" })
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJob(first.jobId).status, "cancelled");
  assert.equal(readJob(other.jobId).status, "running");
  assert.equal(json("cancel", other.jobId).status, "cancelled");
  assert.equal(state().lastInterrupt.pid, direct.pid);
  assert.equal(state().lastInterrupt.turnId, direct.turnId);
  const starts = state().appServerStarts;
  json("setup", "--target", "codex");
  assert.equal(state().appServerStarts, starts);
  const again = json(...task, "--resume", first.jobId, "--background", "again");
  await waitFor(() => readJob(again.jobId).remoteTurnId);
  assert.equal(readJob(first.jobId).remoteSessionId, readJob(again.jobId).remoteSessionId);
  assert.equal(json("cancel").status, "cancelled");
});

test("SessionEnd cancels a job on an unknown target along with the others", async () => {
  const { cwd, env, json } = fixture("interruptible-slow-task");
  env.OZ_HOST_SESSION_ID = "owned";
  const known = json(...task, "--background", "wait");
  await waitFor(() => readJob(known.jobId).remoteTurnId);
  const unknown = { ...readJob(known.jobId), id: "job-00000000", target: "future", pid: 2147483647 };
  save(unknown);
  const result = run(process.execPath, [SESSION_HOOK, "SessionEnd"], {
    cwd, env, input: JSON.stringify({ session_id: "owned" })
  });
  assert.equal(result.status, 0, result.stderr);
  for (const id of [known.jobId, unknown.id]) assert.equal(readJob(id).status, "cancelled", id);
});

test("SessionEnd stops unresponsive workers in parallel within the shared hook budget", async t => {
  const { cwd, env, json } = fixture();
  const preload = path.join(cwd, "hold.mjs");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    if (process.argv[2] === "worker") {
      process.on("SIGTERM", () => {});
      fs.writeFileSync(String(process.pid), "ready");
      setInterval(() => {}, 1000);
      await new Promise(() => {});
    }
  `);
  env.NODE_OPTIONS = "--import=" + pathToFileURL(preload);
  env.OZ_HOST_SESSION_ID = "owned";
  const jobs = ["one", "two"].map(prompt => {
    const job = readJob(json(...task, "--background", prompt).jobId);
    t.after(() => { if (isAlive(job.pid)) process.kill(job.pid, "SIGKILL"); });
    return job;
  });
  await waitFor(() => jobs.every(job => fs.existsSync(path.join(cwd, String(job.pid)))));
  const result = run(process.execPath, [SESSION_HOOK, "SessionEnd"], {
    cwd, env, input: JSON.stringify({ session_id: "owned" }), timeout: 1500
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  for (const job of jobs) {
    assert.equal(isAlive(job.pid), false);
    assert.equal(readJob(job.id).status, "cancelled");
  }
});

test("a paused worker owns a complete queued request before loading the CLI", async () => {
  const { cwd, env, json } = fixture();
  const preload = path.join(cwd, "pause.mjs");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import { setTimeout as sleep } from "node:timers/promises";
    if (process.argv[2] === "worker") {
      fs.writeFileSync("pid", String(process.pid));
      for (let n = 0; n < 500 && !fs.existsSync("go"); n++) await sleep(20);
    }
  `);
  env.NODE_OPTIONS = "--import=" + pathToFileURL(preload);
  const { jobId } = json(...task, "--background", "--add-dir", "sub", "original");
  await waitFor(() => fs.existsSync(path.join(cwd, "pid")));
  const job = readJob(jobId);
  assert.equal(job.pid, Number(fs.readFileSync(path.join(cwd, "pid"))));
  assert.equal(job.request.prompt, "original");
  assert.deepEqual(job.request.addDirs, [path.join(cwd, "sub")]);
  assert.equal(json("status", job.id).status, "queued");
  fs.writeFileSync(path.join(cwd, "go"), "");
  assert.equal(json("status", job.id, "--wait", "--timeout-ms", "5000").status, "completed");
});

test("a worker which exits before loading the CLI is orphaned", async () => {
  const { cwd, env, json } = fixture();
  const preload = path.join(cwd, "exit.mjs");
  fs.writeFileSync(preload, 'if (process.argv[2] === "worker") process.exit(42);');
  env.NODE_OPTIONS = "--import=" + pathToFileURL(preload);
  const { jobId } = json(...task, "--background", "original");
  await waitFor(() => json("sessions")[0]?.failureKind === "orphaned");
  assert.equal(readJob(jobId).status, "failed");
});

const direct = scenario => fixture(scenario, { direct: true });
const depthKey = "shell_environment_policy.set.OZ_DEPTH";
const rootsKey = "sandbox_workspace_write.writable_roots";
const networkKey = "sandbox_workspace_write.network_access";

test("titles and summaries never split a surrogate pair", () => {
  const { json, state } = direct({ requests: [{
    method: "item/commandExecution/requestApproval", params: { command: "x".repeat(159) + "🚀🚀" }
  }] });
  // Cutting UTF-16 units would split an emoji at 53 (name) and at 120 (title).
  const job = json(...task, "xx" + "🚀".repeat(40) + "x" + "🚀".repeat(100));
  assert.equal(state().threads[0].name, "oz: xx" + "🚀".repeat(40) + "x" + "🚀".repeat(10) + "...");
  assert.equal(readJob(job.jobId).title, "xx" + "🚀".repeat(40) + "x" + "🚀".repeat(77));
  assert.equal(job.denials[0].action, "item/commandExecution/requestApproval " + "x".repeat(159) + "🚀");
});

test("touched files list only applied changes and both sides of a rename", () => {
  const change = (status, path, kind = { type: "add" }) => ({
    method: "item/completed", params: { item: { type: "fileChange", id: path, status, changes: [{ path, kind, diff: "" }] } }
  });
  const { json } = direct({ events: [
    change("completed", "done.txt"), change("failed", "failed.txt"), change("declined", "declined.txt"),
    change("completed", "old.txt", { type: "update", move_path: "new.txt" }),
    change("completed", "edited.txt", { type: "update", move_path: null })
  ] });
  assert.deepEqual(json(...task, "edit").touchedFiles, ["done.txt", "old.txt", "new.txt", "edited.txt"]);
});

const userConfig = { model: "config-model", model_reasoning_effort: "medium" };
const settingsLine = job => readJob(job.jobId).output.rendered.match(/Model: .*/)[0];

test("results show the effective model and effort next to what was requested", () => {
  const { json, state } = direct({ config: userConfig });
  const inherited = json(...task, "one");
  assert.equal(settingsLine(inherited), "Model: config-model (inherited) | Effort: medium (inherited)");
  assert.equal(inherited.model, null);
  assert.equal(inherited.effectiveModel, "config-model");
  assert.equal(inherited.effort, null);
  assert.equal(inherited.effectiveEffort, "medium");
  json(...task, "--resume", inherited.jobId, "two");
  assert.equal(state().lastThreadResume.model, null);
  assert.equal(state().lastTurnStart.model, null);
  assert.equal(state().lastTurnStart.effort, null);
  const explicit = json(...task, "--model", "picked", "--effort", "high", "three");
  assert.equal(settingsLine(explicit), "Model: picked | Effort: high");
  assert.equal(settingsLine(direct().json(...task, "four")), "Model: gpt-5.4 (inherited) | Effort: inherited");
});

test("a reroute of the main thread changes the effective model only", () => {
  const reroute = (threadId, toModel) => ({ method: "model/rerouted", params: {
    ...(threadId && { threadId }), fromModel: "picked", toModel, reason: "highRiskCyberActivity"
  } });
  const child = { method: "thread/started", params: { thread: { id: "thr_child", parentThreadId: "thr_1" } } };
  const { json } = direct({ events: [child, reroute(null, "fallback"), reroute("thr_child", "unrelated")] });
  const job = json(...task, "--model", "picked", "--effort", "high", "go");
  assert.equal(settingsLine(job), "Model: fallback (requested picked) | Effort: high");
  assert.equal(job.model, "picked");
  assert.equal(job.effectiveModel, "fallback");
});

test("native review reports review_model when configured and the thread model otherwise", () => {
  for (const [config, model] of [[userConfig, "picked"], [{ ...userConfig, review_model: "reviewer" }, "reviewer (requested picked)"]]) {
    const { json, cwd } = direct({ config });
    initGitRepo(cwd);
    const job = json(...review, "--scope", "working-tree", "--model", "picked", "--effort", "high");
    assert.equal(settingsLine(job), `Model: ${model} | Effort: high`);
  }
});

test("default auto requests workspace write, automatic review, network and native model defaults", () => {
  const { json, state } = direct();
  json(...task, "hello");
  const { clientInfo, lastThreadStart: thread, lastTurnStart: turn } = state();
  assert.equal(clientInfo.name, "oz");
  assert.equal(clientInfo.title, "oz");
  assert.equal(thread.serviceName, "oz");
  assert.equal(thread.sandbox, "workspace-write");
  assert.equal(thread.approvalPolicy, "on-request");
  assert.equal(thread.approvalsReviewer, "auto_review");
  assert.equal(thread.model, null);
  assert.equal(turn.model, null);
  assert.equal(turn.effort, null);
  assert.deepEqual(turn.sandboxPolicy, {
    type: "workspaceWrite", networkAccess: true, writableRoots: [],
    excludeTmpdirEnvVar: false, excludeSlashTmp: false
  });
});

test("auto merges configured writable roots for the requested cwd even with no extra directories", () => {
  const work = makeTempDir();
  const configured = makeTempDir();
  const { json, state } = direct({ config: { sandbox_workspace_write: { writable_roots: [configured] } } });
  const job = json(...task, "--cwd", work, "test");
  assert.equal(state().lastConfigRead.cwd, work);
  assert.deepEqual(state().lastTurnStart.sandboxPolicy.writableRoots, [configured]);
  json(...task, "--resume", job.jobId, "--network", "off", "--add-dir", configured, "--add-dir", "extra", "go");
  const { lastTurnStart: turn, lastThreadResume: thread } = state();
  assert.equal(thread.sandbox, "workspace-write");
  assert.deepEqual(turn.sandboxPolicy.writableRoots, [configured, path.join(work, "extra")]);
  assert.equal(turn.sandboxPolicy.networkAccess, false);
});

test("readonly resume keeps worktree cwd and permissions and passes depth per thread", () => {
  const { cwd, json, env, state } = direct();
  initGitRepo(cwd);
  const worktree = makeTempDir();
  assert.equal(run("git", ["commit", "--allow-empty", "-m", "initial"], { cwd }).status, 0);
  assert.equal(run("git", ["worktree", "add", "--detach", worktree], { cwd }).status, 0);
  const job = json(...task, "--cwd", worktree, "--mode", "readonly", "--add-dir", cwd,
    "--model", "model-future", "--effort", "super-high", "exact");
  assert.match(job.notes[0], /--add-dir/);
  assert.deepEqual(json("result", job.jobId).notes, job.notes);
  const first = state();
  env.OZ_DEPTH = "1";
  json(...task, "--resume", job.jobId, "follow up");
  const resumed = state();
  for (const [thread, turn, depth] of [
    [first.lastThreadStart, first.lastTurnStart, "1"], [resumed.lastThreadResume, resumed.lastTurnStart, "2"]
  ]) {
    assert.equal(thread.cwd, worktree);
    assert.equal(thread.model, "model-future");
    assert.equal(thread.sandbox, "read-only");
    assert.equal(thread.approvalPolicy, "on-request");
    assert.equal(thread.approvalsReviewer, "auto_review");
    assert.deepEqual(thread.config, { [depthKey]: depth });
    assert.deepEqual(turn.sandboxPolicy, { type: "readOnly", networkAccess: true });
    assert.equal(turn.model, "model-future");
    assert.equal(turn.effort, "super-high");
  }
  assert.equal(first.lastTurnStart.prompt, "exact");
  assert.equal(resumed.lastThreadResume.threadId, job.remoteSessionId);
  json(...task, "--resume", job.jobId, "--network", "off", "next");
  assert.deepEqual(state().lastTurnStart.sandboxPolicy, { type: "readOnly", networkAccess: false });
});

test("native start and resume keep null fields and apply overrides only in thread config", () => {
  const root = makeTempDir();
  const { json, cwd, state } = direct({ config: { sandbox_workspace_write: { writable_roots: [root] } } });
  const first = json(...task, "--mode", "native", "start");
  assert.deepEqual(first.notes, []);
  const start = state();
  assert.deepEqual(start.lastThreadStart.config, { [depthKey]: "1" });
  const next = json(...task, "--resume", first.jobId, "--network", "off", "--add-dir", "sub", "go");
  assert.match(next.notes[0], /only if.*workspace-write/);
  const resumed = state();
  assert.deepEqual(resumed.lastThreadResume.config, {
    [depthKey]: "1", [networkKey]: false, [rootsKey]: [root, path.join(cwd, "sub")]
  });
  for (const [thread, turn] of [
    [start.lastThreadStart, start.lastTurnStart], [resumed.lastThreadResume, resumed.lastTurnStart]
  ]) {
    for (const key of ["sandbox", "approvalPolicy", "approvalsReviewer", "model"]) assert.equal(thread[key], null);
    for (const key of ["sandboxPolicy", "model", "effort"]) assert.equal(turn[key], null);
  }
});

test("full mode notes the ineffective network toggle and a switch to native clears it", () => {
  const { json, state } = direct();
  const first = json(...task, "--mode", "full", "--network", "off", "ok");
  assert.match(first.notes[0], /--network/);
  const { lastThreadStart: thread, lastTurnStart: turn } = state();
  assert.equal(thread.sandbox, "danger-full-access");
  assert.equal(thread.approvalPolicy, "never");
  assert.equal(thread.approvalsReviewer, null);
  assert.deepEqual(turn.sandboxPolicy, { type: "dangerFullAccess" });
  json(...task, "--resume", first.jobId, "--mode", "native", "next");
  assert.deepEqual(state().lastThreadResume.config, { [depthKey]: "1" });
});

test("native review reports thread network and notes only an explicit --network", () => {
  const { json, cwd } = direct();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, ".oz.json"), JSON.stringify({ targets: { codex: { network: "on" } } }));
  const implicit = json(...review);
  assert.equal(implicit.network, "off");
  assert.deepEqual(implicit.notes, []);
  assert.match(readJob(implicit.jobId).output.rendered, /readonly \(network: off\)/);
  const explicit = json(...review, "--network", "on");
  assert.equal(explicit.network, "off");
  assert.match(explicit.notes[0], /--network has no effect/);
  const adversarial = json(...review, "--adversarial");
  assert.equal(adversarial.network, "on");
  assert.equal(json(...task, "--resume", adversarial.jobId, "next").network, "on");
  const inherited = direct({ sandbox: { type: "workspaceWrite", networkAccess: true } });
  initGitRepo(inherited.cwd);
  const native = inherited.json(...review, "--scope", "working-tree", "--mode", "native");
  assert.equal(native.network, "on");
  assert.deepEqual(native.notes, []);
});

test("native review is ephemeral and names its scope, verbatim focus and network limitation", () => {
  const { json, state, cwd } = direct();
  initGitRepo(cwd);
  const focus = "  check the boundary\nline two  ";
  for (const mode of ["readonly", "native"]) {
    const result = json(...review, "--base", "main", "--mode", mode, "--network", "on", "--effort", "future", focus);
    const { lastThreadStart: thread, lastReviewStart: request } = state();
    assert.equal(thread.ephemeral, true);
    assert.equal(thread.sandbox, mode === "native" ? null : "read-only");
    assert.equal(thread.config.model_reasoning_effort, "future");
    assert.equal(networkKey in thread.config, false);
    assert.equal("sandboxPolicy" in request, false);
    assert.deepEqual(request.target, { type: "custom", instructions: "Review changes against main.\n" + focus });
    assert.equal(result.resumeCommand, null);
    assert.match(result.notes[0], /--network/);
  }
});

test("setup renders readable config sources and preserves the original layers in JSON", () => {
  const config = {
    model: "future-model", model_reasoning_effort: "future-effort", approval_policy: "on-request",
    sandbox_mode: "workspace-write", approvals_reviewer: "auto_review"
  };
  const user = { type: "user", file: "/home/test/.codex/config.toml", profile: null };
  const origins = {
    model: { name: user, version: "v1" },
    model_reasoning_effort: { name: { ...user, profile: "work" }, version: "v2" },
    approval_policy: { name: { type: "project", dotCodexFolder: "/workspace/.codex" }, version: "v3" },
    approvals_reviewer: { name: { type: "sessionFlags" }, version: "v4" }
  };
  const { cli, json, state, cwd } = fixture({ config, origins });
  const [report] = json("setup", "--target", "codex");
  assert.deepEqual(state().lastConfigRead, { cwd, includeLayers: true });
  for (const [key, value] of Object.entries(config)) {
    assert.equal(report.auth.config[key].value, value);
    assert.deepEqual(report.auth.config[key].source, origins[key]?.name);
  }
  const output = cli("setup", "--target", "codex").stdout;
  assert.ok(output.includes("from user config " + user.file));
  assert.match(output, /model_reasoning_effort = "future-effort" from profile work$/m);
  assert.ok(output.includes("from project config /workspace/.codex"));
  assert.match(output, /approvals_reviewer = "auto_review" from session flags$/m);
  assert.match(output, /sandbox_mode = "workspace-write"$/m);
  assert.doesNotMatch(output, /from \{/);
});

for (const [transport, connect] of [["direct", direct], ["broker", fixture]]) {
  test(transport + " server requests receive method-specific replies and leave attributed denials", () => {
    const requests = [
      { method: "item/commandExecution/requestApproval", params: { itemId: "cmd", command: "build project" } },
      { method: "item/fileChange/requestApproval", params: { itemId: "patch", grantRoot: "/workspace" } },
      { method: "item/permissions/requestApproval", params: { itemId: "perm", permissions: { network: { enabled: true } } } },
      { method: "mcpServer/elicitation/request", params: { turnId: null, mode: "form", serverName: "tools", message: "Pick a color" } },
      { method: "applyPatchApproval", params: { conversationId: "thr_1", fileChanges: { "sample.txt": {} } } },
      { method: "execCommandApproval", params: { conversationId: "thr_1", command: ["get", "info"] } },
      { method: "item/tool/call", params: { tool: "read_document" } },
      { method: "account/chatgptAuthTokens/refresh", params: { reason: "unauthorized" } },
      { method: "attestation/generate", params: {} },
      { method: "future/method", params: { reason: "new" } }
    ];
    const { json, state } = connect({ requests });
    const result = json(...task, "try");
    const { replies: received, serverRequests } = state();
    assert.equal(received.length, requests.length);
    const replies = serverRequests.map(request => received.find(reply => reply.id === request.id));
    const job = readJob(result.jobId);
    // Refresh, attestation and unknown requests have no ownership fields.
    // The broker answers these locally, without attaching them to this job.
    const owned = transport === "broker" ? requests.slice(0, 7) : requests;
    assert.equal(result.denials.length, owned.length);
    assert.equal(result.status, "completed");
    for (const [i, request] of serverRequests.slice(0, owned.length).entries()) {
      const denial = job.denials[i];
      assert.equal(denial.status, "unhandled_request");
      assert.equal(denial.source, request.method);
      assert.deepEqual(denial.raw, request.params);
      assert.ok(denial.action.includes(request.method));
      assert.match(denial.rationale, /Automatic approval.*interactive confirmation.*declined/);
      assert.ok(job.output.rendered.includes(denial.rationale));
      assert.equal(replies[i].id, request.id);
    }
    assert.match(job.denials[0].action, /build project/);
    assert.match(job.denials[4].action, /sample.txt/);
    assert.match(job.denials[5].action, /get info/);
    assert.deepEqual(replies[0].result, { decision: "decline" });
    assert.deepEqual(replies[1].result, { decision: "decline" });
    assert.deepEqual(replies[2].result, { permissions: {}, scope: "turn" });
    assert.deepEqual(replies[3].result, { action: "decline", content: null, _meta: null });
    for (const reply of replies.slice(4, 6)) {
      assert.deepEqual(reply.result, { decision: { denied: { rejection: job.denials[0].rationale } } });
    }
    for (const reply of replies.slice(6)) {
      assert.equal(reply.error.code, -32601);
      assert.equal(reply.result, undefined);
    }
  });

  test(transport + " sync questions are answered per id for both blocking values and preserved with options", () => {
    const questions = [
      { id: "color", header: "Color", question: "Which color?", options: [{ label: "Red", description: "Warm" }] },
      { id: "other", header: "Notes", question: "Any notes?", options: null }
    ];
    const requests = [true, false].map(isBlocking => ({
      method: "item/tool/requestUserInput", params: { itemId: "input", isBlocking, questions }
    }));
    const { json, state } = connect({ requests });
    const result = json(...task, "ask");
    assert.equal(state().capabilities.experimentalApi, false);
    assert.deepEqual(result.denials, []);
    assert.equal(result.pendingQuestions.length, 4);
    const answer = { answers: ["The delegating agent cannot answer synchronously. The question has been passed on and will be answered after this turn."] };
    for (const [i, reply] of state().replies.entries()) {
      assert.deepEqual(reply.result, { answers: { color: answer, other: answer } });
      for (const [j, question] of questions.entries()) {
        const { timestamp, ...saved } = result.pendingQuestions[i * 2 + j];
        assert.ok(timestamp);
        assert.deepEqual(saved, { ...question, delivery: "sync", isBlocking: i === 0 });
      }
    }
    const output = readJob(result.jobId).output.rendered;
    assert.match(output, /Which color\?/);
    assert.match(output, /Red — Warm/);
    assert.match(output, /Any notes\?/);
  });

  test(transport + " waits for turn/completed after a final_answer question", async () => {
    const item = {
      type: "agentMessage", id: "notice", delivery: "async", phase: "final_answer", text: "Proceeding with defaults",
      questions: [{ title: "Destination?", options: ["Here", "There"] }, { title: "Other details?", options: null }]
    };
    const events = [
      { method: "item/started", params: { item } },
      { method: "item/completed", params: { item } },
      { method: "item/completed", waitForFile: "continue", params: {
        item: { type: "fileChange", id: "edit", status: "completed", changes: [{ path: "later.txt", kind: { type: "add" } }] }
      } }
    ];
    const { json, cli, cwd, state } = connect({ events });
    const { jobId } = json(...task, "--background", "ask");
    let pending;
    try {
      await waitFor(() => readJob(jobId).pendingQuestions.length === 2);
      // Keep the turn open beyond the former 250 ms inference timer.
      pending = json("status", jobId, "--wait", "--timeout-ms", "400");
    } finally {
      fs.writeFileSync(path.join(cwd, "continue"), "");
    }
    const finished = json("status", jobId, "--wait", "--timeout-ms", "5000");
    assert.equal(Boolean(loadBrokerSession(cwd)), transport === "broker");
    assert.equal(pending.status, "running");
    assert.equal(pending.waitTimedOut, true);
    assert.equal(finished.status, "completed");
    const result = json("result", jobId);
    assert.deepEqual(result.touchedFiles, ["later.txt"]);
    assert.equal(result.finalMessage, "Handled the requested task.\nTask prompt accepted.");
    assert.equal(state().lastInterrupt, null);
    assert.equal(result.pendingQuestions.length, 2);
    assert.equal(result.pendingQuestions[0].delivery, "async");
    assert.equal(result.pendingQuestions[0].question, "Destination?");
    assert.deepEqual(result.pendingQuestions[0].options, [
      { label: "Here", description: null }, { label: "There", description: null }
    ]);
    assert.equal(result.pendingQuestions[1].options, null);
    assert.match(cli("result", jobId).stdout, /Destination\?[\s\S]*There[\s\S]*Other details\?/);
  });

  test(transport + " auto-review preserves denied, timedOut and aborted events and logs warnings only", () => {
    const method = "item/autoApprovalReview/completed";
    const denial = {
      reviewId: "review-A", action: { type: "command", command: "sample --test", cwd: "/cwd" },
      decisionSource: "agent", review: { status: "denied", riskLevel: "high", userAuthorization: "low", rationale: "Specific denial." }
    };
    const events = [
      { method: "item/autoApprovalReview/started", params: { reviewId: "review-A" } },
      { method: "autoApprovalReview/strictReviewRequired", params: {} },
      { method: "guardianWarning", params: { message: "Review warning" } },
      { method, params: denial },
      { method, params: { review: { status: "timedOut" }, action: { type: "networkAccess", target: "example.org" } } },
      { method, params: { review: { status: "aborted" } } },
      { method, params: { review: { status: "approved" } } },
      { method, params: { newField: "unexpected shape" } }
    ];
    const { json } = connect({ events });
    const result = json(...task, "try");
    assert.equal(result.status, "completed");
    assert.deepEqual(result.denials.map(d => d.status), ["denied", "timedOut", "aborted"]);
    const job = readJob(result.jobId);
    const [first, second, third] = job.denials;
    assert.equal(first.reviewId, denial.reviewId);
    assert.equal(first.action, "sample --test");
    assert.equal(first.source, "agent");
    assert.equal(first.riskLevel, "high");
    assert.equal(first.userAuthorization, "low");
    assert.equal(first.rationale, "Specific denial.");
    assert.deepEqual(first.raw, { ...denial, threadId: job.remoteSessionId, turnId: job.remoteTurnId });
    assert.equal(second.action, "example.org");
    for (const key of ["reviewId", "riskLevel", "userAuthorization", "action", "rationale", "source"]) assert.equal(third[key], null);
    assert.match(job.output.rendered, /sample --test.*high.*low.*Specific denial/);
    assert.doesNotMatch(job.output.rendered, /Review warning|strictReviewRequired|Review\/started/);
    const log = fs.readFileSync(job.logFile, "utf8");
    assert.match(log, /Review warning/);
    assert.match(log, /strictReviewRequired/);
    assert.match(log, /autoApprovalReview\/started/);
  });
}

for (const [kind, variants] of Object.entries({
  usage_limit: ["usageLimitExceeded", "sessionBudgetExceeded", "projectSpendLimitExceeded", "futureSpendLimitExceeded"],
  rate_limit: ["rateLimitExceeded"],
  server_error: ["serverOverloaded", "internalServerError"],
  unauthorized: ["unauthorized"],
  model_not_found: ["modelNotFound"],
  context_window: ["contextWindowExceeded"],
  too_many_denials: ["tooManyDenials"],
  policy_blocked: ["cyberPolicy", "bioPolicy", "misalignmentPolicyViolation", "inferenceHookDenied"],
  connection: ["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts"],
  other: ["newVariant", "unknownObject"]
})) {
  test("final turn codexErrorInfo maps to " + kind + " with the original detail", () => {
    for (const variant of variants) {
      const codexErrorInfo = kind === "connection" || variant === "unknownObject"
        ? { [variant]: { httpStatusCode: 502 } } : variant;
      const error = { codexErrorInfo, message: "Provider failure", additionalDetails: "Provider details" };
      const { cli } = direct({
        events: [{ method: "error", params: { willRetry: false, error: { message: "Intermediate", codexErrorInfo: "other" } } }],
        error
      });
      const failed = cli(...task, "check", "--json");
      assert.equal(failed.status, 1, failed.stderr);
      const result = JSON.parse(failed.stdout);
      assert.equal(result.failureKind, kind, variant);
      assert.equal(result.status, "failed");
      assert.match(result.errorMessage, /Provider failure/);
      assert.match(result.errorMessage, /Provider details/);
      assert.ok(result.errorMessage.includes(JSON.stringify(codexErrorInfo)));
      assert.equal(readJob(result.jobId).errorMessage, result.errorMessage);
    }
  });
}

test("willRetry followed by a successful final turn leaves no failure", () => {
  const error = { codexErrorInfo: "rateLimitExceeded", message: "Temporary rate limit" };
  const { json } = direct({ events: [{ method: "error", params: { willRetry: true, error } }] });
  const result = json(...task, "recover");
  assert.equal(result.status, "completed");
  assert.equal(result.failureKind, null);
  assert.equal(result.errorMessage, null);
  const job = readJob(result.jobId);
  assert.doesNotMatch(job.output.rendered, /Temporary rate limit/);
  assert.match(fs.readFileSync(job.logFile, "utf8"), /retrying.*Temporary rate limit/);
});

for (const exit of ["process", "stdout"]) {
  test("runtime_exited preserves the partial answer and stderr tail on mid-turn loss of " + exit, () => {
    const events = [{
      method: "item/completed",
      params: { item: { type: "agentMessage", id: "partial", text: "Partial progress", phase: "commentary" } }
    }];
    const { cli } = direct({ events, exit });
    const failed = cli(...task, "try", "--json");
    assert.equal(failed.status, 1, failed.error?.message ?? failed.stderr);
    const result = JSON.parse(failed.stdout);
    assert.equal(result.status, "failed");
    assert.equal(result.failureKind, "runtime_exited");
    assert.equal(result.finalMessage, "Partial progress");
    assert.match(result.errorMessage, /fixture stderr tail/);
    assert.doesNotMatch(result.errorMessage, /early stderr/);
    assert.equal(readJob(result.jobId).failureKind, "runtime_exited");
  });
}

test("verbose output keeps large command payloads and raw request bodies on disk", () => {
  const data = "protocol-only ".repeat(80000);
  const item = { type: "commandExecution", command: "print", status: "completed", exitCode: 0, aggregatedOutput: data };
  const events = [{ method: "item/completed", params: { item } }];
  const requests = [{ method: "item/tool/call", params: { tool: "echo", arguments: { data } } }];
  const { json, cli } = direct({ events, requests });
  const job = json(...task, "test");
  const verbose = json("result", job.jobId, "--verbose");
  assert.match(verbose.log, /Command completed: print/);
  assert.doesNotMatch(JSON.stringify(verbose), /protocol-only/);
  assert.doesNotMatch(cli("result", job.jobId, "--verbose").stdout, /protocol-only/);
  const messages = fs.readFileSync(verbose.eventsFile, "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(messages.some(m => m.params?.item?.aggregatedOutput === data));
  assert.ok(messages.some(m => m.params?.arguments?.data === data));
  assert.equal(readJob(job.jobId).denials[0].raw.arguments.data, data);
});

async function brokerClient({ cwd, env }) {
  const client = await CodexAppServerClient.connect(cwd, { env });
  brokerClients.push(client);
  assert.equal(client.transport, "broker");
  return client;
}

function startTurn(client, threadId) {
  return client.request("turn/start", { threadId, input: [{ type: "text", text: "check", text_elements: [] }] });
}

test("broker declines requests with an unowned thread, conversation or mismatched turn", () => {
  const requests = [
    { method: "item/permissions/requestApproval", params: { threadId: "unowned" } },
    { method: "execCommandApproval", params: { conversationId: "unowned", command: ["test"] } },
    { method: "item/fileChange/requestApproval", params: { turnId: "old-turn" } },
    { method: "item/commandExecution/requestApproval", params: { threadId: "unowned", turnId: null } }
  ];
  const { state, json } = fixture({ requests });
  assert.deepEqual(json(...task, "start").denials, []);
  const replies = state().replies;
  assert.equal(replies.length, 4);
  assert.deepEqual(replies[0].result, { permissions: {}, scope: "turn" });
  assert.match(replies[1].result.decision.denied.rejection, /declined/);
  assert.deepEqual(replies[2].result, { decision: "decline" });
  assert.deepEqual(replies[3].result, { decision: "decline" });
});

test("broker reserves the socket between thread start or resume and turn start", async () => {
  const f = fixture("interruptible-slow-task");
  const first = await brokerClient(f);
  const second = await brokerClient(f);
  const busy = { rpcCode: BROKER_BUSY_RPC_CODE };
  const { thread } = await first.request("thread/start", {});
  const threadId = thread.id;
  await assert.rejects(second.request("thread/resume", { threadId }), busy);
  await assert.rejects(second.request("thread/start", {}), busy);
  const { turn } = await startTurn(first, threadId);
  await second.request("turn/interrupt", { threadId, turnId: turn.id });
  await assert.rejects(second.request("config/read", {}), busy);
  await first.close();

  await second.request("thread/resume", { threadId });
  const third = await brokerClient(f);
  await assert.rejects(third.request("thread/start", {}), busy);
  await assert.rejects(startTurn(third, threadId), busy);
  const next = await startTurn(second, threadId);
  await third.request("turn/interrupt", { threadId, turnId: next.turn.id });
  assert.equal(f.state().threads.length, 1);
  assert.deepEqual(f.state().interrupts.map(i => i.turnId), [turn.id, next.turn.id]);
});

test("setup falls back to direct while the broker is busy", async () => {
  const { json, state } = fixture("interruptible-slow-task");
  const { jobId } = json(...task, "--background", "hold");
  await waitFor(() => readJob(jobId).remoteTurnId);
  try {
    const [report] = json("setup", "--target", "codex");
    assert.equal(report.auth.authenticated, true);
    assert.equal(state().appServerStarts, 2);
    assert.equal(readJob(jobId).status, "running");
  } finally {
    json("cancel", jobId);
  }
});

test("broker routes by owner across sockets and accepts replies only from the matching socket", async () => {
  const requests = [
    { method: "mcpServer/elicitation/request", params: { threadId: "thr_1", turnId: null } },
    { method: "applyPatchApproval", params: { conversationId: "thr_1" } },
    { method: "item/fileChange/requestApproval", params: {} }
  ];
  const events = [
    { method: "guardianWarning", params: { threadId: "thr_1", turnId: null, message: "thread one" } },
    { method: "guardianWarning", params: { message: "thread two" } }
  ];
  const f = fixture({ events, requests });
  const a = await brokerClient(f);
  const b = await brokerClient(f);
  const warnings = [], forwarded = [];
  for (const [client, name] of [[a, "owner"], [b, "observer"]]) {
    client.setNotificationHandler(message => {
      if (message.method === "guardianWarning") warnings.push([name, message.params.message]);
    });
    client.serverRequestHandler = message => forwarded.push({ client, message });
  }
  await a.request("thread/start", {});
  const { thread } = await a.request("thread/start", {});
  await startTurn(a, thread.id);
  await waitFor(() => forwarded.length === 3);
  assert.deepEqual(warnings, [["owner", "thread one"], ["owner", "thread two"]]);
  assert.ok(forwarded.every(entry => entry.client === a));
  assert.equal(new Set(forwarded.map(entry => entry.message.id)).size, 3);
  const firstId = forwarded[0].message.id;
  b.sendMessage({ id: firstId, result: { wrongOwner: true } });
  // A second call on b is a barrier for the preceding reply.
  await assert.rejects(b.request("config/read", {}), /busy/);
  assert.deepEqual(f.state().replies, []);
  for (const { client, message } of forwarded.reverse()) {
    assert.ok(!f.state().serverRequests.some(request => request.id === message.id));
    client.sendMessage({ id: message.id, result: { from: message.method } });
  }
  await waitFor(() => f.state().replies.length === 3);
  const { serverRequests, replies } = f.state();
  for (const request of serverRequests) {
    assert.deepEqual(replies.find(r => r.id === request.id).result, { from: request.method });
  }
});

test("broker owns a detached review thread through its returned reviewThreadId", async () => {
  const client = await brokerClient(fixture());
  const { thread } = await client.request("thread/start", {});
  const messages = [];
  client.setNotificationHandler(message => messages.push(message));
  const result = await client.request("review/start", {
    threadId: thread.id, target: { type: "uncommittedChanges" }, delivery: "detached"
  });
  assert.notEqual(result.reviewThreadId, thread.id);
  await waitFor(() => messages.some(message => message.method === "turn/completed"));
  assert.ok(messages.some(message => message.params.thread?.id === result.reviewThreadId));
  assert.ok(messages.some(message => message.params.threadId === result.reviewThreadId &&
    message.params.item?.type === "exitedReviewMode"));
});

test("broker disconnect interrupts parent and subagent turns, declines pending requests and drops late events", async () => {
  const events = [
    { method: "thread/started", params: { thread: { id: "linked", parentThreadId: "thr_1" } } },
    { method: "thread/started", params: { thread: {
      id: "spawned", source: { subAgent: { thread_spawn: { parent_thread_id: "thr_1" } } }
    } } },
    { method: "item/started", params: { item: { type: "collabAgentToolCall", receiverThreadIds: ["receiver"] } } },
    ...["linked", "spawned", "receiver"].map(threadId => ({
      method: "turn/started", params: { threadId, turn: { id: threadId + "-turn", status: "inProgress" } }
    }))
  ];
  const requests = [
    { method: "item/permissions/requestApproval", params: {} },
    ...["linked", "spawned", "receiver"].map(threadId => ({
      method: "item/fileChange/requestApproval", params: { threadId, turnId: threadId + "-turn" }
    }))
  ];
  const f = fixture({ events, requests, lateEvents: true });
  const first = await brokerClient(f);
  const forwarded = [];
  first.serverRequestHandler = message => forwarded.push(message);
  const { thread } = await first.request("thread/start", {});
  const { turn } = await startTurn(first, thread.id);
  await waitFor(() => forwarded.length === 4);
  first.socket.destroy();
  await waitFor(() => f.state().interrupts?.length === 4 && f.state().replies.length === 4);
  const { interrupts, replies } = f.state();
  assert.deepEqual(interrupts.map(i => i.turnId).sort(), ["linked-turn", "receiver-turn", "spawned-turn", turn.id]);
  assert.deepEqual(replies[0].result, { permissions: {}, scope: "turn" });
  for (const reply of replies.slice(1)) assert.deepEqual(reply.result, { decision: "decline" });
  const second = await brokerClient(f);
  const messages = [];
  second.setNotificationHandler(message => messages.push(message));
  await second.request("thread/resume", { threadId: thread.id });
  const next = await startTurn(second, thread.id);
  await waitFor(() => messages.some(message => message.method === "turn/completed" && message.params.turn.id === next.turn.id));
  assert.doesNotMatch(JSON.stringify(messages), /stale message/);
  assert.ok(!messages.some(message => message.params.turn?.id === turn.id));
  assert.equal(f.state().appServerStarts, 1);
});

test("broker unsubscribes a thread once after completion, cancellation and a killed client", async () => {
  const { cwd, env, json, state } = fixture("interruptible-slow-task");
  const unsubscribed = count => waitFor(() => state().unsubscribes?.length === count);
  const cancelled = json(...task, "--background", "one");
  await waitFor(() => readJob(cancelled.jobId).remoteTurnId);
  json("cancel", cancelled.jobId);
  await unsubscribed(1);
  const child = spawn(process.execPath, [SCRIPT, ...task, "two"], { cwd, env });
  const killed = await waitFor(() => listJobs().find(job => job.status === "running" && job.remoteTurnId));
  // Another client that comes and goes leaves the running turn alone.
  json("setup", "--target", "codex");
  assert.equal(state().unsubscribes.length, 1);
  assert.equal(readJob(killed.id).status, "running");
  child.kill("SIGKILL");
  await unsubscribed(2);
  assert.equal(state().lastInterrupt.turnId, killed.remoteTurnId);
  installFakeCodex(env.PATH.split(path.delimiter)[0]);
  const starts = state().appServerStarts;
  const resumed = json(...task, "--resume", cancelled.jobId, "--background", "three");
  await waitFor(() => readJob(resumed.jobId).remoteTurnId);
  json("cancel", resumed.jobId);
  await unsubscribed(3);
  assert.equal(state().appServerStarts, starts);
  const id = readJob(cancelled.jobId).remoteSessionId;
  assert.deepEqual(state().unsubscribes, [id, killed.remoteSessionId, id]);
});

test("broker unsubscribes the main thread after a completed task, even if a subagent messaged it", async () => {
  const item = { type: "collabAgentToolCall", tool: "sendMessage", receiverThreadIds: ["thr_1"] };
  const { json, state } = fixture({ events: [{ method: "item/started", params: { item } }] });
  const job = json(...task, "one");
  await waitFor(() => state().unsubscribes);
  assert.equal(json(...task, "--resume", job.jobId, "two").status, "completed");
  await waitFor(() => state().unsubscribes.length === 2);
  assert.deepEqual(state().unsubscribes, ["thr_1", "thr_1"]);
  assert.equal(state().appServerStarts, 1);
});

test("a resume between the end of an abandoned turn and the interrupt reply waits for the unsubscribe", async () => {
  const requests = [{ method: "item/fileChange/requestApproval", params: {} }];
  const f = fixture({ requests, interruptDelay: 400 });
  const first = await brokerClient(f);
  first.serverRequestHandler = () => {};
  const { thread } = await first.request("thread/start", {});
  await startTurn(first, thread.id);
  const second = await brokerClient(f);
  await waitFor(() => f.state().serverRequests);
  first.socket.destroy();
  // Declining the pending request completes the turn at once.
  await waitFor(() => f.state().replies.length && f.state().interrupts);
  await sleep(50);
  await second.request("thread/resume", { threadId: thread.id });
  assert.deepEqual(f.order(), ["interrupted " + thread.id, "unsubscribed " + thread.id, "resume " + thread.id]);
});

test("a client that leaves an unanswered request does not keep the broker alive", async () => {
  const f = fixture();
  f.env.OZ_BROKER_IDLE_MS = "250";
  const client = await brokerClient(f);
  const { pid } = loadBrokerSession(f.cwd);
  client.request("thread/start", { model: "\ud800" }).catch(() => {});
  await waitFor(() => f.order().includes("ignored thread/start"));
  client.socket.destroy();
  await waitFor(() => !isAlive(pid));
});

test("a resume waits for the unsubscribe of the same thread", async () => {
  const f = fixture({ unsubscribeDelay: 300 });
  const first = await brokerClient(f);
  const { thread } = await first.request("thread/start", {});
  await first.close();
  const second = await brokerClient(f);
  await waitFor(() => f.state().unsubscribes);
  await second.request("thread/resume", { threadId: thread.id });
  assert.deepEqual(f.order(), ["unsubscribed " + thread.id, "resume " + thread.id]);
  assert.equal(f.state().appServerStarts, 1);
});

test("a client that dies before its start reply still releases the thread or turn", async () => {
  const requests = [{ method: "item/fileChange/requestApproval", params: {} }];
  const f = fixture({ startDelay: 200, requests });
  const first = await brokerClient(f);
  const { thread } = await first.request("thread/start", {});
  startTurn(first, thread.id).catch(() => {});
  await waitFor(() => f.state().lastTurnStart);
  first.socket.destroy();
  await waitFor(() => f.state().unsubscribes);
  assert.equal(f.state().interrupts.length, 1);
  assert.deepEqual(f.state().replies.map(reply => reply.result), [{ decision: "decline" }]);
  const second = await brokerClient(f);
  second.request("thread/start", {}).catch(() => {});
  await waitFor(() => f.state().threads.length === 2);
  second.socket.destroy();
  await waitFor(() => f.state().unsubscribes.length === 2);
  assert.deepEqual(f.state().unsubscribes, ["thr_1", "thr_2"]);
});

test("after a Codex upgrade new work connects directly and the old broker finishes, then idles out", async () => {
  const { cwd, env, json, state } = fixture("interruptible-slow-task");
  env.OZ_BROKER_IDLE_MS = "300";
  const old = json(...task, "--background", "one");
  await waitFor(() => readJob(old.jobId).remoteTurnId);
  const broker = loadBrokerSession(cwd);
  assert.equal(broker.codexVersion, "codex-cli test");
  env.FAKE_CODEX_VERSION = "next";
  assert.equal(json("setup", "--target", "codex")[0].auth.authenticated, true);
  assert.equal(state().appServerStarts, 2);
  const next = json(...task, "--background", "two");
  await waitFor(() => readJob(next.jobId).remoteTurnId);
  assert.equal(state().appServerStarts, 3);
  assert.equal(readJob(old.jobId).status, "running");
  assert.equal(json("status", old.jobId, "--wait", "--timeout-ms", "8000").status, "completed");
  assert.equal(json("status", next.jobId, "--wait", "--timeout-ms", "8000").status, "completed");
  await waitFor(() => !isAlive(broker.pid));
  assert.equal(loadBrokerSession(cwd), null);
});

test("an idle broker from another Codex version is bypassed and still idles out under steady use", async () => {
  const { cwd, env, json, state } = fixture();
  env.OZ_BROKER_IDLE_MS = "1000";
  json(...task, "one");
  const { pid } = loadBrokerSession(cwd);
  env.FAKE_CODEX_VERSION = "next";
  assert.equal(json(...task, "two").status, "completed");
  assert.equal(state().appServerStarts, 2);
  await waitFor(() => {
    json("setup", "--target", "codex");
    return !isAlive(pid);
  });
  json(...task, "three");
  assert.equal(loadBrokerSession(cwd).codexVersion, "codex-cli next");
});

test("a broker that exits before listening leaves no session directory", async () => {
  const { cwd, env } = fixture();
  const preload = path.join(cwd, "exit.mjs");
  fs.writeFileSync(preload, "process.exit(12);");
  env.NODE_OPTIONS = "--import=" + pathToFileURL(preload);
  const before = fs.readdirSync(os.tmpdir());
  assert.equal(await ensureBrokerSession(cwd, { env }), null);
  assert.deepEqual(fs.readdirSync(os.tmpdir()), before);
});

test("simultaneous cold starts publish only one broker for a workspace", async () => {
  const { cwd, env, state } = fixture();
  const starts = await Promise.all([ensureBrokerSession(cwd, { env }), ensureBrokerSession(cwd, { env })]);
  const session = loadBrokerSession(cwd);
  assert.deepEqual(new Set(starts.filter(Boolean).map(start => start.endpoint)), new Set([session.endpoint]));
  assert.equal(state().appServerStarts, 1);
});

test("broker shutdown preserves a replacement state record", async () => {
  const f = fixture();
  await brokerClient(f);
  const session = loadBrokerSession(f.cwd);
  const dir = path.join(process.env.OZ_HOME, "brokers");
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  const replacement = { ...session, endpoint: session.endpoint + "-replacement" };
  fs.writeFileSync(file, JSON.stringify(replacement));
  await sendBrokerShutdown(session.endpoint);
  await waitFor(() => !isAlive(session.pid));
  assert.deepEqual(loadBrokerSession(f.cwd), replacement);
  fs.unlinkSync(file);
});

test("broker idle TTL waits for the last client then removes the endpoint, PID and record", async () => {
  const f = fixture();
  f.env.OZ_BROKER_IDLE_MS = "250";
  const client = await brokerClient(f);
  const session = loadBrokerSession(f.cwd);
  await sleep(400);
  assert.equal(loadBrokerSession(f.cwd).pid, session.pid);
  assert.equal(fs.existsSync(session.pidFile), true);
  await client.close();
  await waitFor(() => !isAlive(session.pid));
  assert.equal(loadBrokerSession(f.cwd), null);
  assert.equal(fs.existsSync(session.pidFile), false);
  assert.equal(fs.existsSync(session.sessionDir), false);
  if (process.platform !== "win32") assert.equal(fs.existsSync(session.endpoint.slice(5)), false);
});

test("broker upstream crash reports runtime_exited to clients and the next call starts fresh", async () => {
  const f = fixture({ exit: "process" });
  const observer = await brokerClient(f);
  const session = loadBrokerSession(f.cwd);
  const result = f.cli(...task, "first", "--json");
  assert.equal(result.status, 1, result.stderr);
  const job = JSON.parse(result.stdout);
  assert.equal(job.failureKind, "runtime_exited");
  assert.match(job.errorMessage, /fixture stderr tail/);
  assert.equal(readJob(job.jobId).status, "failed");
  await waitFor(() => observer.exitResolved && !isAlive(session.pid));
  assert.match(observer.exitError.message, /fixture stderr tail/);
  assert.equal(loadBrokerSession(f.cwd), null);
  assert.equal(fs.existsSync(session.pidFile), false);
  assert.equal(fs.existsSync(session.sessionDir), false);
  installFakeCodex(f.env.PATH.split(path.delimiter)[0]);
  assert.equal(f.json(...task, "next").status, "completed");
  assert.notEqual(loadBrokerSession(f.cwd).pid, session.pid);
  assert.equal(f.state().appServerStarts, 2);
});

test("concurrent second task falls back to direct and leaves the broker turn running", async () => {
  const { json, state, cwd } = fixture("interruptible-slow-task");
  const first = json(...task, "--background", "first");
  await waitFor(() => readJob(first.jobId).remoteTurnId);
  const original = state().lastTurnStart.pid;
  const session = loadBrokerSession(cwd);
  const second = json(...task, "--background", "second");
  await waitFor(() => readJob(second.jobId).remoteTurnId);
  const other = state().lastTurnStart.pid;
  assert.notEqual(original, other);
  assert.equal(state().appServerStarts, 2);
  assert.equal(loadBrokerSession(cwd).pid, session.pid);
  assert.equal(json("cancel", second.jobId).status, "cancelled");
  assert.equal(state().lastInterrupt.pid, other);
  assert.equal(readJob(first.jobId).status, "running");
  assert.equal(json("cancel", first.jobId).status, "cancelled");
  assert.equal(state().lastInterrupt.pid, original);
});
