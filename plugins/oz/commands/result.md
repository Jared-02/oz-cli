---
description: Read a delegated job's result and optional log
argument-hint: "[job-id] [--verbose] [--json]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" *)
---

Use the Bash tool to run `node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" result` with the arguments below as separate shell words, quoting each value literally.
$ARGUMENTS
