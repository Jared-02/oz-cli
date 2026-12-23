---
name: oz
description: 'Hands a task or code review to an external coding agent (Codex) through the oz CLI and tracks jobs, retrieves results and resumes sessions. Use only when the user requests an external agent through a /oz:* command or explicitly asks to use Codex or oz, as in "have Codex fix the login bug" or "让 Codex 审一下这个改动". Each delegation spends the user''s own Codex quota.'
user-invocable: false
allowed-tools: Bash(oz *)
---

# Delegating with oz

Each delegation spends the user's Codex quota. Delegate only when the user explicitly requests it through a command or asks for an external agent by name.

## Tasks and reviews

`oz run --target codex [flags] [prompt]` starts a task. Codex gets the prompt and the repository. It cannot see this conversation, so include any context it needs in the prompt. Quote the prompt as one literal argument, or use `--prompt-file <path>` for long prompts.

`oz review --target codex [flags] [focus text]` requests a native review. The default scope covers uncommitted changes if present, otherwise the branch diff. `--scope working-tree`, `--scope branch` or `--base <ref>` selects the comparison. `--adversarial` runs a separate critique as a resumable task. Reviews support `readonly` (default) and `native`.

### Permissions and settings

- `--mode auto` is the task default. Codex can write in the workspace, network access is on, and Codex's auto reviewer decides requests to go beyond the sandbox.
- `--mode readonly` blocks writes in the sandbox. Tasks have network access by default. The auto reviewer decides escalations here too.
- `--mode native` takes sandbox, approval and network settings from the user's Codex configuration.
- `--mode full` removes the sandbox and approval checks. Use it only when the user asks for it.

`--cwd <path>` selects the working directory, including a separate worktree. `--network on|off` controls task network access. Repeat `--add-dir <path>` to extend the configured writable roots. A read-only sandbox has no writable roots and full mode has no network restriction. In native mode these overrides apply only to a workspace-write sandbox. Native reviews inherit the thread's network setting (normally off) and ignore `--network`.

Codex validates `--model` and `--effort`. Pass the user's values unchanged. For example, “用 gpt-5.4 high” gives `--model gpt-5.4 --effort high`. When neither the request nor oz defaults specify a value, Codex uses its own configuration.

## Choosing a session

- The user's choice takes priority. “Continue fixing it” or `--resume` means reuse the session. “Start over” or `--fresh` means a new one.
- Resume for work on the same feature or bug, changes following a review, or follow-up questions about earlier research. The agent keeps the context from its investigation.
- Start fresh for unrelated work, independent or adversarial second opinions, parallel independent tasks, or a damaged, overlong or drifting session. An independent review avoids anchoring on the first answer.

`oz run --target codex --resume <job-id|session-uuid> "follow-up"` selects a specific session. `--resume-last` selects the latest resumable session for that target in the current host scope. Without a resume flag, the CLI starts fresh. Native review sessions are temporary and cannot be resumed.

A resume keeps the session's last working directory, mode, network, added directories, model and effort unless overridden. An explicit mode resets network to that mode's default unless `--network` is also supplied. “Session in use” means another oz process is driving it. `oz status` lists running jobs and `--fresh` starts a separate session.

## Long runs and jobs

In Claude Code, a foreground Bash call ends after 10 minutes. If the process dies before recording completion, the job reads as `failed` with `orphaned`. Running the same command with Bash's `run_in_background: true` reports back when it exits. For hosts without background tasks, `--background` detaches an oz worker and returns a job ID immediately.

Exiting Claude Code cancels the session's active jobs. `/clear` and `/resume` leave them running. After `/clear`, Claude Code's background Bash keeps going and still reports back, but the host session ID is new, so default listings omit the earlier jobs. `oz status <id>` and `--all` still reach them.

- `oz sessions` lists recent jobs, one per line, with IDs and summaries.
- `oz status [id]` shows progress. `oz status <id> --wait` waits for completion up to `--timeout-ms` (default 240000).
- `oz result [id]` reads a result, defaulting to the latest finished job.
- `oz cancel [id]` stops a job. The ID is optional when only one job is active.

Listings cover the current host session. Outside a host session they cover jobs in the same workspace with no host session. `--all` lifts this filter on `sessions` and `status`. `--json` gives structured output.

## Reading a result

- **Status** shows whether the job is queued, running, completed, failed or cancelled. **Output** contains the agent's final answer.
- **Mode** and **network** describe the run's permissions. **Model** and **effort** show what Codex reported using. `(inherited)` marks a value from Codex's own configuration, and `(requested X)` a request that Codex replaced. A bare `inherited` means Codex reported no value. `--json` gives the request as `model` and `effort`, and the reported values as `effectiveModel` and `effectiveEffort`.
- **Session** identifies the remote conversation and gives its native resume command. The job ID identifies just this invocation.
- **Touched files** lists paths from applied file changes, with both paths of a rename. Edits through shell commands are missing.
- **Approval denials** record actions, risk, authorization and reasons where available. **Pending questions** include the agent's questions and any options.
- **Notes** explain settings that had no effect or apply only in certain sandboxes.
- **Log** points to progress and message details. `oz result <id> --verbose` includes that readable log and names the raw NDJSON event file.

### Denials and questions

Codex can reconsider a denied action and try alternatives within the same turn. Its final answer may identify a remaining blocker. You decide whether you can resolve it or need to ask the user. Relay only what the user actually approved with `oz run --target codex --resume <job-id> "what was approved and why"`. The auto reviewer judges again and cannot tell whether the approval came from the user.

Codex keeps working after asking a question. By the time you receive it in the turn's result, Codex may have acted on assumptions. Resume the job with the answer as the new prompt.

### Failure kinds

- `cli_unavailable` — the CLI or its app-server is unavailable. `oz setup` checks installation and login.
- `unauthorized` — Codex rejected the credentials or needs a login.
- `depth_limit` — the next delegation would exceed `OZ_MAX_DEPTH` (default 2).
- `orphaned` — the job owner exited without writing a final status.
- `runtime_exited` — the app-server or its connection closed during the turn.
- `usage_limit` — quota, session budget or spending limit reached.
- `rate_limit` — the service throttled requests.
- `server_error` — the service was overloaded or reported an internal error.
- `model_not_found` — Codex could not find the requested model.
- `context_window` — the session exceeded the model's context window.
- `policy_blocked` — a policy or inference hook blocked the turn.
- `too_many_denials` — repeated denials ended the turn.
- `connection` — a request or response stream failed.
- `other` — the error falls outside these categories. The error message carries the details.
