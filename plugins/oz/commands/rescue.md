---
description: Delegate a task to Codex at the user's request
argument-hint: '[--background|--wait] [--resume|--fresh] [--write] [--model <model>] [--effort <level>] [task]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

Run the requested task directly, preserving the user's task text and options. The companion runs in the foreground by default, so omit `--wait` from its arguments. Use `--write` for a task that needs edits.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" task "$ARGUMENTS"
```
