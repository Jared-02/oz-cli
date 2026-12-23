---
name: oz
description: 'Hands a task to an external coding agent (Codex, or Antigravity through its agy CLI) or a code review to Codex through the oz CLI, and tracks jobs, retrieves results and resumes sessions. Use only when the user requests an external agent through a /oz:* command or explicitly asks to use Codex, Antigravity, agy or oz, as in "have Codex fix the login bug" or "让 agy 查一下这个报错". Each delegation spends the user''s own Codex or Antigravity quota.'
user-invocable: false
allowed-tools: Bash(oz *)
---

# Delegating with oz

Each delegation spends the user's own quota with that agent. Delegate only when the user explicitly requests it through a command or asks for an external agent by name.

## Tasks and reviews

`oz run --target <codex|agy> [flags] [prompt]` starts a task with the agent the user named. It gets the prompt and the repository. It cannot see this conversation, so include any context it needs in the prompt. Quote the prompt as one literal argument, or use `--prompt-file <path>` for long prompts.

`oz review --target codex [flags] [focus text]` requests a native review. The default scope covers uncommitted changes if present, otherwise the branch diff. `--scope working-tree`, `--scope branch` or `--base <ref>` selects the comparison. `--adversarial` runs a separate critique as a resumable task. Reviews support `readonly` (default) and `native`.

### Permissions and settings

- `--mode auto` is the task default. The agent can write in the workspace, and its own automatic reviewer decides requests to go beyond the sandbox.
- `--mode readonly` blocks writes in the sandbox. The automatic reviewer decides escalations here too. Codex only.
- `--mode native` leaves permissions to the user's own configuration of that agent.
- `--mode full` removes the sandbox and approval checks. Use it only when the user asks for it.

`--cwd <path>` selects the working directory, including a separate worktree. Repeat `--add-dir <path>` to let the agent write in other directories.

For Codex, `--network on|off` controls task network access, which is on by default in `auto` and `readonly`. A read-only sandbox has no writable roots and full mode has no network restriction. In native mode `--network` and `--add-dir` apply only to a workspace-write sandbox. Native reviews inherit the thread's network setting (normally off) and ignore `--network`.

The target validates `--model` and `--effort`. Pass the user's values unchanged. For example, “用 gpt-5.4 high” gives `--model gpt-5.4 --effort high`. When neither the request nor oz defaults specify a value, the target uses its own.

### Where agy differs from Codex

agy support is a preview.

- **Modes and reviews**: agy has no read-only mode that it enforces, so oz refuses `readonly` and reviews for it.
- **Network**: commands in agy's sandbox reach only the domains the user's agy permission rules allow. In `auto`, agy can also run a command outside the sandbox. `--network` has no effect.
- **Leaving the sandbox**: Codex's reviewer is conservative. In `auto`, agy has run commands outside the sandbox because the prompt asked for them, including a deletion outside the workspace that the prompt described as not yet agreed.
- **Denials**: Codex carries on within the turn. agy ends it when a permission request is declined, so the output may stop before the conclusion.
- **`native`**: follows the settings in effect for the user's agy, including its agent mode. oz declines whatever they leave to a confirmation, on a resumed turn too.
- **Approval**: relaying the user's approval may not be enough. In `auto`, agy's reviewer can leave the decision to oz, which declines again, and each further resume spends quota on the same outcome. In `native`, a resumed turn meets the same rules. What remains is the user's to choose: `--mode full`, or an allow rule in their agy settings such as `command(curl)`.
- **Background commands**: the job keeps running while a command that agy left in the background is alive. `oz cancel` stops both.
- **Subagents**: files that agy's subagents edit are missing from the touched files.

## Choosing a session

- The user's choice takes priority. “Continue fixing it” or `--resume` means reuse the session. “Start over” or `--fresh` means a new one.
- Resume for work on the same feature or bug, changes following a review, or follow-up questions about earlier research. The agent keeps the context from its investigation.
- Start fresh for unrelated work, independent or adversarial second opinions, parallel independent tasks, or a damaged, overlong or drifting session. An independent review avoids anchoring on the first answer.

`oz run --target <name> --resume <job-id|session-uuid> "follow-up"` selects a specific session. `--resume-last` selects the latest resumable session for that target in the current host scope. Without a resume flag, the CLI starts fresh. Native review sessions are temporary and cannot be resumed.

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
- **Mode** and **network** describe the run's permissions. A network of `native` means the target's own rules decide. **Model** and **effort** show what the target reported using. `(inherited)` marks a value the target chose, and `(requested X)` a request it did not follow. A bare `inherited` means the target reported no value. `--json` gives the request as `model` and `effort`, and the reported values as `effectiveModel` and `effectiveEffort`.
- **Session** identifies the remote conversation and gives its native resume command. The job ID identifies just this invocation.
- **Touched files** lists paths from applied file changes, with both paths of a rename. Edits through shell commands are missing.
- **Approval denials** record actions, risk, authorization and reasons where available. **Pending questions** include the agent's questions and any options. `multi-select` marks one that takes several.
- **Notes** explain settings that had no effect or apply only in certain sandboxes.
- **Log** points to progress and message details. `oz result <id> --verbose` includes that readable log and names the raw NDJSON event file.

### Denials and questions

After a denial, the final answer or the denial itself identifies the blocker. You decide whether you can resolve it or need to ask the user. Relay only what the user actually approved with `oz run --target <name> --resume <job-id> "what was approved and why"`. The automatic reviewer judges again and cannot tell whether the approval came from the user. For agy, see the approval entry above.

Answer a question by resuming the job with the answer as the new prompt. The agent decides whether to wait or carry on after asking, so by the time you receive the question it may have acted on assumptions.

### Failure kinds

- `cli_unavailable` — the target's CLI is missing or unusable. `oz setup` checks installation and login.
- `unauthorized` — the target rejected the credentials or needs a login.
- `depth_limit` — the next delegation would exceed `OZ_MAX_DEPTH` (default 2).
- `orphaned` — the job owner exited without writing a final status.
- `runtime_exited` — the target's process or its connection closed during the turn.
- `usage_limit` — quota, session budget or spending limit reached.
- `rate_limit` — the service throttled requests.
- `server_error` — the service was overloaded or reported an internal error.
- `model_not_found` — the target does not know the requested model.
- `context_window` — the session exceeded the model's context window.
- `policy_blocked` — a policy or inference hook blocked the turn.
- `too_many_denials` — repeated denials ended the turn.
- `connection` — the target could not reach its service, or a request or response stream failed.
- `other` — the error falls outside these categories, which for agy includes quota and rate limits. The error message carries the details.
