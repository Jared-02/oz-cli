#!/usr/bin/env node
// Modified for oz.
import fs from "node:fs";
import { safeReadFile } from "./lib/fs.mjs";
import { bashPath } from "./lib/process.mjs";
import { registry } from "./core/registry.mjs";
import { active, listJobs } from "./core/store.mjs";
import { cancel } from "./core/jobs.mjs";
import { sessionVariables } from "./hosts.mjs";

const input = JSON.parse(fs.readFileSync(0, "utf8"));
const event = process.argv[2] ?? input.hook_event_name;
const sessionId = input.session_id ?? process.env.OZ_HOST_SESSION_ID;

function quote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

if (event === "SessionStart" && process.env.CLAUDE_ENV_FILE) {
  // Left over when Claude Code was started inside another host.
  const lines = ["unset " + sessionVariables.join(" "), "export OZ_HOST=claude"];
  if (sessionId) lines.push("export OZ_HOST_SESSION_ID=" + quote(sessionId));
  if (input.transcript_path) lines.push("export OZ_TRANSCRIPT_PATH=" + quote(input.transcript_path));
  lines.push('export PATH=' + quote(bashPath(process.env.CLAUDE_PLUGIN_ROOT) + "/bin") + ':"$PATH"');
  // SessionStart fires repeatedly in one session, and Bash runs this file
  // before every command. Replace our own block and leave the rest alone.
  const file = process.env.CLAUDE_ENV_FILE;
  const current = safeReadFile(file);
  const others = current.replace(/# >>> oz >>>\n[\s\S]*?\n# <<< oz <<<\n/g, "");
  if (others !== current) fs.writeFileSync(file, others);
  const separator = others && !others.endsWith("\n") ? "\n" : "";
  fs.appendFileSync(file, separator + ["# >>> oz >>>", ...lines, "# <<< oz <<<", ""].join("\n"));
} else if (event === "SessionEnd" && sessionId && !["clear", "resume"].includes(input.reason)) {
  // After /clear or /resume the user is still here, so their jobs keep running.
  // SessionEnd hooks share 1.5 s. Allow one second for all cancellations,
  // including escalation and adapter fallback. Orphan detection covers
  // owners that exit after the deadline without recording a result.
  setTimeout(() => process.exit(0), 1000).unref();
  const jobs = listJobs().filter(job => active(job) && job.hostSessionId === sessionId);
  await Promise.all(jobs.map(job => cancel(job, registry.find(entry => entry.id === job.target), 500)));
}
