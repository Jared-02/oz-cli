import { agy } from "../adapters/agy/agy.mjs";
import { codex } from "../adapters/codex/codex.mjs";

/** @type {import("./contract").TargetAdapter[]} */
export const registry = [codex, agy];
