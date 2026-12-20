export function summary(text) {
  return text.trim().replace(/\s+/g, " ").slice(0, 120);
}

export function sessionRow(job) {
  const { id, target, status, updatedAt, summary, remoteSessionId, failureKind } = job;
  return { jobId: id, target, status, updatedAt, summary, remoteSessionId, failureKind };
}

export function describe(job) {
  const { phase, resumeCommand, mode, network, model, effort, errorMessage, logFile } = job;
  return { ...sessionRow(job), phase, resumeCommand, mode, network, model, effort, errorMessage, logFile };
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
  lines.push(`- Mode: ${job.mode} (network: ${job.network}) | Model: ${job.model ?? "inherited"} | Effort: ${job.effort ?? "inherited"}`);
  if (job.resumeCommand) lines.push(`- Session: ${job.remoteSessionId} (Resume natively: \`${job.resumeCommand}\`)`);
  if (job.touchedFiles.length) lines.push(`- Touched files: ${job.touchedFiles.join(", ")}`);
  for (const denial of job.denials) {
    const fields = [denial.status, denial.action, denial.riskLevel, denial.userAuthorization, denial.rationale];
    lines.push(`- Approval denial: ${fields.filter(Boolean).join(" | ")}`);
  }
  for (const question of job.pendingQuestions) {
    lines.push(`- Pending question (${question.delivery}): ${[question.header, question.question].filter(Boolean).join(" — ")}`);
    for (const option of question.options ?? []) {
      lines.push(`  - ${[option.label, option.description].filter(Boolean).join(" — ")}`);
    }
  }
  for (const note of job.output?.notes ?? []) lines.push(`- Note: ${note}`);
  lines.push(`- Log: ${job.logFile}`);
  if (job.output) lines.push("", "## Output", job.output.finalMessage);
  return lines.join("\n");
}
