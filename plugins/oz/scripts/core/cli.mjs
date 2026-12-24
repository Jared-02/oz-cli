import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../lib/args.mjs";
import { readJsonFile, readStdinIfPiped } from "../lib/fs.mjs";
import { collectReviewContext, resolveReviewTarget } from "../lib/git.mjs";
import { loadPromptTemplate, interpolateTemplate } from "../lib/prompts.mjs";
import { resolveWorkspaceRoot } from "../lib/workspace.mjs";
import { configFor, settings } from "./config.mjs";
import { active, checkHome, eventsFile, inScope, JOB_ID, listJobs, readJob } from "./store.mjs";
import { background, cancel, checkOrphan, newJob, runJob } from "./jobs.mjs";
import { describe, render, sessionLine, sessionRow, statusLine, summary } from "./render.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const usage = `oz run --target <name> [--resume <job-id|uuid> | --resume-last | --fresh] [--prompt-file <path>] [--add-dir <path>]... [prompt]
oz review --target <name> [--adversarial] [--scope auto|working-tree|branch] [--base <ref>] [focus]
  Run and review options: --mode <mode> --network on|off --model <id> --effort <level> --background
oz sessions [--target <name>] [--limit <n>] [--all]
oz status [job-id] [--all] [--limit <n>] [--wait] [--timeout-ms <ms>]
oz result [job-id] [--verbose]
oz cancel [job-id]
oz setup [--target <name>]
oz transfer --target <name> [--source <path>]
Common options: --cwd <path> --host-session <id> --json`;

const delegation = ["target", "mode", "network", "model", "effort"];
const commands = {
  run: { values: [...delegation, "resume", "prompt-file"], flags: ["resume-last", "fresh", "background"] },
  review: { values: [...delegation, "base", "scope"], flags: ["adversarial", "background"] },
  sessions: { values: ["target", "limit"], flags: ["all"] },
  status: { values: ["timeout-ms", "limit"], flags: ["all", "wait"] },
  result: { flags: ["verbose"] },
  cancel: {},
  setup: { values: ["target"] },
  transfer: { values: ["target", "source"] }
};

function resolveResume(options, target, scope) {
  const id = options.resume;
  if ([id, options["resume-last"], options.fresh].filter(Boolean).length > 1) {
    throw new Error("--resume, --resume-last and --fresh are mutually exclusive.");
  }
  if (!id && !options["resume-last"]) return {};
  if (id && !JOB_ID.test(id) && !UUID.test(id)) throw new Error("--resume requires a job ID or UUID.");
  const jobs = listJobs().filter(job => job.target === target);
  let remoteSessionId;
  if (!id) {
    remoteSessionId = jobs.find(job => scope(job) && job.remoteSessionId && !job.ephemeral)?.remoteSessionId;
  } else if (JOB_ID.test(id)) {
    const job = jobs.find(job => job.id === id);
    if (job && !job.ephemeral) remoteSessionId = job.remoteSessionId;
  } else {
    remoteSessionId = id.toLowerCase();
  }
  if (!remoteSessionId) throw new Error(`No resumable session for ${target}${id ? " in " + id : ""}.`);
  const previous = jobs.find(job => job.remoteSessionId === remoteSessionId);
  if (previous?.ephemeral) throw new Error(`Session ${remoteSessionId} is ephemeral.`);
  return { remoteSessionId, previous };
}

function reviewInput(adapter, options, cwd, focusText) {
  if (!options.adversarial && !adapter.runReview) {
    throw new Error(`${adapter.id} has no native review. Use --adversarial.`);
  }
  const target = resolveReviewTarget(cwd, options);
  if (!options.adversarial) {
    return {
      target: target.mode === "branch" ? { scope: "branch", baseRef: target.baseRef } : { scope: "working-tree" },
      focusText: focusText || null
    };
  }
  const context = collectReviewContext(cwd, target);
  return {
    prompt: interpolateTemplate(loadPromptTemplate(root, "adversarial-review"), {
      TARGET_LABEL: target.label,
      USER_FOCUS: focusText,
      REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
      REVIEW_INPUT: context.content
    }),
    outputSchema: readJsonFile(path.join(root, "schemas", "review-output.schema.json")),
    resumeRemoteSessionId: null
  };
}

function output(job, verbose = false) {
  const { pendingQuestions, touchedFiles } = job;
  const denials = job.denials.map(({ raw, ...fields }) => fields);
  const data = { ...describe(job), denials, pendingQuestions, touchedFiles, finalMessage: job.output?.finalMessage,
    notes: job.output?.notes };
  let text = job.output?.rendered ?? render(job);
  if (verbose) {
    const log = fs.readFileSync(job.logFile, "utf8");
    const events = eventsFile(job.logFile);
    Object.assign(data, { log, eventsFile: events });
    text += "\n\n## Log\nEvents: " + events + "\n" + log;
  }
  return { data, text, exitCode: job.status === "failed" ? 1 : 0 };
}

/**
 * @param {string[]} argv
 * @param {import("./contract").TargetAdapter[]} registry
 */
export async function main([command, ...args], registry) {
  if (!command || command === "--help" || command === "help") return { text: usage };
  function find(id) {
    if (!id) throw new Error("--target is required.");
    const adapter = registry.find(entry => entry.id === id);
    if (!adapter) throw new Error(`Unknown target: ${id}`);
    return adapter;
  }
  if (command === "worker") {
    for await (const _ of process.stdin) { /* Wait for the launcher to close the pipe. */ }
    const job = readJob(args[0]);
    if (job.pid !== process.pid || job.status !== "queued") throw new Error("Worker does not own this job.");
    await runJob(job, find(job.target));
    return {};
  }

  if (!Object.hasOwn(commands, command)) throw new Error(`Unknown command: ${command}`);
  const { values = [], flags = [] } = commands[command];
  const { options, positionals } = parseArgs(args, {
    valueOptions: ["cwd", "host-session", ...values],
    repeatable: command === "run" ? ["add-dir"] : [],
    booleanOptions: ["json", ...flags]
  });
  checkHome();
  const hostSessionId = options["host-session"] ?? (process.env.OZ_HOST_SESSION_ID || null);
  let cwd = path.resolve(options.cwd ?? ".");
  let workspaceRoot = resolveWorkspaceRoot(cwd);
  const scope = job => inScope(job, hostSessionId, workspaceRoot);
  const target = options.target;
  const text = positionals.join(" ");

  if (command === "run" || command === "review") {
    const adapter = find(target);
    const review = command === "review";
    const { remoteSessionId, previous } = resolveResume(options, target, scope);
    if (previous && !options.cwd) ({ cwd, workspaceRoot } = previous);
    const config = configFor(workspaceRoot, target);
    const depth = Number(process.env.OZ_DEPTH ?? 0);
    if (!Number.isSafeInteger(depth) || depth < 0) throw new Error("Invalid OZ_DEPTH.");
    if (depth >= config.maxDepth) {
      const errorMessage = `Delegation depth ${depth} reached the limit of ${config.maxDepth}.`;
      return { data: { failureKind: "depth_limit", errorMessage }, text: "depth_limit: " + errorMessage, exitCode: 1 };
    }
    const resolved = settings(options, config, previous, cwd, review);
    const unsupported = adapter.unsupportedModes?.[review ? "readonly" : resolved.mode];
    if (unsupported) throw new Error(`${target} does not support ${review ? "reviews" : resolved.mode + " mode"}. ${unsupported}`);
    if (adapter.controlsNetwork === false) resolved.network = "native";
    const request = { cwd, workspaceRoot, ...resolved, depth: depth + 1 };
    let title;
    if (review) {
      const input = reviewInput(adapter, options, cwd, text);
      if (input.target) {
        delete request.addDirs;
        request.network = options.network ?? "native";
      }
      Object.assign(request, input);
      title = summary([options.adversarial ? "Adversarial review" : "Review", text].join(" "));
    } else {
      const prompt = options["prompt-file"] ? fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8")
        : text || readStdinIfPiped();
      if (!prompt) throw new Error("Provide a prompt, --prompt-file or stdin.");
      Object.assign(request, { prompt, outputSchema: null, resumeRemoteSessionId: remoteSessionId ?? null });
      title = summary(prompt);
    }
    const job = newJob({ hostSessionId, target, jobClass: review ? "review" : "task", request, retention: config.retention, title });
    return output(options.background ? await background(job) : await runJob(job, adapter));
  }

  if (command === "setup") {
    const data = await Promise.all((target ? [find(target)] : registry).map(async adapter => {
      const availability = await adapter.checkAvailability(cwd);
      const auth = availability.available ? await adapter.checkAuth(cwd) : null;
      return { target: adapter.id, ...availability, auth };
    }));
    return {
      data,
      text: data.map(row => [
        [row.target, row.detail, row.auth?.detail].filter(Boolean).join(" | "),
        ...Object.entries(row.auth?.config ?? {}).map(([key, { value, source }]) => {
          const line = "- " + key + " = " + JSON.stringify(value);
          if (source == null) return line;
          return line + " from " + (find(row.target).formatConfigSource?.(source) ?? JSON.stringify(source));
        })
      ].join("\n")).join("\n"),
      exitCode: data.some(row => row.auth?.authenticated) ? 0 : 1
    };
  }
  if (command === "transfer") {
    const adapter = find(target);
    if (!adapter.importHostSession) throw new Error(`${target} does not support session transfer.`);
    const sourcePath = options.source ?? process.env.OZ_TRANSCRIPT_PATH;
    if (!sourcePath) throw new Error("Provide --source or set OZ_TRANSCRIPT_PATH.");
    const data = await adapter.importHostSession({ cwd, sourcePath });
    return { data, text: `Session: ${data.remoteSessionId}\nResume: ${data.resumeCommand}` };
  }

  if (target) find(target);
  // Undefined when another host's newer oz started the job on a target unknown here.
  const adapterOf = job => registry.find(entry => entry.id === job.target);
  const [id] = positionals;
  if (!id || command === "sessions") {
    if (options.wait) throw new Error("--wait requires a job ID.");
    const jobs = listJobs().filter(job => (options.all || scope(job)) && (!target || job.target === target));
    if (command === "sessions" || command === "status") {
      const rows = jobs.map(checkOrphan);
      if (command === "status") rows.sort((a, b) => Number(active(b)) - Number(active(a)));
      const visible = rows.slice(0, Number(options.limit ?? 10));
      return {
        data: visible.map(command === "sessions" ? sessionRow : describe),
        text: visible.map(command === "sessions" ? sessionLine : statusLine).join("\n")
      };
    }
    const job = command === "cancel" ? jobs.find(active) : jobs.map(checkOrphan).find(job => !active(job));
    if (!job) throw new Error(`No ${command === "cancel" ? "active" : "finished"} job in this session.`);
    if (command === "cancel" && jobs.filter(active).length > 1) throw new Error("Multiple jobs are active. Specify a job ID.");
    return output(command === "cancel" ? await cancel(job, adapterOf(job)) : job, options.verbose);
  }
  let job = readJob(id);
  if (command === "cancel") return output(await cancel(job, adapterOf(job)));
  job = checkOrphan(job);
  if (options.wait) {
    const deadline = Date.now() + Number(options["timeout-ms"] ?? 240000);
    while (active(job) && Date.now() < deadline) {
      await sleep(Math.min(100, deadline - Date.now()));
      job = checkOrphan(readJob(id));
    }
  }
  const result = output(job, options.verbose);
  if (options.wait && active(job)) {
    Object.assign(result.data, { waitTimedOut: true });
    result.text += "\n- Wait timed out.";
  }
  return result;
}
