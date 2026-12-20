// Modified for oz.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { sendBrokerShutdown } from "../plugins/oz/scripts/adapters/codex/broker-lifecycle.mjs";
import { listJobs, readJob } from "../plugins/oz/scripts/core/store.mjs";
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

test.beforeEach(() => {
  process.env.OZ_HOME = makeTempDir("oz-");
  process.env.XDG_CONFIG_HOME = process.env.APPDATA = makeTempDir();
});

test.afterEach(async () => {
  const dir = path.join(process.env.OZ_HOME, "brokers");
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir).filter(name => name.endsWith(".json"))) {
      const session = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      await sendBrokerShutdown(session.endpoint);
    }
  }
});

function fixture(behavior) {
  const cwd = makeTempDir();
  const bin = makeTempDir();
  installFakeCodex(bin, behavior);
  const env = buildEnv(bin);
  const cli = (...args) => run(process.execPath, [SCRIPT, ...args], { cwd, env });
  function json(...args) {
    const result = cli(...args, "--json");
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  }
  return {
    cwd, env, cli, json,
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

for (const [behavior, detail] of [
  ["review-ok", /ChatGPT login active/],
  ["api-key-account-only", /API key configured/],
  ["provider-no-auth", /Ollama/],
  ["env-key-provider", /OpenAI custom/]
]) {
  test(`setup reports provider and auth via app-server (${behavior})`, () => {
    const { json } = fixture(behavior);
    const [report] = json("setup");
    assert.equal(report.available, true);
    assert.equal(report.version, "codex-cli test");
    assert.equal(report.auth.authenticated, true);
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

test("setup surfaces config read failures", () => {
  const result = fixture("config-read-fails").cli("setup");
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
});

for (const behavior of ["with-subagent", "with-late-subagent-message", "with-subagent-no-main-turn-completed"]) {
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
  Object.assign(env, { OZ_HOST: "claude", OZ_HOST_SESSION_ID: "host", OZ_TRANSCRIPT_PATH: "file", OZ_DEPTH: "1" });
  json(...task, "first");
  assert.deepEqual(state().env, { OZ_DEPTH: "2" });
  json("setup", "--cwd", cwd);
  assert.equal(state().appServerStarts, 1);
});

test("background hand-off persists the request and status waits for completion", () => {
  const { json } = fixture("slow-task");
  const job = json(...task, "--background", "keep this prompt");
  assert.equal(job.status, "queued");
  assert.equal(readJob(job.jobId).request.prompt, "keep this prompt");
  assert.ok(["queued", "running"].includes(json("status", job.jobId, "--wait", "--timeout-ms", "1").status));
  const final = json("status", job.jobId, "--wait", "--timeout-ms", "5000");
  assert.equal(final.status, "completed");
  assert.match(final.finalMessage, /Handled/);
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
  json("setup");
  assert.equal(state().appServerStarts, starts);
  const again = json(...task, "--resume", first.jobId, "--background", "again");
  await waitFor(() => readJob(again.jobId).remoteTurnId);
  assert.equal(readJob(first.jobId).remoteSessionId, readJob(again.jobId).remoteSessionId);
  assert.equal(json("cancel").status, "cancelled");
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
