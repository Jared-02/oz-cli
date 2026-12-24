// Modified for oz.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { registry } from "../plugins/oz/scripts/core/registry.mjs";
import { hosts } from "../plugins/oz/scripts/hosts.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const plugin = path.join(root, "plugins", "oz");
const entry = 'node "${CLAUDE_PLUGIN_ROOT}/scripts/oz.mjs"';
const commands = {
  agy: "run --target agy",
  cancel: "cancel",
  codex: "run --target codex",
  result: "result",
  review: "review --target codex",
  sessions: "sessions",
  setup: "setup",
  status: "status",
  transfer: "transfer --target codex"
};

function prompt(file) {
  const source = fs.readFileSync(path.join(plugin, file), "utf8");
  assert.doesNotMatch(source, /AskUserQuestion|codex-companion/i);
  const [, header, body] = source.match(/^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]*)$/);
  const fields = Object.fromEntries(header.split(/\r?\n/).map(line => line.split(/: (.*)/, 2)));
  return { fields, body };
}

test("only the nine oz commands are exposed", () => {
  const files = fs.readdirSync(path.join(plugin, "commands")).sort();
  assert.deepEqual(files, Object.keys(commands).map(name => name + ".md"));
});

for (const [name, invocation] of Object.entries(commands)) {
  test("/oz:" + name + " requires user invocation and grants only the oz entry point and the notes it points to", () => {
    const { fields, body } = prompt("commands/" + name + ".md");
    assert.equal(fields["disable-model-invocation"], "true");
    assert.ok(fields["argument-hint"]);
    const notes = body.includes("`references/`") ? ", Read(/${CLAUDE_PLUGIN_ROOT}/skills/oz/references/*)" : "";
    assert.equal(fields["allowed-tools"], "Bash(" + entry + " *)" + notes);
    assert.ok(body.includes(entry + " " + invocation));
    assert.match(body, /\$ARGUMENTS\b/);
    assert.doesNotMatch(body, /!`/);
  });
}

const hostVariable = /\bOZ_(HOST|TRANSCRIPT)|CLAUDE_|ANTIGRAVITY_|CODEX_/;

test("oz skill is host-neutral, hidden from the menu and fits the skill listing", () => {
  const { fields, body } = prompt("skills/oz/SKILL.md");
  assert.equal(fields.name, "oz");
  assert.equal(fields["user-invocable"], "false");
  // Claude Code asks before it reads files next to an installed skill.
  assert.equal(fields["allowed-tools"], "Bash(oz *), Read(/${CLAUDE_SKILL_DIR}/references/*)");
  assert.ok(fields.description);
  assert.ok((fields.description + (fields.when_to_use ?? "")).length <= 1536);
  for (const pattern of [/\/oz:/, hostVariable]) assert.doesNotMatch(fields.description + body, pattern);
  // Only the section on calling oz tells the hosts apart.
  const [calling] = body.match(/^## Calling oz\r?\n[\s\S]*?(?=^## )/m);
  assert.match(calling, /Claude Code/);
  assert.doesNotMatch(body.replace(calling, ""), /Claude/);
});

test("every host and target has its own reference file, and target files name no host feature", () => {
  const dir = path.join(plugin, "skills/oz/references");
  const files = [
    ...["claude", ...hosts.map(({ id }) => id)].map(id => `host-${id}.md`),
    ...registry.map(({ id }) => `target-${id}.md`)
  ];
  assert.deepEqual(fs.readdirSync(dir).sort(), files.sort());
  for (const file of files.filter(name => name.startsWith("target-"))) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    assert.doesNotMatch(source, /\/oz:|Claude/, file);
    assert.doesNotMatch(source, hostVariable, file);
  }
});

test("only SessionStart and SessionEnd are registered", () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(plugin, "hooks/hooks.json"), "utf8"));
  assert.deepEqual(Object.keys(hooks).sort(), ["SessionEnd", "SessionStart"]);
  assert.ok(hooks.SessionEnd.every(group => group.hooks.every(hook => !("timeout" in hook))));
});

test("each host has a manifest of the same plugin and Codex loads no hooks", () => {
  const [claude, agy, codex] = [".claude-plugin", ".antigravity-plugin", ".codex-plugin"].map(dir =>
    JSON.parse(fs.readFileSync(path.join(plugin, dir, "plugin.json"), "utf8")));
  assert.equal(claude.name, "oz");
  assert.equal(claude.version, JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version);
  assert.deepEqual(agy, claude);
  // Without an empty hooks object Codex would load Claude Code's hooks/hooks.json.
  assert.deepEqual(codex, { ...claude, hooks: {} });
});

test("README names every oz command", () => {
  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  for (const name of Object.keys(commands)) assert.ok(readme.includes("/oz:" + name), name);
});
