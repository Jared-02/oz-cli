import { truncate } from "../lib/text.mjs";

export function summary(text) {
  return truncate(text.trim().replace(/\s+/g, " "), 120);
}

// Records from before the effective fields existed count as unknown.
function setting(requested, effective) {
  if (effective == null) return requested ?? "inherited";
  if (requested === null) return `${effective} (inherited)`;
  return effective === requested ? effective : `${effective} (requested ${requested})`;
}

export function sessionRow(job) {
  const { id, target, status, updatedAt, summary, remoteSessionId, failureKind } = job;
  return { jobId: id, target, status, updatedAt, summary, remoteSessionId, failureKind };
}

export function describe(job) {
  const { phase, resumeCommand, mode, network, model, effort, errorMessage, logFile } = job;
  const { effectiveModel = null, effectiveEffort = null } = job;
  return { ...sessionRow(job), phase, resumeCommand, mode, network, model, effectiveModel, effort, effectiveEffort,
    errorMessage, logFile };
}

export function sessionLine(job) {
  return [job.id, job.target, job.status, job.updatedAt, job.summary].join(" | ");
}

export function statusLine(job) {
  const detail = job.failureKind ?? (job.phase !== job.status ? job.phase : null);
  return [sessionLine(job), detail, job.logFile].filter(Boolean).join(" | ");
}

export function render(job) {
  const lines = [
    `# Oz Result (${job.target} | ${job.id})`,
    `- Status: ${job.status}${job.phase && job.phase !== job.status ? " (" + job.phase + ")" : ""}`
  ];
  if (job.failureKind) lines.push(`- Failure: ${job.failureKind}`);
  if (job.errorMessage) lines.push(`- Error: ${job.errorMessage}`);
  lines.push(`- Mode: ${job.mode} (network: ${job.network}) | Model: ${setting(job.model, job.effectiveModel)} | Effort: ${setting(job.effort, job.effectiveEffort)}`);
  if (job.resumeCommand) lines.push(`- Session: ${job.remoteSessionId} (Resume natively: \`${job.resumeCommand}\`)`);
  if (job.touchedFiles.length) lines.push(`- Touched files: ${job.touchedFiles.join(", ")}`);
  for (const denial of job.denials) {
    const fields = [denial.status, denial.action, denial.riskLevel, denial.userAuthorization, denial.rationale];
    lines.push(`- Approval denial: ${fields.filter(Boolean).join(" | ")}`);
  }
  for (const question of job.pendingQuestions) {
    const kind = question.delivery + (question.isMultiSelect ? ", multi-select" : "");
    lines.push(`- Pending question (${kind}): ${[question.header, question.question].filter(Boolean).join(" — ")}`);
    for (const option of question.options ?? []) {
      lines.push(`  - ${[option.label, option.description].filter(Boolean).join(" — ")}`);
    }
  }
  for (const note of job.output?.notes ?? []) lines.push(`- Note: ${note}`);
  lines.push(`- Log: ${job.logFile}`);
  if (job.output) lines.push("", "## Output", job.output.finalMessage);
  return lines.join("\n");
}
