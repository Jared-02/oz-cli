---
description: Stop a running job
argument-hint: "[job-id] [--json]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" *)
---

Use the Bash tool to run `node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" cancel` with the arguments below as separate shell words, quoting each value literally.
$ARGUMENTS
