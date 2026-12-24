// Modified for oz.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

for (const key of Object.keys(process.env)) {
  if (/^(?:OZ|CLAUDE|ANTIGRAVITY|CODEX_(?:COMPANION|SESSION|THREAD))_/i.test(key)) {
    delete process.env[key];
  }
}

// Keep test files and the temporary directories of child processes together.
const suiteDir = fs.mkdtempSync(path.join(os.tmpdir(), "oz-"));
process.env.TMPDIR = process.env.TEMP = process.env.TMP = suiteDir;
process.once("exit", () => fs.rmSync(suiteDir, { recursive: true, force: true }));

export function makeTempDir(prefix = "codex-plugin-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeExecutable(filePath, source) {
  fs.writeFileSync(filePath, source, { encoding: "utf8", mode: 0o755 });
}

export function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    timeout: options.timeout,
    // oz treats SIGTERM as a request to cancel, which a stuck run never finishes.
    killSignal: "SIGKILL",
    shell: options.shell ?? (process.platform === "win32" && !path.isAbsolute(command)),
    windowsHide: true
  });
}

export function initGitRepo(cwd) {
  run("git", ["init", "-b", "main"], { cwd });
  run("git", ["config", "user.name", "Codex Plugin Tests"], { cwd });
  run("git", ["config", "user.email", "tests@example.com"], { cwd });
  run("git", ["config", "commit.gpgsign", "false"], { cwd });
  run("git", ["config", "tag.gpgsign", "false"], { cwd });
}
