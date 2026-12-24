/**
 * Hosts that put their session ID in the environment of every command, main session
 * first, so that a job started by a subagent is listed there. Claude Code does not:
 * its SessionStart hook exports OZ_HOST* instead.
 */
const hosts = [
  { id: "agy", session: ["ANTIGRAVITY_ROOT_CONVERSATION_ID", "ANTIGRAVITY_CONVERSATION_ID"] },
  { id: "codex", session: ["CODEX_SESSION_ID", "CODEX_THREAD_ID"] }
];

export const sessionVariables = hosts.flatMap(({ session }) => session);

/**
 * Moves the calling host's session into the OZ_HOST* variables that Core reads.
 * Returns the host's ID, or null when no host above is identified as the caller.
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
