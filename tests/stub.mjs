import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { main } from "../plugins/oz/scripts/core/cli.mjs";

/** @type {import("../plugins/oz/scripts/core/contract").TargetAdapter} */
export const stub = {
  id: "stub",
  displayName: "Test adapter",
  async checkAvailability() { return { available: true, detail: "installed" }; },
  async checkAuth() { return { authenticated: true, detail: "authenticated" }; },
  formatResumeCommand(id) { return "stub reopen " + id; },
  async cancel() { return { cancelled: true, detail: "fallback called" }; },
  async runTask(request, callbacks) {
    const remoteSessionId = request.resumeRemoteSessionId ?? randomUUID();
    const remoteTurnId = randomUUID();
    callbacks.onRemoteSession({ remoteSessionId, remoteTurnId: null });
    callbacks.onRemoteSession({ remoteSessionId, remoteTurnId });
    callbacks.onProgress({ phase: "checking", message: "Checking files" });
    callbacks.onLog("command", "log-only detail");
    if (request.prompt === "ignore abort") await sleep(10000);
    if (request.prompt === "hold") {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 10000);
        request.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
    if (request.prompt === "overlap") await sleep(200);
    return {
      status: request.signal.aborted ? "cancelled" : "completed",
      remoteSessionId, remoteTurnId, ephemeral: false,
      finalMessage: request.outputSchema ? "Review finished" : "Task finished",
      touchedFiles: ["one.js"], failureKind: null, errorMessage: null, notes: []
    };
  }
};

// Child processes wait at the same barrier before calling the injected CLI.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.send("ready");
  await once(process, "message");
  process.disconnect();
  const result = await main(process.argv.slice(2), [stub]);
  console.log(JSON.stringify(result.data));
  process.exitCode = result.exitCode;
}
