# agy as the host

**Long runs.** Run oz like any other command. agy moves a long one to the background and wakes you when it ends, so there is nothing to poll.

**End of the session.** Exiting agy ends the commands it runs. Their jobs read as `failed` with `orphaned`, and the sessions can be resumed. A `--background` job keeps running after the exit until it completes or `oz cancel` stops it. agy does not report its end; `oz status <id> --wait` waits for it.

**Subagents.** Jobs that a subagent starts are listed with those of the main conversation.
