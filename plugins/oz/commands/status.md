---
description: Check active and recent jobs or wait for a job
argument-hint: "[job-id] [--all] [--wait] [--timeout-ms <ms>] [--json]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" *)
---

Use the Bash tool to run `node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" status` with the arguments below as separate shell words, quoting each value literally.
$ARGUMENTS
