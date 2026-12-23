import { spawnCommand } from "../../lib/process.mjs";

// Prints the settings without a model call. For a user who has turned slash
// commands off, agy would otherwise send "/config" to the model as a prompt.
const ARGS = ["-p", "/config", "--output-format", "json", "--settings", '{"disableSlashCommands":false}'];

/** Asks agy for the settings in effect, which `agy acp` does not apply to its sessions. */
export class SettingsQuery {
  /** @param {{ cwd: string, env: Record<string, string> }} options */
  constructor({ cwd, env }) {
    this.stopped = false;
    let stdout = "";
    let stderr = "";
    // A shell on Windows would rewrite the JSON argument.
    this.proc = spawnCommand("agy", ARGS, { cwd, env, stdio: ["ignore", "pipe", "pipe"], shell: false });
    // First, because Node may report a failed start without having created the pipes.
    this.closed = new Promise(resolve => {
      this.proc.on("error", error => { stderr += error.message; resolve(); });
      this.proc.on("close", resolve);
    });
    this.proc.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    this.proc.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    /**
     * Never rejects, since the query can fail long before the session is ready for its result.
     * @type {Promise<{ config?: Record<string, any>, error?: Error }>}
     */
    this.outcome = new Promise(resolve => {
      void this.closed.then(() => { if (!this.stopped) resolve(read(stdout, stderr)); });
    });
  }

  /** The outcome then stays open. Whoever stops the query is ending the task for another reason. */
  stop() {
    this.stopped = true;
    // agy 1.6.2 takes 2 to 3 seconds to act on SIGTERM, and a query has nothing to save.
    this.proc.kill("SIGKILL");
  }
}

function read(stdout, stderr) {
  let config;
  try {
    // agy also reports SUCCESS, and exits with 0, when it answered a prompt instead.
    config = JSON.parse(stdout).command?.data?.config;
  } catch { /* Not JSON. The error below quotes it. */ }
  if (config) return { config };
  return { error: new Error(["agy did not report its settings.", stderr.trim(), stdout.trim()].filter(Boolean).join("\n")) };
}
