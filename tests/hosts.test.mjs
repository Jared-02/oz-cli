import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { adoptSession, approvalRule, sessionVariables } from "../plugins/oz/scripts/hosts.mjs";

const bin = fileURLToPath(new URL("../plugins/oz/bin/oz", import.meta.url));

const inherited = { OZ_HOST: "claude", OZ_HOST_SESSION_ID: "outer", OZ_TRANSCRIPT_PATH: "transcript" };

for (const [host, [main, child]] of [
  ["agy", ["ANTIGRAVITY_ROOT_CONVERSATION_ID", "ANTIGRAVITY_CONVERSATION_ID"]],
  ["codex", ["CODEX_SESSION_ID", "CODEX_THREAD_ID"]]
]) {
  test(`${host} provides its main session, or the current one without it`, () => {
    for (const [variables, sessionId] of [
      [{ [main]: "main", [child]: "child" }, "main"],
      [{ [child]: "child" }, "child"],
      [{ [main]: "", [child]: "child" }, "child"]
    ]) {
      const env = { KEPT: "1", OZ_DEPTH: "1", ...inherited, ...variables };
      assert.equal(adoptSession(env), host);
      assert.deepEqual(env, { KEPT: "1", OZ_DEPTH: "1", OZ_HOST: host, OZ_HOST_SESSION_ID: sessionId });
    }
  });
}

test("without a host's own variables the exported session stays", () => {
  for (const variables of [{}, Object.fromEntries(sessionVariables.map(name => [name, ""]))]) {
    const env = { ...inherited, ...variables };
    assert.equal(adoptSession(env), null);
    assert.deepEqual(env, inherited);
  }
});

test("variables of two hosts leave no session, not even an inherited one", () => {
  const env = { ...inherited, ANTIGRAVITY_CONVERSATION_ID: "one", CODEX_THREAD_ID: "two" };
  assert.equal(adoptSession(env), null);
  assert.deepEqual(env, {});
});

test("setup in agy and Codex prints a rule for the path oz runs from, allowing four commands", { skip: process.platform === "win32" }, () => {
  const fake = makeTempDir();
  const home = makeTempDir();
  installFakeCodex(fake);
  const setup = (variables, ...args) => {
    const env = { ...buildEnv(fake), OZ_HOME: makeTempDir(), HOME: home, CODEX_HOME: path.join(home, "codex"), ...variables };
    const result = run(bin, ["setup", "--target", "codex", ...args], { env, timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trimEnd();
  };
  const plain = setup({});
  assert.equal(setup(inherited), plain);
  assert.equal(setup({ CODEX_SESSION_ID: "one", ANTIGRAVITY_CONVERSATION_ID: "two" }), plain);

  const codex = setup({ CODEX_THREAD_ID: "one" });
  assert.ok(codex.startsWith(plain + "\n\n"));
  const [, where, ...rules] = codex.slice(plain.length + 2).split("\n");
  assert.ok(where.includes(path.join(home, "codex", "rules", "oz.rules")));
  assert.deepEqual(rules, [`prefix_rule(pattern = ["${bin}", ["sessions","status","result","cancel"]], decision = "allow")`]);

  const agy = setup({ ANTIGRAVITY_CONVERSATION_ID: "one" });
  assert.ok(agy.startsWith(plain + "\n\n"));
  assert.ok(agy.includes(path.join(home, ".gemini", "antigravity-cli", "settings.json")));
  assert.deepEqual(JSON.parse(agy.slice(agy.indexOf("\n{"))), {
    permissions: { allow: ["sessions", "status", "result", "cancel"].map(name => `command(${bin} ${name})`) }
  });

  for (const name of ["CODEX_THREAD_ID", "ANTIGRAVITY_CONVERSATION_ID"]) {
    assert.deepEqual(JSON.parse(setup({ [name]: "one" }, "--json")), JSON.parse(setup({}, "--json")));
  }
});

test("no approval rule on Windows or outside agy and Codex", () => {
  for (const id of ["agy", "codex"]) {
    assert.ok(approvalRule(id, bin, "linux"));
    assert.equal(approvalRule(id, bin, "win32"), null);
  }
  for (const id of [null, "claude"]) assert.equal(approvalRule(id, bin, "linux"), null);
});
