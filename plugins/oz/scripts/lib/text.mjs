// Counts code points, so a cut never leaves half a surrogate pair. The Codex
// app-server never replies to a request that contains one.
export function truncate(text, limit) {
  return Array.from(text).slice(0, limit).join("");
}
