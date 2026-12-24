---
description: Delegate a task to Codex
argument-hint: "[--mode auto|readonly|native|full] [--network on|off] [--add-dir <path>]... [--model <id>] [--effort <level>] [--resume <job-id|uuid> | --resume-last | --fresh] [--cwd <path>] [--prompt-file <path>] [--background] [--json] [task]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" *), Read(/${CLAUDE_PLUGIN_ROOT}/skills/oz/references/*)
---

Use the Bash tool to run `node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" run --target codex` with the flags and task below. Pass flags and values as separate shell words and quote the task as one literal argument after `--`.

Codex receives only the prompt and the repository. It cannot see this conversation.
The oz skill covers resuming or starting fresh, result fields, denials and questions. In its `references/` directory, `host-claude.md` covers foreground and background runs and `target-codex.md` covers what is specific to Codex.

$ARGUMENTS
