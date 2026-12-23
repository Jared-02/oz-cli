<!-- Modified for oz. -->
# Changelog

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
