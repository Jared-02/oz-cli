# Claude Code as the host

**Long runs.** A foreground Bash call ends after 10 minutes, which leaves the job `orphaned`. Running the same command with Bash's `run_in_background: true` reports back when it exits.

**End of the session.** Exiting Claude Code cancels the session's active jobs, `--background` ones included. Their records stay and their sessions can be resumed.

**`/clear` and `/resume`** leave jobs running. After `/clear`, Claude Code's background Bash keeps going and still reports back, but the host session ID is new, so default listings omit the earlier jobs. `oz status <id>` and `--all` still reach them.
