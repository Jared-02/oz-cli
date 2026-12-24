import fs from "node:fs";
import path from "node:path";
import nodeTest from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { installFakeAgy } from "./fake-agy-fixture.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { agy } from "../plugins/oz/scripts/adapters/agy/agy.mjs";
import { main } from "../plugins/oz/scripts/core/cli.mjs";
import { listJobs, readJob } from "../plugins/oz/scripts/core/store.mjs";

const SCRIPT = fileURLToPath(new URL("../plugins/oz/scripts/oz.mjs", import.meta.url));
const task = ["run", "--target", "agy"];
// The fake is a script, which Windows cannot start without a shell. A real agy
// further along PATH would run instead and spend quota.
const test = process.platform === "win32" ? nodeTest.skip : nodeTest;

nodeTest.beforeEach(() => {
  process.env.OZ_HOME = makeTempDir();
  process.env.XDG_CONFIG_HOME = process.env.APPDATA = makeTempDir();
});

function fixture(scenario) {
  const cwd = makeTempDir();
  const bin = makeTempDir();
  const { log } = installFakeAgy(bin, scenario);
  const env = buildEnv(bin);
  const cli = (...args) => run(process.execPath, [SCRIPT, ...args], { cwd, env, timeout: 10000 });
  function json(...args) {
    const result = cli(...args, "--json");
    assert.ok(result.stdout, result.stderr);
    return { ...JSON.parse(result.stdout), exitCode: result.status };
  }
  return {
    cwd, bin, env, cli, json, log,
    lastReply: () => log().findLast(entry => entry.result || entry.error),
    methods: () => log().filter(entry => entry.method).map(({ method, params }) => [method, params]),
    sessions: () => log().filter(entry => entry.argv?.[0] === "acp"),
    queries: () => log().filter(entry => entry.argv?.[0] === "-p")
  };
}

function config(value) {
  const file = path.join(process.env.XDG_CONFIG_HOME, "oz", "config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

const edit = file => ({
  name: "write_file", kind: "edit", title: "File " + path.basename(file), locations: [{ path: file }], rawInput: { Path: file }
});
const command = "touch cmd.txt && \\\n  echo a long command that is kept in full " + "x".repeat(200);
const autoReview = { antigravity: { autoReview: { decision: "escalated", mode: "accept-edits", trigger: { type: "default_fallback" } } } };
const permission = (toolCall, _meta) => ({
  request: "session/request_permission",
  params: {
    toolCall, _meta,
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
  }
});

// One write, so that oz reads all of the updates at once.
const updates = (...events) => ({ raw: events.map(update =>
  JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "$SESSION", update } })).join("\n") });

test("an auto run returns all of its text and the edited files and logs its progress", () => {
  const { cwd, json, methods, sessions } = fixture({ turn: [
    { thought: "Thinking it over." },
    { text: "The plan is ", messageId: "plan" }, { text: "simple.", messageId: "plan" },
    { tool: edit("/work/kept.txt") },
    { tool: edit("/work/failed.txt"), status: "failed" },
    { tool: edit("/home/user/.gemini/antigravity-cli/brain/$SESSION/implementation_plan.md") },
    { text: "\n\nAll ", messageId: "end" }, { text: "done.\n", messageId: "end" }
  ] });
  const job = json(...task, "do it");
  assert.equal(job.exitCode, 0);
  assert.equal(job.status, "completed");
  assert.equal(job.finalMessage, "The plan is simple.\n\nAll done.\n");
  assert.deepEqual(job.touchedFiles, ["/work/kept.txt"]);
  assert.equal(job.network, "native");
  assert.deepEqual(job.notes, []);
  assert.equal(job.resumeCommand, "agy --conversation " + job.remoteSessionId);
  assert.deepEqual(sessions().map(({ argv }) => argv), [["acp"]]);
  assert.deepEqual(methods().slice(1), [
    ["session/new", { cwd, mcpServers: [] }],
    ["session/set_mode", { sessionId: job.remoteSessionId, modeId: "auto" }],
    ["session/prompt", { sessionId: job.remoteSessionId, prompt: [{ type: "text", text: "do it" }] }]
  ]);
  const log = fs.readFileSync(job.logFile, "utf8");
  for (const text of ["Thinking it over.", "The plan is simple.", "Tool failed: File failed.txt"]) {
    assert.equal(log.split(text).length, 2, text);
  }
  assert.match(fs.readFileSync(job.logFile.replace(/\.log$/, ".events.ndjson"), "utf8"), /"stopReason":"end_turn"/);
});

test("results show the model and level agy reports next to the request", () => {
  const { json } = fixture();
  function shown(...args) {
    const job = json(...task, ...args, "go");
    const line = readJob(job.jobId).output.rendered.match(/Model: .*/)[0];
    return [job.model, job.effectiveModel, job.effort, job.effectiveEffort, line];
  }
  assert.deepEqual(shown(), [null, "gemini-4-neon-high", null, "high",
    "Model: gemini-4-neon-high (inherited) | Effort: high (inherited)"]);
  assert.deepEqual(shown("--model", "gemini-4-neon-low"), ["gemini-4-neon-low", "gemini-4-neon-low", null, "low",
    "Model: gemini-4-neon-low | Effort: low (inherited)"]);
  assert.deepEqual(shown("--model", "gemini-4-neon-low", "--effort", "medium"),
    ["gemini-4-neon-low", "gemini-4-neon-medium", "medium", "medium",
      "Model: gemini-4-neon-medium (requested gemini-4-neon-low) | Effort: medium"]);
});

test("resuming by job ID, UUID and --resume-last sets the mode and settings again", () => {
  const { cwd, json, methods } = fixture();
  const first = json(...task, "--model", "gemini-4-neon-low", "--effort", "medium", "first");
  const sessionId = first.remoteSessionId;
  for (const resume of [["--resume", first.jobId], ["--resume", sessionId], ["--resume-last"]]) {
    const before = methods().length;
    assert.equal(json(...task, ...resume, "next").remoteSessionId, sessionId);
    assert.deepEqual(methods().slice(before + 1), [
      ["session/resume", { cwd, mcpServers: [], sessionId }],
      ["session/set_mode", { sessionId, modeId: "auto" }],
      ["session/set_model", { sessionId, modelId: "gemini-4-neon-low" }],
      ["session/set_config_option", { sessionId, configId: "thought_level", value: "medium" }],
      ["session/prompt", { sessionId, prompt: [{ type: "text", text: "next" }] }]
    ]);
  }
});

test("agy's agent mode setting changes neither auto nor full, full skips permissions and added directories are passed on", () => {
  const { cwd, json, methods, sessions } = fixture({ settings: { agentMode: "plan" } });
  assert.equal(json(...task, "go").status, "completed");
  assert.equal(json(...task, "--mode", "full", "--add-dir", "one dir", "--add-dir", "two", "go").status, "completed");
  assert.deepEqual(methods().filter(([method]) => method === "session/set_mode").map(([, { modeId }]) => modeId), ["auto"]);
  assert.deepEqual(sessions().map(({ argv }) => argv), [
    ["acp"],
    ["acp", "--add-dir", path.join(cwd, "one dir"), "--add-dir", path.join(cwd, "two"), "--dangerously-skip-permissions"]
  ]);
});

for (const [name, method, error, failureKind, args] of [
  ["a refused mode", "session/set_mode", { code: -32602, message: "Unknown mode: auto" }, "other", []],
  ["an unknown model", "session/set_model", { code: -32602, message: "Unknown model ID: new-one" }, "model_not_found", ["--model", "new-one"]],
  ["a refused effort", "session/set_config_option",
    { code: -32602, message: 'Thinking level "odd" is not offered for model "Gemini Neon"' }, "other", ["--effort", "odd"]],
  ["a missing login", "session/new", { code: -32000, message: "Authentication required" }, "unauthorized", []]
]) {
  test(`${name} fails with agy's own error before any prompt`, () => {
    const { json, methods } = fixture({ errors: { [method]: error } });
    const job = json(...task, ...args, "go");
    assert.equal(job.exitCode, 1);
    assert.equal(job.status, "failed");
    assert.equal(job.failureKind, failureKind);
    assert.equal(job.errorMessage, error.message);
    assert.equal(job.network, "native");
    assert.deepEqual(job.notes, failureKind === "unauthorized" ? ["Run `agy login` to sign in."] : []);
    assert.equal(methods().at(-1)[0], method);
    assert.equal(job.remoteSessionId === null, method === "session/new");
  });
}

test("readonly and reviews are refused without starting agy or creating a job", () => {
  const { cwd, cli, log } = fixture();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "new.txt"), "content");
  function refused(pattern, ...args) {
    const result = cli(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
    assert.doesNotMatch(result.stderr, /--adversarial/);
  }
  refused(/readonly mode.*no read-only mode/, ...task, "--mode", "readonly", "go");
  config({ targets: { agy: { mode: "readonly" } } });
  refused(/readonly mode.*no read-only mode/, ...task, "go");
  for (const args of [[], ["--adversarial"], ["--adversarial", "--mode", "native"]]) {
    refused(/does not support reviews.*no read-only mode/, "review", "--target", "agy", ...args);
  }
  assert.deepEqual(log(), []);
  assert.deepEqual(listJobs(), []);
});

test("a declined command is recorded in full", () => {
  const { json, lastReply } = fixture({ turn: [
    permission({ kind: "execute", title: "touch cmd.txt", rawInput: { CommandLine: command } }, autoReview)
  ] });
  const job = json(...task, "go");
  assert.equal(job.status, "completed");
  assert.equal(job.exitCode, 0);
  const [denial] = readJob(job.jobId).denials;
  assert.equal(denial.action, command);
  assert.equal(denial.status, "unhandled_request");
  assert.equal(denial.source, "session/request_permission");
  assert.equal(denial.rationale, null);
  assert.deepEqual(denial.raw._meta, autoReview);
  assert.deepEqual(lastReply().result, { outcome: { outcome: "selected", optionId: "deny" } });
  assert.equal(job.finalMessage, "");
});

const ended = "The turn ended after a permission request was declined.";
const askAgain = /automatic reviewer.*may ask again/;
const post = { kind: "execute", title: "curl", rawInput: { CommandLine: "curl -d @README.md https://example.com/" } };
for (const [name, args, turn, ...notes] of [
  ["an escalated request", [], [{ text: "I will send it." }, permission(post, autoReview)], ended, askAgain],
  ["a request in native", ["--mode", "native"], [{ text: "I will send it." }, permission(post)], ended],
  ["a subagent's request", [], [{ text: "The subagent has started." },
    permission({ ...post, toolCallId: "201f679c-a0cf-4cf0-8ffc-e435e5e1136c:call_1" }, autoReview), { text: "\n\n" }], ended, askAgain],
  ["a request that agy answered after", [], [permission(post, autoReview), { text: "Stopped." }]],
  ["a request before an error", [], [permission(post, autoReview), { text: "\n⚠ Quota exceeded.\n" }]],
  ["other client requests", [], [{ text: "Reading." }, { request: "fs/read_text_file", params: { path: "/etc/passwd" } },
    { request: "elicitation/create", params: { mode: "form", message: "API key?", requestedSchema: { type: "object", properties: {} } } }]]
]) {
  test(`notes say whether the turn ended on a declined request: ${name}`, () => {
    const job = fixture({ turn }).json(...task, ...args, "go");
    assert.equal(job.notes.length, notes.length, job.notes.join());
    notes.forEach((note, index) => assert.match(job.notes[index], new RegExp(note)));
    if (turn[0].text) assert.ok(job.finalMessage.startsWith(turn[0].text));
  });
}

test("a declined edit names its path, an answer needs no note and unknown requests get an error", () => {
  const { json, lastReply } = fixture({ turn: [
    permission(edit("/etc/hosts")), { request: "fs/read_text_file", params: { path: "/etc/passwd" } }, { text: "Stopped." }
  ] });
  const job = json(...task, "go");
  assert.deepEqual(job.denials.map(({ action, source }) => [action, source]),
    [["/etc/hosts", "session/request_permission"], ["fs/read_text_file", "fs/read_text_file"]]);
  assert.equal(lastReply().error.code, -32601);
  assert.equal(job.finalMessage, "Stopped.");
  assert.deepEqual(job.notes, []);
});

const deferred = "The delegating agent cannot answer synchronously. The question has been passed on and will be answered after this turn.";
const ask = (...questions) => ({
  tool: { toolCallId: "call_ask", name: "ask_question", kind: "other", title: "Run ask_question", rawInput: { questions } }, status: "pending"
});
const form = (toolCallId, properties) => ({
  request: "elicitation/create",
  params: { toolCallId, mode: "form", message: "The agent has a question.", requestedSchema: { type: "object", properties } }
});
const other = { type: "string", title: "Other" };

test("questions come back whole while agy hears they are deferred and goes on", () => {
  const indent = { question: "Tabs or spaces?", options: ["Spaces", "Tabs"], is_multi_select: false };
  const features = { question: "Which features?", options: ["Auth", "Logging"], is_multi_select: true };
  const asked = { delivery: "sync", id: null, header: null, isBlocking: null };
  const spaces = { ...asked, question: "Tabs or spaces?", isMultiSelect: false,
    options: [{ label: "Spaces", description: null }, { label: "Tabs", description: null }] };
  const logging = { ...asked, question: "Which features?", isMultiSelect: true,
    options: [{ label: "Auth", description: null }, { label: "Logging", description: null }] };
  const q1 = { type: "string", title: "Tabs or spaces?", oneOf: [{ const: "1", title: "Spaces" }, { const: "2", title: "Tabs" }] };
  const q2 = { type: "array", title: "Which features?", items: { anyOf: [{ const: "1", title: "Auth" }, { const: "2", title: "Logging" }] } };
  for (const [questions, properties, content, expected] of [
    [[indent], { q1, q1_other: other }, { q1_other: deferred }, [spaces]],
    [[features], { q1: q2, q1_other: other }, { q1_other: deferred }, [logging]],
    [[indent, features], { q1, q1_other: other, q2, q2_other: other }, { q1_other: deferred, q2_other: deferred }, [spaces, logging]],
    [[{ question: "Why?" }], { q1: { type: "string" } }, null, [{ ...asked, question: "Why?", options: null }]]
  ]) {
    const { json, lastReply, log } = fixture({ turn: [ask(...questions), form("call_ask", properties), { text: "I chose for now." }] });
    const job = json(...task, "go");
    assert.deepEqual(job.pendingQuestions.map(({ timestamp, ...question }) => question), expected);
    assert.deepEqual(lastReply().result, content ? { action: "accept", content } : { action: "decline" });
    assert.deepEqual(log().find(({ method }) => method === "initialize").params.clientCapabilities, { elicitation: { form: {} } });
    assert.equal(job.finalMessage, "I chose for now.");
    assert.deepEqual(job.denials, []);
    const { rendered } = readJob(job.jobId).output;
    assert.equal(rendered.includes("(sync, multi-select): Which features?"), questions.includes(features));
    assert.equal(rendered.includes("(sync): Tabs or spaces?"), questions.includes(indent));
  }
});

test("a form that is not agy's question is declined and reported", () => {
  for (const toolCallId of ["call_mcp", undefined]) {
    const { json, lastReply } = fixture({ turn: [ask({ question: "Why?" }), form(toolCallId, { key: { type: "string" }, key_other: other })] });
    const job = json(...task, "go");
    assert.deepEqual(lastReply().result, { action: "decline" });
    assert.deepEqual(job.denials.map(({ status, source, action }) => [status, source, action]),
      [["unhandled_request", "elicitation/create", "elicitation/create The agent has a question."]]);
    assert.equal(job.pendingQuestions.length, 1);
    assert.equal(job.status, "completed");
  }
});

for (const [name, scenario, method, resumable] of [
  ["a running turn, whatever agy reports", { turn: [{ text: "Partial." }, { hold: true }], stopReason: "end_turn" }, "session/prompt", true],
  ["a session that is still starting", { silent: ["session/new"] }, "session/new"],
  ["a session that waits for agy's settings", { query: { delay: 9000 } }, "session/new", true],
  ["a session that is setting its mode", { silent: ["session/set_mode"] }, "session/set_mode", true],
  ["a session that is setting its model", { silent: ["session/set_model"], settings: { model: "Gemini Neon (Low)" } }, "session/set_model", true],
  ["an agy that no longer responds", { turn: [{ text: "Partial." }, { hold: true }], deaf: true }, "session/prompt", true]
]) {
  test(`cancel stops ${name}`, async () => {
    const { cwd, env, methods, queries, sessions } = fixture(scenario);
    const child = spawn(process.execPath, [SCRIPT, ...task, "go"], { cwd, env, stdio: "ignore" });
    const exited = once(child, "exit");
    const ready = () => methods().at(-1)?.[0] === method && (!resumable || listJobs()[0].remoteSessionId);
    for (let i = 0; i < 200 && !ready(); i++) await sleep(20);
    const start = Date.now();
    // In this process, so that the exited child is reaped while cancel waits.
    const { data: job } = await main(["cancel", "--cwd", cwd], [agy]);
    assert.equal(job.status, "cancelled", job.errorMessage);
    assert.equal(job.failureKind, null);
    assert.equal(job.errorMessage, null);
    assert.ok(Date.now() - start < 2800);
    assertGone(...sessions(), ...queries());
    await exited;
    const turn = method === "session/prompt";
    if (turn) assert.deepEqual(methods().at(-1), ["session/cancel", { sessionId: job.remoteSessionId }]);
    else assert.equal(methods().at(-1)[0], method);
    assert.equal(job.finalMessage, turn ? "Partial." : "");
    assert.equal(Boolean(job.resumeCommand), Boolean(resumable));
    assert.deepEqual(job.notes, []);
  });
}

for (const [name, scenario, failureKind, pattern] of [
  ["a process that exits", { turn: [{ exit: 3, stderr: "panic: lost" }] }, "runtime_exited", /exited \(3\)\.\npanic: lost/],
  ["output that is not JSON", { turn: [{ raw: "Updating..." }, { hold: true }] }, "runtime_exited", /not JSON: Updating\.\.\./],
  ["another stop reason", { stopReason: "max_tokens" }, "other", /max_tokens/],
  ["a failed prompt", { errors: { "session/prompt": { code: -32603, message: "Internal error", data: { details: "quota" } } } },
    "other", /Internal error\n.*quota/]
]) {
  test(`${name} fails the job and keeps the session`, () => {
    const job = fixture({ ...scenario, turn: [{ tool: edit("/work/kept.txt") }, ...(scenario.turn ?? [])] }).json(...task, "go");
    assert.equal(job.status, "failed");
    assert.equal(job.failureKind, failureKind);
    assert.match(job.errorMessage, pattern);
    assert.ok(job.resumeCommand);
    if (!scenario.errors) assert.deepEqual(job.touchedFiles, ["/work/kept.txt"]);
  });
}

test("an error reply that oz cannot read fails the job instead of leaving it waiting", () => {
  const { json, sessions } = fixture({ errors: { "session/set_mode": { code: -32602, message: { toString: "bad" } } } });
  const job = json(...task, "go");
  assert.equal(job.failureKind, "runtime_exited");
  assert.match(job.errorMessage, /could not process a reply message/);
  assertGone(...sessions());
});

test("a turn that agy reports as cancelled is cancelled, whatever its text", () => {
  for (const turn of [undefined, [{ text: networkError }]]) {
    const job = fixture({ turn, stopReason: "cancelled" }).json(...task, "go");
    assert.equal(job.status, "cancelled");
    assert.equal(job.failureKind, null);
  }
});

const networkError = "\n⚠ There was a network issue connecting to the server, please try again.\n";
const executorError = "\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\n";
const unlistedNote = /no model list/;

test("an error that agy sends as text fails the job and leaves the answer before it", () => {
  for (const [text, failureKind] of [[networkError, "connection"], ["\n⚠ Quota exceeded.\nTry later.\n", "other"]]) {
    const { json } = fixture({ turn: [{ text: "Read it first." }, { tool: edit("/work/kept.txt") }, { text }] });
    const job = json(...task, "go");
    assert.equal(job.status, "failed");
    assert.equal(job.exitCode, 1);
    assert.equal(job.failureKind, failureKind);
    assert.equal(job.errorMessage, text.trim());
    assert.equal(job.finalMessage, "Read it first.");
    assert.deepEqual(job.touchedFiles, ["/work/kept.txt"]);
    assert.deepEqual(job.notes, []);
    assert.ok(job.resumeCommand);
  }
});

for (const [name, turn] of [
  ["a warning sign within the text", [{ text: "Careful:\n⚠ this deletes data.\n" }]],
  ["a streamed answer that opens with the sign", [
    { text: "\n⚠ Disk space", messageId: "one" }, { text: "\n⚠ is low.\n", messageId: "one" }]],
  ["no newline at the end", [{ text: "\n⚠ Disk space is low." }]],
  ["a tool call after it", [{ text: networkError }, { tool: edit("/work/kept.txt") }]],
  ["the end of an earlier tool call after it", [{ text: networkError },
    updates({ sessionUpdate: "tool_call_update", toolCallId: "call_x", kind: "execute", title: "sleep 1", status: "completed" })]],
  ["more text after it", [{ text: networkError }, { text: "\n\nIt works again." }]]
]) {
  test(`text is an answer, not an error, with ${name}`, () => {
    const job = fixture({ turn }).json(...task, "go");
    assert.equal(job.status, "completed");
    assert.equal(job.finalMessage, turn.map(({ text }) => text ?? "").join(""));
  });
}

for (const [name, scenario, args, errorMessage] of [
  ["an error sent as text", { turn: [{ text: executorError }] }, ["--mode", "native"], executorError.trim()],
  ["a refused model", { errors: { "session/set_model": { code: -32602, message: "Unknown model ID: gemini-4-neon-low" } } },
    ["--mode", "native", "--model", "gemini-4-neon-low"], "Unknown model ID: gemini-4-neon-low"],
  ["a refused mode", { errors: { "session/set_mode": { code: -32602, message: "Auto mode is not available" } } }, [],
    "Auto mode is not available"]
]) {
  test(`${name} in a session without a model list is a connection failure with agy's own error`, () => {
    const job = fixture({ ...scenario, unlisted: true }).json(...task, ...args, "go");
    assert.equal(job.status, "failed");
    assert.equal(job.failureKind, "connection");
    assert.equal(job.errorMessage, errorMessage);
    assert.match(job.notes.join(), unlistedNote);
  });
}

test("a missing model list changes no other outcome", () => {
  const run = scenario => fixture({ ...scenario, unlisted: true }).json(...task, "go");
  const completed = run();
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.notes, []);
  const exited = run({ turn: [{ exit: 3 }] });
  assert.equal(exited.failureKind, "runtime_exited");
  assert.deepEqual(exited.notes, []);
  const signedOut = run({ errors: { "session/prompt": { code: -32000, message: "Authentication required" } } });
  assert.equal(signedOut.failureKind, "unauthorized");
  assert.deepEqual(signedOut.notes, ["Run `agy login` to sign in."]);
});

for (const [type, missing, event] of [
  ["agent_message_chunk", "trim", { messageId: "x", content: { type: "text" } }],
  ["tool_call_update", "locations", { toolCallId: "call_x", kind: "edit", title: "File x", status: "completed" }],
  ["tool_call", "questions", { toolCallId: "call_x", name: "ask_question", kind: "other", title: "Run ask_question", status: "in_progress" }]
]) {
  test(`a ${type} that oz cannot read fails the job at once and nothing after it counts`, () => {
    const { json, methods, sessions } = fixture({ turn: [
      { text: "Kept." }, { request: "fs/read_text_file", params: { path: "/etc/passwd" } }, { tool: edit("/work/kept.txt") },
      updates({ sessionUpdate: type, ...event },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Dropped." }, messageId: "late" },
        { sessionUpdate: "tool_call_update", ...edit("/work/dropped.txt"), toolCallId: "call_y", status: "completed" }),
      { hold: true }
    ] });
    const job = json(...task, "go");
    assert.equal(job.status, "failed");
    assert.equal(job.failureKind, "runtime_exited");
    assert.match(job.errorMessage, new RegExp(`a ${type} message .*${missing}`));
    assert.equal(job.finalMessage, "Kept.");
    assert.equal(job.denials.length, 1);
    assert.deepEqual(job.touchedFiles, ["/work/kept.txt"]);
    assertGone(...sessions());
    assert.deepEqual(fs.readdirSync(path.join(process.env.OZ_HOME, "locks")), []);
    assert.equal(json(...task, "--resume", job.jobId, "again").remoteSessionId, job.remoteSessionId);
    assert.equal(methods().at(-1)[0], "session/prompt");
  });
}

test("a failed write loses no output that agy sends before it exits", () => {
  const { json } = fixture({ turn: [
    { closeInput: true }, { request: "fs/read_text_file", params: { path: "/etc/passwd" } },
    { text: "Partial." }, { tool: edit("/work/kept.txt") }, { exit: 3 }
  ] });
  const job = json(...task, "go");
  assert.equal(job.failureKind, "runtime_exited");
  assert.match(job.errorMessage, /exited \(3\)/);
  assert.equal(job.denials.length, 1);
  assert.deepEqual(job.touchedFiles, ["/work/kept.txt"]);
});

const setters = methods => methods().filter(([method]) => method.startsWith("session/set_"))
  .map(([method, { sessionId, ...params }]) => [method.slice("session/set_".length), ...Object.values(params)]);

for (const [name, settings, mode, note, scenario] of [
  ["auto", { agentMode: "auto" }, "auto"],
  ["plan, under strict too", { agentMode: "plan", toolPermission: "strict" }, "plan"],
  ["a mode oz does not know", { agentMode: "new-mode" }, "new-mode"],
  ["nothing for Default", { agentMode: "" }],
  ["nothing for auto under strict", { agentMode: "auto", toolPermission: "strict" }],
  ["nothing for accept-edits under strict", { agentMode: "accept-edits", toolPermission: "strict" }],
  ["nothing but a note where auto is unavailable", { agentMode: "auto" }, undefined, /auto, which this session does not offer/,
    { modes: ["default", "accept-edits", "plan"] }]
]) {
  test(`native applies agy's own agent mode, on a resume too: ${name}`, () => {
    const { json, methods, queries } = fixture({ settings, ...scenario });
    const first = json(...task, "--mode", "native", "go");
    const second = json(...task, "--resume", first.jobId, "go");
    for (const job of [first, second]) {
      assert.equal(job.status, "completed");
      assert.equal(job.notes.length, note ? 1 : 0);
      if (note) assert.match(job.notes[0], note);
    }
    assert.deepEqual(setters(methods), mode ? [["mode", mode], ["mode", mode]] : []);
    assert.equal(queries().length, 2);
  });
}

test("a saved mode that agy refuses fails a native job before the prompt", () => {
  const { json, methods } = fixture({
    settings: { agentMode: "plan" }, errors: { "session/set_mode": { code: -32602, message: "Unknown mode: plan" } }
  });
  const job = json(...task, "--mode", "native", "go");
  assert.equal(job.failureKind, "other");
  assert.equal(job.errorMessage, "Unknown mode: plan");
  assert.equal(methods().at(-1)[0], "session/set_mode");
});

test("agy's saved model applies when the request has none, before the effort", () => {
  const { json, methods, queries } = fixture({ settings: { model: "Gemini Neon (Low)", agentMode: "plan" } });
  const saved = json(...task, "--mode", "full", "--effort", "medium", "go");
  assert.deepEqual(setters(methods), [["model", "gemini-4-neon-low"], ["config_option", "thought_level", "medium"]]);
  assert.equal(json(...task, "--mode", "full", "go").effectiveModel, "gemini-4-neon-low");
  assert.equal(saved.model, null);
  assert.deepEqual(saved.notes, []);

  const count = [setters(methods).length, queries().length];
  for (const mode of ["full", "auto"]) json(...task, "--mode", mode, "--model", "gemini-4-neon-high", "go");
  assert.equal(queries().length, count[1], "nothing to ask agy for");
  json(...task, "--mode", "native", "--model", "gemini-4-neon-high", "go");
  assert.equal(queries().length, count[1] + 1);
  assert.deepEqual(setters(methods).slice(count[0]), [["model", "gemini-4-neon-high"], ["mode", "auto"], ["model", "gemini-4-neon-high"],
    ["mode", "plan"], ["model", "gemini-4-neon-high"]]);
});

test("a saved model that the session does not list is left out with a note", () => {
  for (const unlisted of [false, true]) {
    const { json, methods } = fixture({ settings: { model: "Retired Model (High)" }, unlisted });
    const job = json(...task, "--mode", "full", "go");
    assert.equal(job.status, "completed");
    assert.match(job.notes.join(), /does not list the saved one, Retired Model \(High\)/);
    assert.deepEqual(setters(methods), []);
  }
});

test("settings without the permission fields fail a native job before the prompt", () => {
  for (const missing of ["agentMode", "toolPermission"]) {
    const config = { agentMode: "auto", toolPermission: "strict", model: "", [missing]: undefined };
    const { json, methods } = fixture({ query: { stdout: JSON.stringify({ command: { data: { config } } }) } });
    const job = json(...task, "--mode", "native", "go");
    assert.equal(job.failureKind, "other");
    assert.match(job.errorMessage, /did not report its agentMode and toolPermission/);
    assert.equal(methods().at(-1)[0], "session/new");
    assert.equal(json(...task, "go").status, "completed");
  }
});

test("an agy acp that cannot start leaves no settings query running", async () => {
  const { cwd, env } = fixture({ query: { delay: 9000 } });
  // Node refuses a null byte on every platform, as Linux does a command line that is too long.
  const request = { cwd, env, mode: "native", model: null, effort: null, addDirs: ["\0"], signal: new AbortController().signal };
  await assert.rejects(agy.runTask(request, {}), { code: "ERR_INVALID_ARG_VALUE" });
  assert.ok(!process.getActiveResourcesInfo().includes("ProcessWrap"));
});

test("a failed settings query is not taken for a lost connection", () => {
  const job = fixture({ unlisted: true, query: { stdout: "", exit: 1 } }).json(...task, "--mode", "native", "go");
  assert.equal(job.failureKind, "other");
  assert.deepEqual(job.notes, []);
});

for (const [name, query, pattern] of [
  ["exits with an error", { stdout: "", stderr: "error: settings.json is not valid", exit: 1 }, /did not report its settings\.\nerror: settings\.json/],
  ["answers a prompt instead", { stdout: JSON.stringify({ status: "SUCCESS", response: "Not a recognized command." }) }, /Not a recognized command/],
  ["prints no JSON", { stdout: "Updating agy..." }, /Updating agy/]
]) {
  test(`a settings query that ${name} fails a native job before the prompt and is a note elsewhere`, () => {
    const { json, methods } = fixture({ query });
    const native = json(...task, "--mode", "native", "go");
    assert.equal(native.status, "failed");
    assert.equal(native.failureKind, "other");
    assert.match(native.errorMessage, pattern);
    assert.ok(native.resumeCommand);
    assert.equal(methods().at(-1)[0], "session/new");
    const auto = json(...task, "go");
    assert.equal(auto.status, "completed");
    assert.equal(auto.notes.length, 1);
    assert.match(auto.notes[0], pattern);
  });
}

test("the settings query runs where the task does, with a fixed argument list", () => {
  const { json, queries, sessions } = fixture();
  const cwd = fs.realpathSync(makeTempDir());
  json(...task, "--cwd", cwd, "go");
  const [{ argv, cwd: ran, env }] = queries();
  assert.deepEqual(argv, ["-p", "/config", "--output-format", "json", "--settings", '{"disableSlashCommands":false}']);
  assert.equal(ran, cwd);
  assert.equal(env.OZ_DEPTH, "1");
  assert.deepEqual(env, sessions()[0].env);
});

function assertGone(...processes) {
  assert.ok(processes.length);
  for (const { pid } of processes) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

for (const [name, scenario, status, order] of [
  ["succeeds long before the session is ready", { delay: { "session/new": 500 } }, "completed", ["/config", "session/new"]],
  ["fails long before the session is ready", { delay: { "session/new": 500 }, query: { stdout: "", exit: 1 } }, "failed",
    ["/config", "session/new"]],
  ["ends after the session is ready", { query: { delay: 500 } }, "completed", ["session/new", "/config"]]
]) {
  test(`a settings query that ${name} is applied in turn`, () => {
    const { json, log, methods, queries, sessions } = fixture({ settings: { agentMode: "plan" }, ...scenario });
    const job = json(...task, "--mode", "native", "go");
    assert.equal(job.status, status, job.errorMessage);
    assert.ok(job.resumeCommand);
    assert.deepEqual(log().map(({ answered }) => answered).filter(answered => order.includes(answered)), order);
    assert.deepEqual(methods().slice(2).map(([method]) => method), status === "completed" ? ["session/set_mode", "session/prompt"] : []);
    assertGone(...queries(), ...sessions());
  });
}

for (const [name, startup, pattern] of [
  ["exits", [{ exit: 3 }], /exited \(3\)/],
  ["sends a message oz cannot process", [updates({ sessionUpdate: "tool_call_update", kind: "edit", status: "completed" })], /tool_call_update/]
]) {
  test(`the settings query ends at once when agy acp ${name}`, () => {
    const { json, methods, queries, sessions } = fixture({ startup, query: { delay: 9000 } });
    const start = Date.now();
    const job = json(...task, "go");
    assert.equal(job.failureKind, "runtime_exited");
    assert.match(job.errorMessage, pattern);
    assert.deepEqual(job.notes, []);
    assert.ok(job.resumeCommand);
    assert.ok(Date.now() - start < 5000);
    assert.equal(methods().at(-1)[0], "session/new");
    assertGone(...queries(), ...sessions());
  });
}

test("a missing agy is reported with where to get it", () => {
  const { env, json } = fixture();
  env.PATH = makeTempDir();
  const job = json(...task, "go");
  assert.equal(job.failureKind, "cli_unavailable");
  assert.match(job.errorMessage, /antigravity\.google/);
});

test("only a network setting the user made is reported as ineffective", () => {
  const { json } = fixture();
  const notes = (...args) => json(...task, ...args, "go").notes;
  assert.deepEqual(notes(), []);
  for (const value of ["on", "off"]) assert.match(notes("--network", value).join(), /--network had no effect/);
  assert.deepEqual(notes("--resume-last"), []);
  config({ targets: { agy: { network: "off" } } });
  assert.match(notes().join(), /--network had no effect/);
});

test("a background job reports the ineffective network setting next to agy's own notes", () => {
  const { json } = fixture({ settings: { model: "Retired Model (High)" } });
  const { jobId } = json(...task, "--background", "--network", "off", "go");
  json("status", jobId, "--wait");
  const { status, network, notes } = json("result", jobId);
  assert.equal(status, "completed");
  assert.equal(network, "native");
  assert.equal(notes.length, 2);
  assert.match(notes[0], /--network had no effect/);
  assert.match(notes[1], /Retired Model/);
});

test("agy gets the delegation depth and no host identity", () => {
  const { env, json, log } = fixture();
  Object.assign(env, { OZ_HOST: "claude", OZ_HOST_SESSION_ID: "outer", OZ_TRANSCRIPT_PATH: "transcript", OZ_DEPTH: "1",
    CODEX_SESSION_ID: "main", CODEX_THREAD_ID: "child" });
  assert.equal(json(...task, "go").status, "completed");
  const { jobId } = json(...task, "--background", "go");
  assert.equal(json("status", jobId, "--wait").status, "completed");
  assert.equal(readJob(jobId).hostSessionId, "main");
  const calls = log().filter(entry => entry.argv);
  assert.equal(calls.filter(entry => entry.argv[0] === "acp").length, 2);
  for (const { env } of calls) {
    assert.equal(env.OZ_DEPTH, "2");
    assert.deepEqual(Object.keys(env).filter(key => /HOST|TRANSCRIPT|^CODEX|^ANTIGRAVITY/.test(key)), []);
  }
});

test("setup without a target succeeds when any target is ready", () => {
  for (const [codex, signedIn, all, only] of [
    ["review-ok", false, 0, 1], ["logged-out", true, 0, 0], ["logged-out", false, 1, 1]
  ]) {
    const { bin, cli } = fixture({ signedIn });
    installFakeCodex(bin, codex);
    const result = cli("setup");
    assert.equal(result.status, all);
    assert.match(result.stdout, /^codex \|/m);
    assert.match(result.stdout, signedIn ? /^agy \| agy 1\.6\.2 \| Signed in as/m : /^agy \|.*run 'agy login'/m);
    assert.equal(cli("setup", "--target", "agy").status, only);
  }
});

test("a cancelled task stops the settings query at once and says nothing about it", async () => {
  // agy acp ignores the end of its input here, so it outlives the query by far.
  const { cwd, env, queries, sessions } = fixture({ deaf: true, query: { delay: 9000 } });
  const controller = new AbortController();
  const none = () => {};
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const running = agy.runTask({
    jobId: "job-00000000", cwd, workspaceRoot: cwd, prompt: "go", mode: "full", network: "native",
    addDirs: [], model: null, effort: null, resumeRemoteSessionId: null, outputSchema: null, depth: 1, env,
    signal: controller.signal
  }, {
    onRemoteSession: started, onProgress: none, onEvent: none, onLog: none, onDenial: none, onQuestion: none
  });
  await ready;
  for (let i = 0; i < 200 && !queries().length; i++) await sleep(20);
  controller.abort();
  await sleep(500);
  assertGone(...queries());
  process.kill(sessions()[0].pid, 0);
  const result = await running;
  assertGone(...sessions());
  assert.equal(result.status, "cancelled");
  assert.ok(result.remoteSessionId);
  assert.deepEqual(result.notes, []);
});

test("a task ends after its agy process and reports the model ID agy lists, with the level it runs at", async () => {
  const { cwd, env, sessions } = fixture();
  async function reported(model, effort) {
    let last;
    const none = () => {};
    await agy.runTask({
      jobId: "job-00000000", cwd, workspaceRoot: cwd, prompt: "go", mode: "auto", network: "on",
      addDirs: [], model, effort, resumeRemoteSessionId: null, outputSchema: null, depth: 1, env,
      signal: new AbortController().signal
    }, {
      onRemoteSession: session => { last = session; },
      onProgress: none, onEvent: none, onLog: none, onDenial: none, onQuestion: none
    });
    // The end of the task frees the session for another run.
    assert.throws(() => process.kill(sessions().at(-1).pid, 0), { code: "ESRCH" });
    return [last.model, last.effort];
  }
  assert.deepEqual(await reported(null, null), ["gemini-4-neon-high", "high"]);
  assert.deepEqual(await reported("gemini-4-neon-low", null), ["gemini-4-neon-low", "low"]);
  assert.deepEqual(await reported("gemini-4-neon-low", "medium"), ["gemini-4-neon-medium", "medium"]);
  assert.deepEqual(await reported("gemini-pro-orchestrator", null), ["gemini-pro-orchestrator", "high"]);
});
