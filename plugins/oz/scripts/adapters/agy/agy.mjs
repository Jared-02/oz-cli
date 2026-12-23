import { agentEnv } from "../../core/config.mjs";
import { binaryAvailable } from "../../lib/process.mjs";
import { deferredAnswer } from "../../lib/text.mjs";
import { AcpClient, AcpError } from "./acp.mjs";
import { SettingsQuery } from "./settings.mjs";

const PHASES = { execute: "running", edit: "editing", delete: "editing", move: "editing" };
const STOP_STATUS = { end_turn: "completed", cancelled: "cancelled" };

// agy 1.6.2 takes 1 to 4 seconds to exit once its input closes. The session is
// already saved when a turn ends, so killing agy then loses nothing.
const EXIT_GRACE_MS = 10000;
// From the signal to agy's exit. `oz cancel` kills oz itself after 3 seconds.
const CANCEL_GRACE_MS = 2000;

function probe(args, cwd) {
  return binaryAvailable("agy", args, { cwd, env: agentEnv(Number(process.env.OZ_DEPTH ?? 0) + 1) });
}

async function checkAvailability(cwd) {
  const { available, detail } = probe(["--version"], cwd);
  if (!available) return { available, detail: detail + ". Install it from https://antigravity.google/docs/install." };
  return { available, version: detail, detail: "agy " + detail };
}

async function checkAuth(cwd) {
  const { available, detail } = probe(["login", "--status"], cwd);
  return { authenticated: available, detail };
}

/**
 * @param {{ code?: number, message: string }} error
 * @param {boolean} unlisted agy started the session without a model list, as it does offline.
 * @returns {import("../../core/contract").FailureKind}
 */
function failureKind({ code, message }, unlisted) {
  if (code === -32000) return "unauthorized";
  if (unlisted) return "connection";
  if (message.startsWith("Unknown model ID")) return "model_not_found";
  if (message.includes("network issue")) return "connection";
  return "other";
}

/**
 * The saved agent mode for a native session, or null to keep the default mode it starts in.
 * Throws when the settings are unknown: the default mode may allow more than the user's own, such as plan.
 */
function savedMode({ config, error }, { modes }, notes) {
  if (error) throw error;
  const { agentMode, toolPermission } = config;
  // agy reports "" for Default. A missing setting means that its report has changed.
  if (typeof agentMode !== "string" || typeof toolPermission !== "string") {
    throw new Error("agy did not report its agentMode and toolPermission settings.");
  }
  // agy ranks strict above these two modes. Whether its ACP sessions do is unverified.
  if (!agentMode || (toolPermission === "strict" && ["auto", "accept-edits"].includes(agentMode))) return null;
  // agy itself uses the default mode where auto is not available.
  if (agentMode === "auto" && !modes?.availableModes.some(({ id }) => id === "auto")) {
    notes.push("agy's agent mode setting is auto, which this session does not offer. The session stays in the default mode.");
    return null;
  }
  return agentMode;
}

/** The ID of the saved model, which agy stores by its display name, or null to keep the session's own. */
function savedModel({ config, error }, { models }, notes) {
  if (error) {
    notes.push("The session keeps its initial model, because the saved one is unknown. " + error.message);
    return null;
  }
  if (!config.model) return null;
  const saved = models?.availableModels.find(({ name }) => name === config.model);
  if (!saved) notes.push(`The session keeps its initial model, because agy does not list the saved one, ${config.model}.`);
  return saved?.modelId ?? null;
}

/** Collects one turn's result and passes updates and requests on as oz callbacks. */
class Turn {
  /** @param {import("../../core/contract").AdapterCallbacks} callbacks */
  constructor(callbacks) {
    this.callbacks = callbacks;
    this.sessionId = null;
    this.unlisted = false;
    this.modelIds = [];
    this.thoughts = "";
    this.answer = "";
    /** How much of the answer the log has. */
    this.logged = 0;
    this.messageIds = new Set();
    /** The end of the answer, when it has the form agy gives an error that ended the turn. */
    this.error = "";
    this.questionCalls = new Set();
    /** The last permission request oz declined, until agy says more. */
    this.declined = null;
    this.touchedFiles = new Set();
  }

  start(sessionId, { models, configOptions }) {
    this.sessionId = sessionId;
    this.unlisted = !models;
    this.modelIds = models?.availableModels.map(({ modelId }) => modelId) ?? [];
    this.configure(configOptions);
  }

  configure(options = []) {
    const value = id => options.find(option => option.id === id)?.currentValue ?? null;
    const model = value("model");
    const effort = value("thought_level");
    // agy reports the model and level separately but lists them, and takes them
    // in --model, as one ID.
    const listed = `${model}-${effort}`;
    this.callbacks.onRemoteSession({
      remoteSessionId: this.sessionId, remoteTurnId: null,
      model: this.modelIds.includes(listed) ? listed : model, effort
    });
  }

  update(event) {
    switch (event.sessionUpdate) {
      case "agent_thought_chunk":
        this.thoughts += event.content.text;
        break;
      case "agent_message_chunk":
        this.flushThoughts();
        this.addText(event.content.text, event.messageId);
        break;
      case "tool_call":
        this.error = "";
        this.flushThoughts();
        // The result has the whole answer only once the turn is over.
        if (this.answer.length > this.logged) this.callbacks.onLog("Assistant message", this.answer.slice(this.logged));
        this.logged = this.answer.length;
        this.callbacks.onProgress({ message: "Tool started: " + event.title, phase: PHASES[event.kind] ?? "investigating" });
        if (event.name === "ask_question") this.ask(event);
        break;
      case "tool_call_update":
        this.error = "";
        if (event.status !== "completed" && event.status !== "failed") break;
        this.callbacks.onProgress({ message: `Tool ${event.status}: ${event.title}` });
        if (event.status === "completed" && event.kind === "edit") this.touch(event.locations);
        break;
      case "config_option_update":
        if (this.sessionId) this.configure(event.configOptions);
        break;
    }
  }

  addText(text, messageId) {
    if (text.trim()) this.declined = null;
    this.answer += text;
    // agy 1.6.2 has no structured signal for an error within a turn. It sends the
    // error as one more message, whole in a single chunk, and reports end_turn.
    // Its model's own text never had this form: later messages begin with two
    // newlines, and none ended with one.
    const whole = !this.messageIds.has(messageId);
    this.messageIds.add(messageId);
    this.error = whole && text.startsWith("\n⚠ ") && text.endsWith("\n") ? text : "";
  }

  flushThoughts() {
    if (this.thoughts) this.callbacks.onLog("Reasoning", this.thoughts);
    this.thoughts = "";
  }

  ask({ toolCallId, rawInput }) {
    this.questionCalls.add(toolCallId);
    for (const { question, options, is_multi_select } of rawInput.questions) {
      this.callbacks.onQuestion({
        delivery: "sync", id: null, header: null, question,
        options: options?.map(label => ({ label, description: null })) ?? null,
        isMultiSelect: is_multi_select, isBlocking: null, timestamp: new Date().toISOString()
      });
    }
  }

  touch(locations) {
    for (const { path } of locations) {
      // agy keeps its own plans in a directory named after the session.
      if (!path.split(/[\\/]/).includes(this.sessionId)) this.touchedFiles.add(path);
    }
  }

  reply({ method, params }) {
    if (method === "elicitation/create" && this.questionCalls.has(params.toolCallId)) return this.defer(params);
    const tool = params?.toolCall;
    const paths = tool?.locations?.map(({ path }) => path).join(", ");
    this.callbacks.onDenial({
      status: "unhandled_request", source: method, rationale: null,
      action: tool?.rawInput?.CommandLine || paths || tool?.title || [method, params?.message].filter(Boolean).join(" "),
      raw: params, timestamp: new Date().toISOString()
    });
    if (method === "elicitation/create") return { result: { action: "decline" } };
    if (method !== "session/request_permission") {
      return { error: { code: -32601, message: "Unsupported client request: " + method } };
    }
    this.declined = params;
    const option = params.options.find(({ kind }) => kind === "reject_once");
    return { result: { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } } };
  }

  /**
   * Answers in the free-form field, <question>_other, that agy adds to each question.
   * Were the form declined, agy would tell its model that the user skipped the question.
   */
  defer({ requestedSchema }) {
    const fields = Object.keys(requestedSchema.properties).filter(name => name.endsWith("_other"));
    if (!fields.length) return { result: { action: "decline" } };
    return { result: { action: "accept", content: Object.fromEntries(fields.map(name => [name, deferredAnswer])) } };
  }
}

/**
 * @param {import("../../core/contract").AdapterTaskRequest} request
 * @param {import("../../core/contract").AdapterCallbacks} callbacks
 * @returns {Promise<import("../../core/contract").AdapterTaskResult>}
 */
async function runTask(request, callbacks) {
  const { cwd, env, mode, model, effort, signal, resumeRemoteSessionId } = request;
  const args = request.addDirs.flatMap(dir => ["--add-dir", dir]);
  if (mode === "full") args.push("--dangerously-skip-permissions");
  const turn = new Turn(callbacks);
  // Before agy acp, which would be left running if this process failed to start.
  const query = mode === "native" || model === null ? new SettingsQuery({ cwd, env }) : null;
  let client;
  try {
    client = new AcpClient(args, { cwd, env }, {
      onMessage: callbacks.onEvent, onUpdate: event => turn.update(event), onRequest: message => turn.reply(message)
    });
  } catch (error) {
    // Too many --add-dir paths for one command line, for example.
    query?.stop();
    await query?.closed;
    throw error;
  }

  let prompting = false;
  function abort() {
    query?.stop();
    client.killAfter(CANCEL_GRACE_MS);
    // SIGTERM is no substitute: agy 1.6.2 reported a turn it cut short as end_turn.
    if (prompting) client.send({ method: "session/cancel", params: { sessionId: turn.sessionId } });
    else void client.close();
  }
  signal.addEventListener("abort", abort, { once: true });

  /** @type {import("../../core/contract").AdapterTaskResult} */
  const result = {
    status: "failed", remoteSessionId: null, remoteTurnId: null, ephemeral: false, finalMessage: "",
    touchedFiles: [], failureKind: null, errorMessage: null, notes: []
  };
  try {
    await client.initialize();
    const params = { cwd, mcpServers: [] };
    const session = resumeRemoteSessionId
      ? await client.request("session/resume", { ...params, sessionId: resumeRemoteSessionId })
      : await client.request("session/new", params);
    const sessionId = resumeRemoteSessionId ?? session.sessionId;
    turn.start(sessionId, session);

    // Every ACP session starts in the default mode with agy's own first model, a resumed one too.
    const settings = query && await client.waitFor(query.outcome);
    const modeId = mode === "native" ? savedMode(settings, session, result.notes) : mode === "auto" ? "auto" : null;
    if (modeId !== null) await client.request("session/set_mode", { sessionId, modeId });
    const modelId = model ?? savedModel(settings, session, result.notes);
    if (modelId !== null) await client.request("session/set_model", { sessionId, modelId });
    if (effort !== null) {
      await client.request("session/set_config_option", { sessionId, configId: "thought_level", value: effort });
    }

    prompting = true;
    const { stopReason } = await client.request("session/prompt", {
      sessionId, prompt: [{ type: "text", text: request.prompt }]
    });
    result.status = STOP_STATUS[stopReason] ?? "failed";
    if (result.status === "failed") {
      result.failureKind = "other";
      result.errorMessage = "agy ended the turn with stop reason " + stopReason + ".";
    }
  } catch (error) {
    if (error !== client.failure && !(error instanceof AcpError)) throw error;
    result.failureKind = error instanceof AcpError ? failureKind(error, turn.unlisted) : "runtime_exited";
    result.errorMessage = error.message;
  } finally {
    prompting = false;
    query?.stop();
    // The session stays locked until its process is gone.
    client.killAfter(EXIT_GRACE_MS);
    await Promise.all([client.close(), query?.closed]);
    signal.removeEventListener("abort", abort);
    turn.flushThoughts();
    if (client.stderr) callbacks.onLog("stderr", client.stderr);
  }

  if (signal.aborted) {
    Object.assign(result, { status: "cancelled", failureKind: null, errorMessage: null });
  } else if (result.status === "completed" && turn.error) {
    const errorMessage = turn.error.trim();
    Object.assign(result, {
      status: "failed", errorMessage, failureKind: failureKind({ message: errorMessage }, turn.unlisted)
    });
    turn.answer = turn.answer.slice(0, -turn.error.length);
  }
  if (result.failureKind === "unauthorized") result.notes.push("Run `agy login` to sign in.");
  if (result.failureKind === "connection" && turn.unlisted) {
    result.notes.push("agy returned no model list for this session, which happens when it cannot reach its service. " +
      "The error may name another cause.");
  }
  if (result.failureKind === "runtime_exited" && client.stderr) result.errorMessage += "\n" + client.stderr;
  if (result.status === "completed" && turn.declined) {
    result.notes.push("The turn ended after a permission request was declined.");
    if (turn.declined._meta?.antigravity?.autoReview?.decision === "escalated") {
      result.notes.push("agy's automatic reviewer passed that request on instead of deciding it. " +
        "It may ask again after an approval is relayed.");
    }
  }
  result.remoteSessionId = turn.sessionId;
  result.finalMessage = turn.answer;
  result.touchedFiles = [...turn.touchedFiles];
  return result;
}

/** @type {import("../../core/contract").TargetAdapter} */
export const agy = {
  id: "agy",
  displayName: "Antigravity CLI",
  unsupportedModes: { readonly: "agy has no read-only mode that it enforces." },
  controlsNetwork: false,
  checkAvailability,
  checkAuth,
  runTask,
  formatResumeCommand: id => `agy --conversation ${id}`
};
