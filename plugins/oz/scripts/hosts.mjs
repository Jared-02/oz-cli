import os from "node:os";
import path from "node:path";

// These only read job records or stop a job. A rule for `run` could not exclude
// --mode full, --cwd or --add-dir, because rules match the start of a command.
const commands = ["sessions", "status", "result", "cancel"];

/**
 * Hosts that put their session ID in the environment of every command, main session
 * first, so that a job started by a subagent is listed there. Claude Code does not:
 * its SessionStart hook exports OZ_HOST* instead.
 */
export const hosts = [
  {
    id: "agy",
    session: ["ANTIGRAVITY_ROOT_CONVERSATION_ID", "ANTIGRAVITY_CONVERSATION_ID"],
    approval: oz => ({
      where: "Merge this into " + path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json"),
      rule: JSON.stringify({ permissions: { allow: commands.map(name => `command(${oz} ${name})`) } }, null, 2)
    })
  },
  {
    id: "codex",
    session: ["CODEX_SESSION_ID", "CODEX_THREAD_ID"],
    approval: oz => ({
      where: "Add this to " + path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "rules", "oz.rules") +
        " and restart Codex",
      rule: `prefix_rule(pattern = [${JSON.stringify(oz)}, ${JSON.stringify(commands)}], decision = "allow")`
    })
  }
];

export const sessionVariables = hosts.flatMap(({ session }) => session);

/**
 * Moves the calling host's session into the OZ_HOST* variables that Core reads.
 * Returns the host's ID, or null when none of the hosts above is known to be the caller.
 */
export function adoptSession(env) {
  const found = hosts.flatMap(({ id, session }) => {
    const sessionId = session.map(name => env[name]).find(Boolean);
    return sessionId ? [{ id, sessionId }] : [];
  });
  // An external agent that inherited these would file its jobs under this session.
  for (const name of sessionVariables) delete env[name];
  if (!found.length) return null;
  // Whatever was inherited describes a session further out.
  for (const name of ["OZ_HOST", "OZ_HOST_SESSION_ID", "OZ_TRANSCRIPT_PATH"]) delete env[name];
  // One of these hosts started by hand inside the other leaves both sets, and
  // nothing tells which is inner. Guessing could cancel the outer session's job.
  if (found.length > 1) return null;
  const [{ id, sessionId }] = found;
  Object.assign(env, { OZ_HOST: id, OZ_HOST_SESSION_ID: sessionId });
  return id;
}

/**
 * An allow rule for users who approve commands by hand. It names the full path,
 * because a rule for the bare name would also allow an `oz` file in the repository.
 * None on Windows: oz.cmd finds `node` in the current directory first, so the rule
 * would allow whatever node.cmd the workspace holds.
 */
export function approvalRule(hostId, oz, platform = process.platform) {
  const host = hosts.find(({ id }) => id === hostId);
  if (!host || platform === "win32") return null;
  const { where, rule } = host.approval(oz);
  return `Optional, for a user who approves commands by hand: a rule that allows oz ${commands.join(", ")}.\n${where}:\n${rule}`;
}
