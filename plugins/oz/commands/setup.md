---
description: Check CLI availability, login and inherited Codex settings
argument-hint: "[--target <name>] [--json]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" *)
---

Use the Bash tool to run `node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" setup` with the arguments below as separate shell words, quoting each value literally.
$ARGUMENTS
