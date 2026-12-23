// Modified for oz.
/**
 * @typedef {Awaited<ReturnType<typeof CodexAppServerClient.connect>>} AppServerClient
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").ReviewTarget} ReviewTarget
 * @typedef {import("./app-server-protocol").ThreadItem} ThreadItem
 * @typedef {import("./app-server-protocol").ThreadStartParams} ThreadStartParams
 * @typedef {import("./app-server-protocol").Turn} Turn
 * @typedef {import("./app-server-protocol").UserInput} UserInput
 * @typedef {{
 *   threadId: string,
 *   threadIds: Set<string>,
 *   threadTurnIds: Map<string, string>,
 *   threadLabels: Map<string, string>,
 *   turnId: string | null,
 *   bufferedNotifications: AppServerNotification[],
 *   completion: Promise<Turn>,
 *   resolveCompletion: (turn: Turn) => void,
 *   rejectCompletion: (error: unknown) => void,
 *   finalTurn: Turn | null,
 *   lastAgentMessage: string,
 *   reviewText: string,
 *   runtimeError: string | null,
 *   fileChanges: ThreadItem[],
 *   callbacks: import("../../core/contract").AdapterCallbacks
 * }} TurnCaptureState
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonFile } from "../../lib/fs.mjs";
import { BROKER_BUSY_RPC_CODE, BROKER_ENDPOINT_ENV, CodexAppServerClient } from "./app-server.mjs";
import { recordReview } from "./interactions.mjs";
import { loadBrokerSession } from "./broker-lifecycle.mjs";
import { agentEnv } from "../../core/config.mjs";
import { resolveClaudeSessionPath } from "./claude-session-transfer.mjs";
import { binaryAvailable } from "../../lib/process.mjs";
import { truncate } from "../../lib/text.mjs";

const TASK_THREAD_PREFIX = "oz";
const EXTERNAL_AGENT_IMPORT_COMPLETED = "externalAgentConfig/import/completed";
const EXTERNAL_AGENT_IMPORT_TIMEOUT_MS = 2 * 60 * 1000;

function cleanCodexStderr(stderr) {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !line.startsWith("WARNING: proceeding, even though we could not update PATH:"))
    .join("\n");
}

/**
 * @param {AppServerClient} client
 * @param {import("../../core/contract").AdapterTaskRequest | import("../../core/contract").AdapterReviewRequest} request
 */
async function delegationSettings(client, request) {
  const { cwd, mode, model, network, depth } = request;
  const review = "target" in request;
  const addDirs = review ? [] : request.addDirs;
  const notes = [];
  // Codex 0.179.0 merges this dotted key per thread, even on a shared broker.
  const config = { "shell_environment_policy.set.OZ_DEPTH": String(depth) };
  if (review) {
    if (network !== "native") notes.push("Native review uses the thread's network settings. --network has no effect.");
    if (request.effort !== null) config["model_reasoning_effort"] = request.effort;
  }

  /** @type {ThreadStartParams} */
  const thread = { cwd, model, config, sandbox: null, approvalPolicy: null, approvalsReviewer: null };
  /** @type {import("./app-server-protocol").TurnStartParams["sandboxPolicy"]} */
  let sandboxPolicy = null;
  let writableRoots;
  let reviewModel = null;
  if (review || mode === "auto" || (mode === "native" && addDirs.length)) {
    const { config: current } = await client.request("config/read", { cwd, includeLayers: false });
    const roots = current.sandbox_workspace_write?.writable_roots ?? [];
    writableRoots = [...new Set([...roots, ...addDirs])];
    // Codex runs reviews on review_model when it is set, even over an explicit
    // thread model, and the thread response does not mention it.
    if (review) reviewModel = current.review_model ?? null;
  }
  const networkAccess = network === "on";
  if (mode === "native") {
    if (!review && network !== "native") config["sandbox_workspace_write.network_access"] = networkAccess;
    if (addDirs.length) config["sandbox_workspace_write.writable_roots"] = writableRoots;
    if (!review && (network !== "native" || addDirs.length)) {
      notes.push("Native --network and --add-dir overrides apply only if the configured sandbox is workspace-write.");
    }
  } else if (mode === "full") {
    thread.sandbox = "danger-full-access";
    thread.approvalPolicy = "never";
    sandboxPolicy = { type: "dangerFullAccess" };
    notes.push("Full access has no network restriction. --network has no effect.");
  } else {
    thread.approvalPolicy = "on-request";
    thread.approvalsReviewer = "auto_review";
    if (mode === "readonly") {
      thread.sandbox = "read-only";
      sandboxPolicy = { type: "readOnly", networkAccess };
      if (addDirs.length) notes.push("The read-only sandbox has no writable roots. --add-dir has no effect.");
    } else {
      thread.sandbox = "workspace-write";
      sandboxPolicy = { type: "workspaceWrite", writableRoots, networkAccess,
        excludeTmpdirEnvVar: false, excludeSlashTmp: false };
    }
  }
  return { thread, sandboxPolicy, reviewModel, notes };
}

/** @returns {UserInput[]} */
function buildTurnInput(prompt) {
  return [{ type: "text", text: prompt, text_elements: [] }];
}

function shorten(text, limit = 72) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (truncate(normalized, limit) === normalized) {
    return normalized;
  }
  return `${truncate(normalized, limit - 3)}...`;
}

function looksLikeVerificationCommand(command) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    command
  );
}

function buildTaskThreadName(prompt) {
  const excerpt = shorten(prompt, 56);
  return excerpt ? `${TASK_THREAD_PREFIX}: ${excerpt}` : TASK_THREAD_PREFIX;
}

function extractThreadId(message) {
  return message?.params?.threadId ?? null;
}

function extractTurnId(message) {
  if (message?.params?.turnId) {
    return message.params.turnId;
  }
  if (message?.params?.turn?.id) {
    return message.params.turn.id;
  }
  return null;
}

function collectTouchedFiles(fileChanges) {
  const paths = new Set();
  for (const { status, changes } of fileChanges) {
    if (status !== "completed") continue;
    for (const change of changes) {
      paths.add(change.path);
      if (change.kind.type === "update" && change.kind.move_path) paths.add(change.kind.move_path);
    }
  }
  return [...paths];
}

function normalizeReasoningText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function extractReasoningSections(value) {
  if (!value) {
    return [];
  }

  if (typeof value === "string") {
    const normalized = normalizeReasoningText(value);
    return normalized ? [normalized] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractReasoningSections(entry));
  }

  if (typeof value === "object") {
    if (typeof value.text === "string") {
      return extractReasoningSections(value.text);
    }
    if ("summary" in value) {
      return extractReasoningSections(value.summary);
    }
    if ("content" in value) {
      return extractReasoningSections(value.content);
    }
    if ("parts" in value) {
      return extractReasoningSections(value.parts);
    }
  }

  return [];
}

function labelForThread(state, threadId) {
  if (!threadId || threadId === state.threadId) {
    return null;
  }
  return state.threadLabels.get(threadId) ?? threadId;
}

function registerThread(state, threadId, options = {}) {
  if (!threadId) {
    return;
  }

  state.threadIds.add(threadId);
  const label =
    options.threadName ??
    options.name ??
    options.agentNickname ??
    options.agentRole ??
    state.threadLabels.get(threadId) ??
    null;
  if (label) {
    state.threadLabels.set(threadId, label);
  }
}

function describeStartedItem(state, item) {
  switch (item.type) {
    case "enteredReviewMode":
      return { message: `Reviewer started: ${item.review}`, phase: "reviewing" };
    case "commandExecution":
      return {
        message: `Running command: ${shorten(item.command, 96)}`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    case "fileChange":
      return { message: `Applying ${item.changes.length} file change(s).`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Calling ${item.server}/${item.tool}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Running tool: ${item.tool}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Starting subagent ${subagents.join(", ")} via collaboration tool: ${item.tool}.`
          : `Starting collaboration tool: ${item.tool}.`;
      return { message: summary, phase: "investigating" };
    }
    case "webSearch":
      return { message: `Searching: ${shorten(item.query, 96)}`, phase: "investigating" };
    default:
      return null;
  }
}

function describeCompletedItem(state, item) {
  switch (item.type) {
    case "commandExecution": {
      const exitCode = item.exitCode ?? "?";
      const statusLabel = item.status === "completed" ? "completed" : item.status;
      return {
        message: `Command ${statusLabel}: ${shorten(item.command, 96)} (exit ${exitCode})`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    }
    case "fileChange":
      return { message: `File changes ${item.status}.`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Tool ${item.server}/${item.tool} ${item.status}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Tool ${item.tool} ${item.status}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Subagent ${subagents.join(", ")} ${item.status}.`
          : `Collaboration tool ${item.tool} ${item.status}.`;
      return { message: summary, phase: "investigating" };
    }
    case "exitedReviewMode":
      return { message: "Reviewer finished.", phase: "finalizing" };
    default:
      return null;
  }
}

/** @returns {TurnCaptureState} */
function createTurnCaptureState(threadId, options = {}) {
  let resolveCompletion;
  let rejectCompletion;
  const completion = new Promise((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  return {
    threadId,
    threadIds: new Set([threadId]),
    threadTurnIds: new Map(),
    threadLabels: new Map(),
    turnId: null,
    bufferedNotifications: [],
    completion,
    resolveCompletion,
    rejectCompletion,
    finalTurn: null,
    lastAgentMessage: "",
    reviewText: "",
    runtimeError: null,
    fileChanges: [],
    callbacks: options.callbacks
  };
}

function belongsToTurn(state, message) {
  const messageThreadId = extractThreadId(message);
  if (!messageThreadId || !state.threadIds.has(messageThreadId)) {
    return false;
  }
  const trackedTurnId = state.threadTurnIds.get(messageThreadId) ?? null;
  const messageTurnId = extractTurnId(message);
  return trackedTurnId === null || messageTurnId === null || messageTurnId === trackedTurnId;
}

function recordItem(state, item, started, threadId) {
  if (item.type === "collabAgentToolCall") {
    for (const receiverThreadId of item.receiverThreadIds ?? []) {
      registerThread(state, receiverThreadId);
    }
  }

  if (started) return;
  const label = labelForThread(state, threadId);
  const { onQuestion, onLog } = state.callbacks;
  if (item.type === "agentMessage") {
    if (item.delivery === "async") {
      for (const question of item.questions ?? []) {
        onQuestion({
          delivery: "async", id: null, header: null, question: question.title,
          options: question.options?.map(label => ({ label, description: null })) ?? null,
          isBlocking: null, timestamp: new Date().toISOString()
        });
      }
    }
    if (!item.text) return;
    if (!label) state.lastAgentMessage = item.text;
    onLog(label ? "Subagent " + label + " message" : "Assistant message", item.text);
  } else if (item.type === "exitedReviewMode") {
    state.reviewText = item.review;
    onLog("Review output", item.review);
  } else if (item.type === "reasoning") {
    const sections = extractReasoningSections(item.summary);
    if (sections.length) {
      onLog(label ? "Subagent " + label + " reasoning summary" : "Reasoning summary",
        sections.map(section => "- " + section).join("\n"));
    }
  } else if (item.type === "fileChange") {
    state.fileChanges.push(item);
  }
}

function applyTurnNotification(state, message) {
  switch (message.method) {
    case "thread/started":
      registerThread(state, message.params.thread.id, {
        threadName: message.params.thread.name,
        name: message.params.thread.name,
        agentNickname: message.params.thread.agentNickname,
        agentRole: message.params.thread.agentRole
      });
      break;
    case "thread/name/updated":
      registerThread(state, message.params.threadId, {
        threadName: message.params.threadName ?? null
      });
      break;
    case "turn/started":
      registerThread(state, message.params.threadId);
      state.threadTurnIds.set(message.params.threadId, message.params.turn.id);
      state.callbacks.onProgress({ message: "Turn started (" + message.params.turn.id + ").", phase: "starting" });
      break;
    case "item/started":
    case "item/completed": {
      const { item, threadId } = message.params;
      const started = message.method === "item/started";
      recordItem(state, item, started, threadId);
      const update = started ? describeStartedItem(state, item) : describeCompletedItem(state, item);
      if (update) state.callbacks.onProgress(update);
      break;
    }
    case "item/autoApprovalReview/completed":
      recordReview(message.params, state.callbacks);
      break;
    case "item/autoApprovalReview/started":
    case "autoApprovalReview/strictReviewRequired":
      state.callbacks.onProgress({ message: message.method });
      break;
    case "model/rerouted":
      if (message.params.threadId !== state.threadId) break;
      state.callbacks.onRemoteSession({
        remoteSessionId: state.threadId, remoteTurnId: state.turnId, model: message.params.toModel
      });
      break;
    case "guardianWarning":
      state.callbacks.onLog(message.method, message.params.message);
      break;
    case "error":
      state.callbacks.onProgress({
        message: (message.params.willRetry ? "Codex retrying: " : "Codex error: ") + message.params.error.message
      });
      break;
    case "turn/completed":
      // Even a final_answer message can be a question followed by more work.
      if (message.params.threadId !== state.threadId) break;
      state.callbacks.onProgress({ message: "Turn " + message.params.turn.status + ".", phase: "finalizing" });
      state.resolveCompletion(message.params.turn);
      break;
    default:
      break;
  }
}

async function captureTurn(client, threadId, startRequest, options = {}) {
  const state = createTurnCaptureState(threadId, options);
  const previousHandler = client.notificationHandler;
  const { signal, callbacks } = options;
  let interrupt;
  function abort() {
    interrupt = client.request("turn/interrupt", { threadId, turnId: state.turnId });
    interrupt.catch(state.rejectCompletion);
  }

  function dispatch(message) {
    if (message.method === "thread/started" || message.method === "thread/name/updated" ||
        belongsToTurn(state, message) ||
        (message.method === "item/autoApprovalReview/completed" && !extractThreadId(message))) {
      applyTurnNotification(state, message);
    } else {
      previousHandler?.(message);
    }
  }

  client.setNotificationHandler(message => {
    if (state.turnId) dispatch(message);
    else state.bufferedNotifications.push(message);
  });

  try {
    signal.throwIfAborted();
    const response = await startRequest();
    options.onResponse?.(response, state);
    state.turnId = response.turn.id;
    state.threadTurnIds.set(state.threadId, state.turnId);
    callbacks.onRemoteSession({ remoteSessionId: state.threadId, remoteTurnId: state.turnId });
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    for (const message of state.bufferedNotifications) dispatch(message);
    state.bufferedNotifications.length = 0;

    state.finalTurn = await Promise.race([state.completion, client.exitPromise]);
    if (!state.finalTurn) throw client.exitError;
    await interrupt;
    return state;
  } catch (error) {
    if (!client.exitResolved) throw error;
    state.runtimeError = [error?.message, client.stderr].filter(Boolean).join("\n");
    return state;
  } finally {
    signal.removeEventListener("abort", abort);
    client.setNotificationHandler(previousHandler ?? null);
  }
}

/**
 * @template T
 * @param {string} cwd
 * @param {import("./app-server-protocol").CodexAppServerClientOptions} options
 * @param {(client: AppServerClient) => Promise<T>} fn
 */
async function withAppServer(cwd, options, fn) {
  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, options);
    const result = await fn(client);
    await client.close();
    return result;
  } catch (error) {
    const brokerRequested = client?.transport === "broker" || Boolean(process.env[BROKER_ENDPOINT_ENV]);
    const shouldRetryDirect =
      (client?.transport === "broker" && error?.rpcCode === BROKER_BUSY_RPC_CODE) ||
      (brokerRequested && (error?.code === "ENOENT" || error?.code === "ECONNREFUSED"));

    if (client) await client.close();

    if (!shouldRetryDirect) {
      throw error;
    }

    return withDirectAppServer(cwd, options.env, fn, options.callbacks);
  }
}

async function withDirectAppServer(cwd, env, fn, callbacks = undefined) {
  const client = await CodexAppServerClient.connect(cwd, { disableBroker: true, env, callbacks });
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function resolveCodexHome() {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
}

function sourceContentSha256(sourcePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(sourcePath)).digest("hex");
}

function importedThreadIdForSource(sourcePath) {
  const ledgerPath = path.join(resolveCodexHome(), "external_agent_session_imports.json");
  if (!fs.existsSync(ledgerPath)) {
    return null;
  }
  const ledger = readJsonFile(ledgerPath);
  const canonicalSource = fs.realpathSync(sourcePath);
  const contentSha256 = sourceContentSha256(canonicalSource);
  const records = Array.isArray(ledger?.records) ? ledger.records : [];
  const match = records
    .filter(
      (record) =>
        record?.source_path === canonicalSource &&
        record?.content_sha256 === contentSha256 &&
        typeof record?.imported_thread_id === "string"
    )
    .at(-1);
  return match?.imported_thread_id ?? null;
}

function externalAgentSessionMigration(sourcePath, cwd) {
  return {
    migrationItems: [
      {
        itemType: "SESSIONS",
        description: `Transfer Claude session ${path.basename(sourcePath)}`,
        cwd: null,
        details: {
          plugins: [],
          sessions: [{ path: sourcePath, cwd, title: null }],
          mcpServers: [],
          hooks: [],
          subagents: [],
          commands: []
        }
      }
    ]
  };
}

async function requestExternalAgentSessionImport(client, params) {
  const previousHandler = client.notificationHandler;
  let timeout = null;
  let resolveCompleted;
  let rejectCompleted;
  const completed = new Promise((resolve, reject) => {
    resolveCompleted = resolve;
    rejectCompleted = reject;
  });
  void completed.catch(() => {});

  client.setNotificationHandler((message) => {
    if (message.method === EXTERNAL_AGENT_IMPORT_COMPLETED) {
      resolveCompleted();
      return;
    }
    previousHandler?.(message);
  });
  timeout = setTimeout(() => {
    rejectCompleted(new Error("Timed out waiting for Codex to finish importing the Claude session."));
  }, EXTERNAL_AGENT_IMPORT_TIMEOUT_MS);

  try {
    await client.request("externalAgentConfig/import", params);
    await completed;
  } finally {
    clearTimeout(timeout);
    client.setNotificationHandler(previousHandler ?? null);
  }
}

const BUILTIN_PROVIDER_LABELS = new Map([
  ["openai", "OpenAI"],
  ["ollama", "Ollama"],
  ["lmstudio", "LM Studio"]
]);

function authStatus({ account, requiresOpenaiAuth }, config) {
  const provider = config.model_provider?.trim() || null;
  if (account?.type === "chatgpt") {
    const email = account.email?.trim();
    return { authenticated: true, provider, detail: email ? "ChatGPT login active for " + email : "ChatGPT login active" };
  }
  if (account?.type === "apiKey") {
    return { authenticated: true, provider, detail: "API key configured (unverified)" };
  }
  const label = config.model_providers?.[provider]?.name?.trim() ||
    BUILTIN_PROVIDER_LABELS.get(provider) || provider || "The active provider";
  if (requiresOpenaiAuth === false) {
    return { authenticated: true, provider, detail: label + " is configured and does not require OpenAI authentication" };
  }
  return { authenticated: false, provider, detail: label + " requires OpenAI authentication. Run codex login." };
}

function externalEnv() {
  return agentEnv(Number(process.env.OZ_DEPTH ?? 0) + 1);
}

async function checkAvailability(cwd) {
  const options = { cwd, env: externalEnv() };
  const version = binaryAvailable("codex", ["--version"], options);
  if (!version.available) {
    return { available: false, detail: `${version.detail}. Install with npm install -g @openai/codex.` };
  }
  const server = binaryAvailable("codex", ["app-server", "--help"], options);
  return { available: server.available, version: version.detail, detail: server.available ? version.detail : server.detail };
}

/** @param {import("./app-server-protocol").ConfigLayerSource} source */
function formatConfigSource(source) {
  const { type } = source;
  switch (type) {
    case "user": return source.profile ? "profile " + source.profile : "user config " + source.file;
    case "project": return "project config " + source.dotCodexFolder;
    case "system": return "system config " + source.file;
    case "packagedDefaults": return "packaged defaults " + source.file;
    case "sessionFlags": return "session flags";
    case "enterpriseManaged": return "enterprise config " + source.name;
    case "mdm": return "MDM " + source.domain + "/" + source.key;
    case "legacyManagedConfigTomlFromFile": return "managed config " + source.file;
    case "legacyManagedConfigTomlFromMdm": return "legacy MDM config";
    default: return type;
  }
}

async function checkAuth(cwd) {
  try {
    return await withAppServer(cwd, { env: externalEnv(), reuseExistingBroker: true }, async client => {
      const account = await client.request("account/read", { refreshToken: false });
      const response = await client.request("config/read", { includeLayers: true, cwd });
      const keys = ["model", "model_reasoning_effort", "approval_policy", "sandbox_mode", "approvals_reviewer"];
      const config = Object.fromEntries(keys.map(key => [key, {
        value: response.config[key] ?? null, source: response.origins?.[key]?.name
      }]));
      return { ...authStatus(account, response.config), config };
    });
  } catch (error) {
    return { authenticated: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function cancel(job) {
  const threadId = job.remoteSessionId;
  const turnId = job.remoteTurnId;
  const brokerEndpoint = loadBrokerSession(job.cwd)?.endpoint;
  if (!threadId || !turnId || !brokerEndpoint) {
    return { cancelled: false, detail: "No brokered turn to interrupt." };
  }
  const client = await CodexAppServerClient.connect(job.cwd, { brokerEndpoint, env: externalEnv() });
  try {
    await client.request("turn/interrupt", { threadId, turnId });
    return { cancelled: true, detail: `Interrupted ${turnId} on ${threadId}.` };
  } finally {
    await client.close();
  }
}

async function importHostSession({ cwd, sourcePath }) {
  sourcePath = resolveClaudeSessionPath(cwd, sourcePath);
  return withDirectAppServer(cwd, externalEnv(), async client => {
    try {
      await requestExternalAgentSessionImport(client, externalAgentSessionMigration(sourcePath, cwd));
    } catch (error) {
      if (error?.rpcCode === -32601) {
        throw new Error(
          "This Codex version does not support Claude session transfer. Update Codex with `npm install -g @openai/codex@latest`, then retry.",
          { cause: error }
        );
      }
      throw error;
    }
    const threadId = importedThreadIdForSource(sourcePath);
    if (!threadId) {
      const stderr = cleanCodexStderr(client.stderr);
      throw new Error(
        `Codex reported that the Claude import completed, but did not record an imported thread.${stderr ? `\n${stderr}` : " Check the Codex app-server logs for the underlying import error."}`
      );
    }
    return { remoteSessionId: threadId, resumeCommand: codex.formatResumeCommand(threadId) };
  });
}

/** @returns {import("../../core/contract").FailureKind} */
function failureKind(info) {
  const code = typeof info === "string" ? info : Object.keys(info ?? {})[0];
  if (code?.endsWith("SpendLimitExceeded")) return "usage_limit";
  switch (code) {
    case "usageLimitExceeded":
    case "sessionBudgetExceeded": return "usage_limit";
    case "rateLimitExceeded": return "rate_limit";
    case "serverOverloaded":
    case "internalServerError": return "server_error";
    case "unauthorized": return "unauthorized";
    case "modelNotFound": return "model_not_found";
    case "contextWindowExceeded": return "context_window";
    case "tooManyDenials": return "too_many_denials";
    case "cyberPolicy":
    case "bioPolicy":
    case "misalignmentPolicyViolation":
    case "inferenceHookDenied": return "policy_blocked";
    case "httpConnectionFailed":
    case "responseStreamConnectionFailed":
    case "responseStreamDisconnected":
    case "responseTooManyFailedAttempts": return "connection";
    default: return "other";
  }
}

/** @returns {ReviewTarget} */
function reviewTarget({ target, focusText }) {
  const branch = target.scope === "branch";
  if (focusText) {
    const scope = branch ? `Review changes against ${target.baseRef}.` : "Review uncommitted changes.";
    return { type: "custom", instructions: scope + "\n" + focusText };
  }
  return branch ? { type: "baseBranch", branch: target.baseRef } : { type: "uncommittedChanges" };
}

/**
 * @param {import("../../core/contract").AdapterTaskRequest | import("../../core/contract").AdapterReviewRequest} request
 * @param {import("../../core/contract").AdapterCallbacks} callbacks
 * @returns {Promise<import("../../core/contract").AdapterTaskResult>}
 */
async function run(request, callbacks) {
  const { model, signal } = request;
  const review = "target" in request;
  return withAppServer(request.cwd, { env: request.env, callbacks }, async client => {
    signal.throwIfAborted();
    const { thread, sandboxPolicy, reviewModel, notes } = await delegationSettings(client, request);
    signal.throwIfAborted();
    const resume = !review && request.resumeRemoteSessionId;
    const response = resume
      ? await client.request("thread/resume", { ...thread, threadId: resume })
      : await client.request("thread/start", { ...thread, serviceName: "oz", ephemeral: review });
    const threadId = response.thread.id;
    /** @type {"on" | "off" | undefined} */
    let network;
    if (review) {
      // review/start inherits the effective thread sandbox.
      const policy = response.sandbox;
      const enabled = policy.type === "dangerFullAccess" || policy.networkAccess === true || policy.networkAccess === "enabled";
      network = enabled ? "on" : "off";
    }
    callbacks.onRemoteSession({
      remoteSessionId: threadId, remoteTurnId: null, network,
      model: reviewModel ?? response.model,
      // A task's effort goes out with turn/start, after this response.
      effort: request.effort ?? response.reasoningEffort
    });
    if (!review && !resume) {
      await client.request("thread/name/set", { threadId, name: buildTaskThreadName(request.prompt) });
    }
    const state = await captureTurn(client, threadId, () => review
      ? client.request("review/start", { threadId, delivery: "inline", target: reviewTarget(request) })
      : client.request("turn/start", {
          threadId, input: buildTurnInput(request.prompt), model, effort: request.effort, sandboxPolicy, outputSchema: request.outputSchema
        }), {
      callbacks, signal,
      onResponse(response, state) {
        if (response.reviewThreadId) state.threadIds.add(response.reviewThreadId);
      }
    });
    if (client.stderr) callbacks.onLog("stderr", client.stderr);
    const error = state.finalTurn?.error;
    const status = signal.aborted ? "cancelled" : state.finalTurn?.status === "completed" ? "completed" : "failed";
    const failed = status === "failed";
    const info = error?.codexErrorInfo;
    const detail = [error?.message, error?.additionalDetails, info != null && JSON.stringify(info)].filter(Boolean).join("\n");
    return {
      status, remoteSessionId: threadId, remoteTurnId: state.turnId, ephemeral: review,
      finalMessage: review ? state.reviewText : state.lastAgentMessage,
      touchedFiles: collectTouchedFiles(state.fileChanges),
      failureKind: failed ? (state.runtimeError ? "runtime_exited" : failureKind(info)) : null,
      errorMessage: failed ? state.runtimeError || detail || client.stderr : null,
      notes
    };
  });
}

/** @type {import("../../core/contract").TargetAdapter} */
export const codex = {
  id: "codex",
  displayName: "Codex CLI",
  checkAvailability,
  checkAuth,
  formatConfigSource,
  runTask: run,
  runReview: run,
  cancel,
  formatResumeCommand: id => `codex resume ${id}`,
  importHostSession
};
