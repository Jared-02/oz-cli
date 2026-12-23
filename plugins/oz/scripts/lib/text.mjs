// Counts code points, so a cut never leaves half a surrogate pair. The Codex
// app-server never replies to a request that contains one.
export function truncate(text, limit) {
  return Array.from(text).slice(0, limit).join("");
}

/** Every target gets this when it waits for a reply during the turn. The question itself is in the job's result. */
export const deferredAnswer = "The delegating agent cannot answer synchronously. The question has been passed on and will be answered after this turn.";
