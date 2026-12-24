import test from "node:test";
import assert from "node:assert/strict";

import "./helpers.mjs";
import { adoptSession, sessionVariables } from "../plugins/oz/scripts/hosts.mjs";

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
