---
description: List recent delegated jobs and sessions
argument-hint: "[--target <name>] [--all] [--limit <n>] [--json]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" *)
---

Use the Bash tool to run `node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" sessions` with the arguments below as separate shell words, quoting each value literally.
$ARGUMENTS
