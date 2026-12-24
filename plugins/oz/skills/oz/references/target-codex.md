# Codex as the target

- **Modes and reviews**: all modes, native reviews and `--adversarial`.
- **Network**: `--network on|off` controls task network access, which is on by default in `auto` and `readonly`. Full mode has no network restriction. Native reviews inherit the thread's network setting (normally off) and ignore `--network`.
- **Added directories**: a read-only sandbox has no writable roots, so `--add-dir` has no effect in `readonly`.
- **`native`**: `--network` and `--add-dir` apply only when the user's configuration selects a workspace-write sandbox.
- **Leaving the sandbox**: Codex's reviewer is conservative. It turns down writes when the task reads as read-only.
- **Denials**: Codex carries on within the turn, so the output may describe another route it took.
- **Stopping**: cancelling a job, or losing its oz process, ends the turn. A terminal command that Codex had already started can run to its end and still change files.
- **Approval**: the reviewer weighs how far the session shows that the user authorized the action. A resume that says what the user approved and why can get it through.
