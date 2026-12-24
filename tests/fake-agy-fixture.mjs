import fs from "node:fs";
import path from "node:path";
import { writeExecutable } from "./helpers.mjs";

/**
 * Installs an `agy` whose payloads follow live agy 1.6.2 traffic.
 *
 * Scenario fields: signedIn, errors ({ [method]: error }), silent (methods left
 * unanswered), deaf (ignores session/cancel and the end of its input), stopReason,
 * unlisted (sessions start without a model list, as they do offline), modes (the IDs
 * a session offers), delay ({ [method]: ms }), settings (what /config reports),
 * query ({ delay, stdout, stderr, exit }, overrides the reply to /config), and two
 * lists of steps, turn and startup, which plays as soon as a session is ready:
 *   { text, messageId } { tool, status } { request, params } { raw } { exit, stderr } { hold }
 *   { closeInput }, after which requests go unanswered
 * "$SESSION" in a step becomes the session ID. hold waits for session/cancel.
 */
export function installFakeAgy(binDir, scenario = {}) {
  const log = path.join(binDir, "agy.ndjson");
  writeExecutable(path.join(binDir, "agy"), `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const { randomUUID } = require("node:crypto");
const scenario = ${JSON.stringify(scenario)};
const record = entry => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + "\\n");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const argv = process.argv.slice(2);
record({ argv, pid: process.pid, cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(OZ|ANTIGRAVITY|CODEX_(SESSION|THREAD))_/.test(key))) });

if (argv[0] === "--version") {
  console.log("1.6.2");
} else if (argv[0] === "login" && argv[1] === "--status") {
  if (scenario.signedIn !== false) console.log("Signed in as user@example.com (Google OAuth).");
  else {
    console.error("Error: not signed in; run 'agy login' to sign in");
    process.exitCode = 1;
  }
} else if (argv[0] === "acp") serve();
else if (argv[0] === "-p") config(scenario.query ?? {});

async function config({ delay = 0, stdout, stderr = "", exit = 0 }) {
  await sleep(delay);
  const config = { agentMode: "", model: "", toolPermission: "request-review", ...scenario.settings };
  process.stderr.write(stderr);
  process.stdout.write(stdout ?? JSON.stringify({ status: "SUCCESS", num_turns: 0, command: { name: "config", data: { config } } }));
  process.exitCode = exit;
  record({ answered: "/config" });
}

function serve() {
  const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
  let inputOpen = true, sessionId, release, model = "gemini-4-neon", level = "high", mode = "default";
  const waiting = new Map();
  const update = event => send({ method: "session/update", params: { sessionId, update: event } });
  const availableModels = [
    ...["Low", "Medium", "High"].map(name => ({ modelId: "gemini-4-neon-" + name.toLowerCase(), name: "Gemini Neon (" + name + ")" })),
    { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" }
  ];
  const availableModes = (scenario.modes ?? ["default", "accept-edits", "auto", "plan"]).map(id => ({ id, name: id }));
  const configOptions = () => [
    ...(scenario.unlisted ? [] : [{ id: "model", currentValue: model }, { id: "thought_level", currentValue: level }]),
    { id: "mode", currentValue: mode }
  ];
  const session = () => ({
    models: scenario.unlisted ? undefined : { availableModels, currentModelId: model + "-" + level },
    modes: { currentModeId: mode, availableModes }, configOptions: configOptions()
  });

  async function play(steps) {
    for (const [index, raw] of steps.entries()) {
      const step = JSON.parse(JSON.stringify(raw).replaceAll("$SESSION", sessionId));
      if (step.closeInput) {
        process.stdin.destroy();
        // Node leaves descriptor 0 open.
        fs.closeSync(0);
        inputOpen = false;
      }
      if (step.text) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.text }, messageId: step.messageId ?? "step-" + index });
      if (step.thought) update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: step.thought }, messageId: "step-" + index });
      if (step.tool) {
        const tool = { toolCallId: "call_" + index, ...step.tool };
        update({ sessionUpdate: "tool_call", ...tool, status: "in_progress" });
        update({ sessionUpdate: "tool_call_update", ...tool, status: step.status ?? "completed" });
      }
      if (step.request) {
        const id = String(index);
        const reply = new Promise(resolve => waiting.set(id, resolve));
        const tool = step.params.toolCall && { toolCallId: "call_" + index, ...step.params.toolCall };
        if (tool) update({ sessionUpdate: "tool_call", ...tool, status: "in_progress" });
        send({ id, method: step.request, params: { sessionId, ...step.params } });
        await (inputOpen ? reply : new Promise(resolve => setTimeout(resolve, 200)));
        if (tool) update({ sessionUpdate: "tool_call_update", ...tool, status: "failed" });
      }
      if (step.raw) process.stdout.write(step.raw + "\\n");
      if (step.exit !== undefined) {
        process.stderr.write(step.stderr ?? "");
        process.exit(step.exit);
      }
      if (step.hold) await new Promise(resolve => release = resolve);
    }
  }

  const methods = {
    initialize: () => ({ protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "Antigravity ACP Server", version: "1.6.2" } }),
    "session/new": () => {
      sessionId = randomUUID();
      return { sessionId, ...session() };
    },
    "session/resume": params => {
      sessionId = params.sessionId;
      return session();
    },
    "session/set_mode": params => { mode = params.modeId; return {}; },
    "session/set_model": params => {
      const [, base, value] = params.modelId.match(/^(.*?)(?:-(low|medium|high))?$/);
      model = base;
      level = value ?? level;
      return {};
    },
    "session/set_config_option": params => {
      level = params.value;
      return { configOptions: configOptions() };
    },
    "session/prompt": async () => {
      await play(scenario.turn ?? [{ text: "Done." }]);
      return { stopReason: scenario.stopReason ?? "end_turn", usage: {} };
    }
  };

  const input = readline.createInterface({ input: process.stdin });
  input.on("line", async line => {
    const message = JSON.parse(line);
    record(message);
    if (message.method === "session/cancel") return scenario.deaf || release();
    if (!message.method) return waiting.get(message.id)();
    const { id, method, params } = message;
    if (scenario.silent?.includes(method)) return;
    const error = scenario.errors?.[method];
    if (error) return send({ id, error });
    await sleep(scenario.delay?.[method] ?? 0);
    const result = await methods[method](params);
    record({ answered: method });
    send({ id, result });
    if (["session/new", "session/resume"].includes(method)) await play(scenario.startup ?? []);
    if (method.startsWith("session/set_")) update({ sessionUpdate: "config_option_update", configOptions: configOptions() });
  });
  // Real agy also takes a moment to exit.
  input.on("close", () => scenario.deaf ? setInterval(() => {}, 1000) : setTimeout(() => process.exit(), 200));
}
`);
  return {
    /** Every invocation ({ argv, pid, cwd, env }), message agy received and successful answer ({ answered }), in order. */
    log: () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : []
  };
}
