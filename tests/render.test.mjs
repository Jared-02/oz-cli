// Modified for oz.
import test from "node:test";
import assert from "node:assert/strict";
import { main } from "../plugins/oz/scripts/core/cli.mjs";
import { readJob } from "../plugins/oz/scripts/core/store.mjs";
import { makeTempDir } from "./helpers.mjs";
import { stub } from "./stub.mjs";

test("progress and callbacks persist before completion and render alongside the verbatim answer", async () => {
  process.env.OZ_HOME = makeTempDir();
  process.env.XDG_CONFIG_HOME = process.env.APPDATA = makeTempDir();
  const timestamp = new Date().toISOString();
  const denial = {
    reviewId: "r", status: "denied", action: "write", riskLevel: "high", userAuthorization: "low",
    rationale: "Specific reason", raw: { extra: 2 }, timestamp
  };
  const question = {
    id: "q", delivery: "sync", header: "Destination", question: "Where?", isBlocking: true,
    options: [{ label: "Here", description: "workspace" }], timestamp
  };
  const finalMessage = "Raw answer\n\nWith newlines\n";
  let snapshot;
  const adapter = {
    ...stub,
    async runTask(request, callbacks) {
      const result = await stub.runTask(request, callbacks);
      callbacks.onDenial(denial);
      callbacks.onQuestion(question);
      snapshot = readJob(request.jobId);
      return { ...result, status: "failed", errorMessage: "Original error", failureKind: "other",
        finalMessage, notes: ["network unchanged"] };
    }
  };
  const result = await main(["run", "--target", "stub", "--cwd", makeTempDir(), "do it"], [adapter]);
  assert.equal(snapshot.phase, "checking");
  assert.equal(snapshot.status, "running");
  assert.deepEqual(snapshot.denials, [denial]);
  assert.deepEqual(snapshot.pendingQuestions, [question]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.data.denials[0].rationale, denial.rationale);
  assert.equal(result.data.denials[0].raw, undefined);
  const verbose = await main(["result", snapshot.id, "--verbose"], [adapter]);
  assert.deepEqual(verbose.data.denials, result.data.denials);
  assert.deepEqual(verbose.data.notes, ["network unchanged"]);
  assert.equal(result.data.finalMessage, finalMessage);
  assert.ok(result.text.endsWith(finalMessage));
  for (const value of ["Original error", "Specific reason", "write", "high", "low", "Where?", "Here",
    "workspace", "stub reopen", "one.js", "network unchanged", snapshot.logFile]) {
    assert.ok(result.text.includes(value), value);
  }
  assert.doesNotMatch(result.text, /log-only detail/);
  assert.equal(readJob(snapshot.id).output.rendered, result.text);
});
