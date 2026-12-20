---
description: Request a native or adversarial code review
argument-hint: "[--target <name>] [--adversarial] [--base <ref>] [--scope auto|working-tree|branch] [--mode readonly|native] [--network on|off] [--model <id>] [--effort <level>] [--background] [--json] [focus text]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" *)
---

Use the Bash tool to run `node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" review --target codex`. If the user supplied `--target`, replace the default target with theirs. Pass the flags and values below as separate shell words and quote any trailing focus text as one literal argument after `--`.

$ARGUMENTS
