# Codex as the host

**Long runs.** Run oz like any other command and wait for it. Codex waits for a long command within the same turn.

**End of the session.** Exiting Codex ends the commands it runs. Their jobs read as `failed` with `orphaned`, and the sessions can be resumed. A `--background` job keeps running after the exit until it completes or `oz cancel` stops it. Codex does not report its end; `oz status <id> --wait` waits for it.

**Subagents.** Jobs that a subagent starts are listed with those of the main session.
