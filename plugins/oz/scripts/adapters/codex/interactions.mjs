import { truncate } from "../../lib/text.mjs";

const declined = "Automatic approval may be disabled for this account or configuration, or an interactive confirmation was requested. The request was declined according to the protocol.";
const deferred = "The delegating agent cannot answer synchronously. The question has been passed on and will be answered after this turn.";

function summary(value) {
  if (value == null) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return truncate(text.replace(/\s+/g, " ").trim(), 160) || null;
}

function actionSummary(action) {
  switch (action?.type) {
    case "command": return summary(action.command);
    case "execve": return summary(action.argv?.join?.(" ") ?? action.program);
    case "applyPatch": return summary(action.files?.join?.(", "));
    case "networkAccess": return summary(action.target ?? action.host);
    case "mcpToolCall": return summary([action.server, action.toolName].filter(Boolean).join("/"));
    case "requestPermissions": return summary(action.reason ?? action.permissions);
    case "writeStdin": return summary(["writeStdin", action.processId].join(" "));
    default: return summary(action);
  }
}

// UNSTABLE payload. Preserve the entire event even when fields are omitted.
export function recordReview(params, callbacks) {
  const review = params?.review;
  if (!["denied", "timedOut", "aborted"].includes(review?.status)) return;
  callbacks.onDenial({
    reviewId: params.reviewId ?? null, status: review.status, riskLevel: review.riskLevel ?? null,
    userAuthorization: review.userAuthorization ?? null, rationale: review.rationale ?? null,
    action: actionSummary(params.action), source: params.decisionSource ?? null,
    raw: params, timestamp: new Date().toISOString()
  });
}

function requestSummary(method, params) {
  const command = Array.isArray(params?.command) ? params.command.join(" ") : params?.command;
  const detail = command ?? params?.grantRoot ?? params?.reason ?? params?.message ?? params?.tool ??
    params?.permissions ?? (params?.fileChanges && Object.keys(params.fileChanges)) ?? params?.itemId;
  return [method, summary(detail)].filter(Boolean).join(" ");
}

/**
 * @param {import("./app-server-protocol").ServerRequest} message
 * @param {import("../../core/contract").AdapterCallbacks} [callbacks]
 * @returns {import("./app-server-protocol").ServerReply}
 */
export function serverReply(message, callbacks) {
  const { method, id, params } = message;
  // With experimentalApi off, Codex 0.179.0 sent questions as async agentMessage items.
  if (method === "item/tool/requestUserInput") {
    const answers = Object.fromEntries(params.questions.map(q => {
      callbacks?.onQuestion({
        delivery: "sync", id: q.id, header: q.header, question: q.question, options: q.options,
        isBlocking: params.isBlocking, timestamp: new Date().toISOString()
      });
      return [q.id, { answers: [deferred] }];
    }));
    return { id, result: { answers } };
  }

  callbacks?.onDenial({
    status: "unhandled_request", source: method, action: requestSummary(method, params),
    rationale: declined, raw: params, timestamp: new Date().toISOString()
  });
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { id, result: { decision: "decline" } };
    case "item/permissions/requestApproval":
      return { id, result: { permissions: {}, scope: "turn" } };
    case "mcpServer/elicitation/request":
      return { id, result: { action: "decline", content: null, _meta: null } };
    case "applyPatchApproval":
    case "execCommandApproval":
      return { id, result: { decision: { denied: { rejection: declined } } } };
    default:
      return { id, error: { code: -32601, message: "Unsupported server request: " + method } };
  }
}
