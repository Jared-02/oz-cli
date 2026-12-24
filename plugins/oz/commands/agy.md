---
description: Delegate a task to Antigravity (agy, preview)
argument-hint: "[--mode auto|native|full] [--add-dir <path>]... [--model <id>] [--effort <level>] [--resume <job-id|uuid> | --resume-last | --fresh] [--cwd <path>] [--prompt-file <path>] [--background] [--json] [task]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" *), Read(/${CLAUDE_PLUGIN_ROOT}/skills/oz/references/*)
---

Use the Bash tool to run `node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" run --target agy` with the flags and task below. Pass flags and values as separate shell words and quote the task as one literal argument after `--`.

agy receives only the prompt and the repository. It cannot see this conversation.
The oz skill covers resuming or starting fresh, result fields, denials and questions. In its `references/` directory, `host-claude.md` covers foreground and background runs and `target-agy.md` covers what is specific to agy.

$ARGUMENTS
