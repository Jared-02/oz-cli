#!/usr/bin/env node
// Modified for oz.
import fs from "node:fs";
import { bashPath } from "./lib/process.mjs";
import { registry } from "./core/registry.mjs";
import { active, listJobs } from "./core/store.mjs";
import { cancel } from "./core/jobs.mjs";

const input = JSON.parse(fs.readFileSync(0, "utf8"));
const event = process.argv[2] ?? input.hook_event_name;
const sessionId = input.session_id ?? process.env.OZ_HOST_SESSION_ID;

function quote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

if (event === "SessionStart" && process.env.CLAUDE_ENV_FILE) {
  const lines = ["export OZ_HOST=claude"];
  if (sessionId) lines.push("export OZ_HOST_SESSION_ID=" + quote(sessionId));
  if (input.transcript_path) lines.push("export OZ_TRANSCRIPT_PATH=" + quote(input.transcript_path));
  lines.push('export PATH=' + quote(bashPath(process.env.CLAUDE_PLUGIN_ROOT) + "/bin") + ':"$PATH"');
  fs.appendFileSync(process.env.CLAUDE_ENV_FILE, lines.join("\n") + "\n");
} else if (event === "SessionEnd" && sessionId) {
  // All SessionEnd hooks share 1.5 s. Bound the whole cancellation path,
  // including escalation and any adapter fallback. Orphan detection handles
  // owners still shutting down at the deadline if they exit without a result.
  setTimeout(() => process.exit(0), 1000).unref();
  const jobs = listJobs().filter(job => active(job) && job.hostSessionId === sessionId);
  await Promise.all(jobs.map(job => cancel(job, registry.find(entry => entry.id === job.target), 500)));
}
