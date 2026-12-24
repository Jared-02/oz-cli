<!-- Modified for oz. -->
# Changelog

## 0.3.0

- oz can be installed in Antigravity (`agy`) and Codex as well as Claude Code. Ask in plain words: `agy` can hand work to Codex, and Codex to `agy` (preview). In Codex, mention oz in the request. The README has the install commands.
- Jobs belong to the `agy` or Codex session that started them, including jobs from its subagents.
- In `agy` and Codex, `oz setup` prints an optional approval rule for `sessions`, `status`, `result` and `cancel`. It does not change your configuration.
- Every command first checks that it can write to the state directory. If it cannot, it names the directory and the cause and suggests retrying outside the terminal sandbox.
- `oz cancel` and exiting Claude Code also stop jobs on a target that the installed version does not know.
- If you installed 0.2.1 in `agy`, run the install command again. In Codex, run `codex plugin marketplace upgrade oz`. This removes the commands and hooks that did not work there.

## 0.2.1

All of these concern `agy` tasks.

- `native` now follows the settings in effect for your `agy`, including its agent mode. It used to run every task in the default mode. If oz cannot read the settings, the task fails before the prompt is sent.
- A task without a model uses the one saved in your `agy` settings.
- An error that `agy` reports during a turn, such as a lost connection, fails the job. It used to count as completed.
- Results keep everything `agy` said during the turn, not just the text after its last tool call.
- `agy` carries on after asking a question, and questions that take several answers are marked `multi-select`.
- Notes say when a declined permission request ended the turn, and when `agy` may ask again after an approval.
- A message that oz cannot read fails the job with its cause instead of crashing oz.

## 0.2.0

- Added Antigravity (`agy`) as a second target for tasks, in preview. Use `/oz:agy` or ask for it by name. It resumes sessions, cancels jobs and returns denials and questions as Codex tasks do.
- `agy` runs in `auto`, `native` and `full`. oz refuses `readonly` and reviews for it, because `agy` has no read-only mode that it enforces.
- `targets.agy` in the oz configuration sets defaults for `agy` tasks.
- `oz setup` without `--target` checks both targets and succeeds when either is ready.

## 0.1.1

- Results show the model and effort Codex reported, next to the requested values. `--json` adds `effectiveModel` and `effectiveEffort`.
- Jobs keep running after `/clear` and `/resume`. Exiting Claude Code still cancels them.
- Ctrl+C and closing the terminal record a foreground job as cancelled instead of orphaned.
- Fixed a task that never finished when an emoji fell on the cut of its title.
- Adversarial review no longer reads through untracked symlinks, and includes files with non-ASCII names.
- Touched files list only applied changes, with both paths of a rename.
- Codex can unload a finished session and its MCP servers while the shared broker keeps running.
- After a Codex upgrade, new jobs no longer use a broker started by the old version.
- The session hook no longer grows the Claude Code environment file.

## 0.1.0

- Started the oz rebuild.
- Added eight Claude Code commands and the oz skill for explicit Codex delegation, reviews and session management.

## 1.0.0

- Initial version of the Codex plugin for Claude Code
