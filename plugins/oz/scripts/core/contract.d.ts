export type FailureKind =
  | "usage_limit"
  | "rate_limit"
  | "server_error"
  | "unauthorized"
  | "model_not_found"
  | "context_window"
  | "too_many_denials"
  | "policy_blocked"
  | "connection"
  | "cli_unavailable"
  /** The target's process or connection ended during the turn. */
  | "runtime_exited"
  /** Recorded as queued or running, but the owning process is gone. */
  | "orphaned"
  /** Refused before a job exists, so only the CLI response carries it. */
  | "depth_limit"
  /** Anything else. errorMessage keeps the target's original value. */
  | "other";

export interface ApprovalDenial {
  reviewId?: string | null;
  /** unhandled_request: the target asked oz for approval and oz declined. The rest come from the target's own reviewer. */
  status: "denied" | "timedOut" | "aborted" | "unhandled_request";
  riskLevel?: string | null;
  /** How far the target's reviewer believes the user authorized the action. */
  userAuthorization?: string | null;
  /** Readable summary. The full structure is in raw. */
  action?: string | null;
  /** Null when the target gave no reason. */
  rationale: string | null;
  /** What decided: the reviewer's decision source, or the request method oz declined. */
  source?: string | null;
  /** The target's payload, kept whole because its shape may change. */
  raw?: unknown;
  timestamp: string;
}

export interface PendingQuestion {
  /** sync: the agent asked for a reply during the turn. async: it asked and kept working. */
  delivery: "sync" | "async";
  id: string | null;
  header: string | null;
  question: string;
  options: Array<{ label: string; description: string | null }> | null;
  /** Whether several options can be chosen. Set only when the target reports it. */
  isMultiSelect?: boolean;
  isBlocking: boolean | null;
  timestamp: string;
}

export interface JobRecord {
  id: string;
  host: string;
  /** Null outside a host session: a plain terminal, or oz called by an external agent. */
  hostSessionId: string | null;
  target: string;
  jobClass: "task" | "review";
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  phase: string | null;
  workspaceRoot: string;
  cwd: string;
  remoteSessionId: string | null;
  remoteTurnId: string | null;
  /** The target's native command. Null when the session cannot be resumed. */
  resumeCommand: string | null;
  /** An ephemeral session cannot be resumed. */
  ephemeral: boolean;
  mode: "auto" | "readonly" | "native" | "full";
  /** native: the target's own rules decide. */
  network: "on" | "off" | "native";
  addDirs: string[];
  /** What the user requested. Null inherits the target's configuration, on a resume too. */
  model: string | null;
  effort: string | null;
  /** What the target reported it ran with. Null when unknown. */
  effectiveModel: string | null;
  effectiveEffort: string | null;
  /** Delegation level of this job. The first one is 1. */
  depth: number;
  title: string;
  summary: string;
  touchedFiles: string[];
  denials: ApprovalDenial[];
  pendingQuestions: PendingQuestion[];
  failureKind: FailureKind | null;
  errorMessage: string | null;
  /** Everything a background worker needs to run the job from this record alone. */
  request: Record<string, unknown>;
  output: { finalMessage: string; rendered: string; notes: string[] } | null;
  /** The process that owns this record. Null once the job has finished. */
  pid: number | null;
  logFile: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

/**
 * Report expected failures (model errors, a lost process, cancellation) as results with a failureKind.
 * Judge them from the target's structured output, since a target can refuse and still exit with 0.
 * Core records a thrown error as "other".
 */
export interface TargetAdapter {
  readonly id: string;
  readonly displayName: string;
  /** Modes the target cannot honor, with the reason shown to the user. Without readonly there are no reviews. */
  readonly unsupportedModes?: Partial<Record<JobRecord["mode"], string>>;
  /** False when oz cannot turn the target's network access on or off. Its jobs record network as native. */
  readonly controlsNetwork?: boolean;

  /** Runs before every job. */
  checkAvailability(cwd: string): Promise<{ available: boolean; version?: string; detail: string }>;
  /** Used by setup only. A run without a login surfaces the target's own error, so the target can refresh credentials. */
  checkAuth(cwd: string): Promise<{
    authenticated: boolean;
    provider?: string;
    detail: string;
    /** Effective settings and the configuration layer each came from. */
    config?: Record<string, { value: unknown; source?: unknown }>;
  }>;
  /** Without it, setup prints the source as JSON. */
  formatConfigSource?(source: unknown): string;

  runTask(request: AdapterTaskRequest, callbacks: AdapterCallbacks): Promise<AdapterTaskResult>;
  /** The target's native review. Core sends adversarial reviews through runTask. */
  runReview?(request: AdapterReviewRequest, callbacks: AdapterCallbacks): Promise<AdapterReviewResult>;
  /** Fallback from another process, after the job's owner exited without a final status. Normal cancellation uses signal. */
  cancel(job: JobRecord): Promise<{ cancelled: boolean; detail: string }>;

  formatResumeCommand(remoteSessionId: string): string;

  /** Imports the host's own conversation as a session of the target. */
  importHostSession?(request: { cwd: string; sourcePath: string }): Promise<{ remoteSessionId: string; resumeCommand: string }>;
}

export interface AdapterTaskRequest {
  jobId: string;
  cwd: string;
  workspaceRoot: string;
  prompt: string;
  mode: "auto" | "readonly" | "native" | "full";
  /** Resolved by Core. native means do not override. */
  network: "on" | "off" | "native";
  /** The user's own setting, from a flag or oz configuration. Null when network is a default or inherited by a resume. */
  requestedNetwork: "on" | "off" | null;
  /** Absolute paths. */
  addDirs: string[];
  model: string | null;
  effort: string | null;
  /** Null starts a new session. */
  resumeRemoteSessionId: string | null;
  /** Set for adversarial reviews. An adapter that cannot use it says so in notes. */
  outputSchema: object | null;
  /** The OZ_DEPTH the external agent must see. Also in env, which a shared process does not pass on. */
  depth: number;
  /** Host identity already removed. */
  env: Record<string, string>;
  /** On abort, stop the remote turn and return cancelled. */
  signal: AbortSignal;
}

export interface AdapterReviewRequest {
  jobId: string;
  cwd: string;
  workspaceRoot: string;
  target: { scope: "working-tree" } | { scope: "branch"; baseRef: string };
  focusText: string | null;
  mode: "readonly" | "native";
  network: "on" | "off" | "native";
  model: string | null;
  effort: string | null;
  depth: number;
  env: Record<string, string>;
  signal: AbortSignal;
}

/** Core persists session, denials and questions on each call, so a crash loses none of them. */
export interface AdapterCallbacks {
  onProgress(event: { message: string; phase?: string | null }): void;
  /** Raw protocol event, one line in the NDJSON file. */
  onEvent(event: unknown): void;
  /** Full text for the readable log only. */
  onLog(title: string, body: string): void;
  /** Call as soon as the session ID is known: it takes the session lock and makes the job resumable. May be called again as facts arrive. An omitted optional field keeps its last value. */
  onRemoteSession(session: {
    remoteSessionId: string;
    remoteTurnId: string | null;
    network?: "on" | "off";
    model?: string | null;
    effort?: string | null;
  }): void;
  onDenial(denial: ApprovalDenial): void;
  onQuestion(question: PendingQuestion): void;
}

export interface AdapterTaskResult {
  status: "completed" | "failed" | "cancelled";
  remoteSessionId: string | null;
  remoteTurnId: string | null;
  ephemeral: boolean;
  /** The agent's final answer, verbatim. */
  finalMessage: string;
  touchedFiles: string[];
  failureKind: FailureKind | null;
  errorMessage: string | null;
  /** Facts the caller would not expect, such as a setting that had no effect. */
  notes: string[];
}

export type AdapterReviewResult = AdapterTaskResult;
