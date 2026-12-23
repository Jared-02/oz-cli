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
  | "runtime_exited"
  | "orphaned"
  | "depth_limit"
  | "other";

export interface ApprovalDenial {
  reviewId?: string | null;
  status: "denied" | "timedOut" | "aborted" | "unhandled_request";
  riskLevel?: string | null;
  userAuthorization?: string | null;
  action?: string | null;
  rationale: string | null;
  source?: string | null;
  raw?: unknown;
  timestamp: string;
}

export interface PendingQuestion {
  delivery: "sync" | "async";
  id: string | null;
  header: string | null;
  question: string;
  options: Array<{ label: string; description: string | null }> | null;
  isBlocking: boolean | null;
  timestamp: string;
}

export interface JobRecord {
  id: string;
  host: string;
  hostSessionId: string | null;
  target: string;
  jobClass: "task" | "review";
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  phase: string | null;
  workspaceRoot: string;
  cwd: string;
  remoteSessionId: string | null;
  remoteTurnId: string | null;
  resumeCommand: string | null;
  ephemeral: boolean;
  mode: "auto" | "readonly" | "native" | "full";
  network: "on" | "off" | "native";
  addDirs: string[];
  model: string | null;
  effort: string | null;
  /** What the target reported it ran with. Null when unknown. */
  effectiveModel: string | null;
  effectiveEffort: string | null;
  depth: number;
  title: string;
  summary: string;
  touchedFiles: string[];
  denials: ApprovalDenial[];
  pendingQuestions: PendingQuestion[];
  failureKind: FailureKind | null;
  errorMessage: string | null;
  request: Record<string, unknown>;
  output: { finalMessage: string; rendered: string; notes: string[] } | null;
  pid: number | null;
  logFile: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface TargetAdapter {
  readonly id: string;
  readonly displayName: string;
  /** Modes the target cannot honor, with the reason shown to the user. Without readonly there are no reviews. */
  readonly unsupportedModes?: Partial<Record<JobRecord["mode"], string>>;
  /** False when oz cannot turn the target's network access on or off. Its jobs record network as native. */
  readonly controlsNetwork?: boolean;

  checkAvailability(cwd: string): Promise<{ available: boolean; version?: string; detail: string }>;
  checkAuth(cwd: string): Promise<{
    authenticated: boolean;
    provider?: string;
    detail: string;
    config?: Record<string, { value: unknown; source?: unknown }>;
  }>;
  formatConfigSource?(source: unknown): string;

  runTask(request: AdapterTaskRequest, callbacks: AdapterCallbacks): Promise<AdapterTaskResult>;
  runReview?(request: AdapterReviewRequest, callbacks: AdapterCallbacks): Promise<AdapterReviewResult>;
  cancel(job: JobRecord): Promise<{ cancelled: boolean; detail: string }>;

  formatResumeCommand(remoteSessionId: string): string;

  importHostSession?(request: { cwd: string; sourcePath: string }): Promise<{ remoteSessionId: string; resumeCommand: string }>;
}

export interface AdapterTaskRequest {
  jobId: string;
  cwd: string;
  workspaceRoot: string;
  prompt: string;
  mode: "auto" | "readonly" | "native" | "full";
  network: "on" | "off" | "native";
  /** The user's own setting, from a flag or oz configuration. Null when network is a default or inherited by a resume. */
  requestedNetwork: "on" | "off" | null;
  addDirs: string[];
  model: string | null;
  effort: string | null;
  resumeRemoteSessionId: string | null;
  outputSchema: object | null;
  depth: number;
  env: Record<string, string>;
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

export interface AdapterCallbacks {
  onProgress(event: { message: string; phase?: string | null }): void;
  onEvent(event: unknown): void;
  onLog(title: string, body: string): void;
  /** May be called again as facts arrive. An omitted optional field keeps its last value. */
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
  finalMessage: string;
  touchedFiles: string[];
  failureKind: FailureKind | null;
  errorMessage: string | null;
  notes: string[];
}

export type AdapterReviewResult = AdapterTaskResult;
