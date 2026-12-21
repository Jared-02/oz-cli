---
description: Import a Claude Code transcript into a resumable Codex session
argument-hint: "[--source <claude-jsonl>] [--json]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" *)
---

Use the Bash tool to run `node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs" transfer --target codex` with the arguments below as separate shell words, quoting each value literally.
$ARGUMENTS
