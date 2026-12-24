# Codex as the host

**Long runs.** Run oz like any other command and wait for it. Codex waits for a long command within the same turn.

**End of the session.** What happens to running commands depends on how Codex was started. If its terminal UI is connected to the shared Codex background server, the turn and its oz commands carry on after the user exits. If not, exiting ends the commands and their jobs read as `failed` with `orphaned`. A `--background` job keeps running after the exit until it completes or `oz cancel` stops it. Codex does not report its end; `oz status <id> --wait` waits for it.

**Subagents.** Jobs that a subagent starts are listed with those of the main session.
