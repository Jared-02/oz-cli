import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function readConfig(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}

export function configFor(workspaceRoot, target) {
  const base = process.platform === "win32" ? process.env.APPDATA
    : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const user = readConfig(path.join(base, "oz", "config.json"));
  const repo = readConfig(path.join(workspaceRoot, ".oz.json"));
  const retention = repo.retention ?? user.retention ?? 200;
  const maxDepth = Number(process.env.OZ_MAX_DEPTH ?? repo.maxDepth ?? user.maxDepth ?? 2);
  if (!Number.isSafeInteger(retention) || retention < 0) throw new Error("Invalid retention limit.");
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) throw new Error("Invalid maximum depth.");
  const defaults = user.targets?.[target];
  const local = repo.targets?.[target];
  if (local?.mode === "full") delete local.mode;
  return {
    ...defaults, ...local,
    aliases: { ...defaults?.aliases, ...local?.aliases },
    retention, maxDepth
  };
}

export function agentEnv(depth) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^OZ_(HOST|HOST_SESSION_ID|TRANSCRIPT_PATH|DEPTH)$/i.test(name)) delete env[name];
  }
  env.OZ_DEPTH = String(depth);
  return env;
}

export function settings(options, config, previous, cwd, review) {
  const defaults = previous ?? config;
  const mode = options.mode ?? (review && defaults.mode !== "native" ? "readonly" : defaults.mode ?? "auto");
  if (review && !["readonly", "native"].includes(mode)) throw new Error("Review mode must be readonly or native.");
  if (!["readonly", "native", "auto", "full"].includes(mode)) throw new Error(`Unknown mode: ${mode}`);
  const network = options.network ?? (previous ? undefined : config.network);
  if (network != null && !["on", "off"].includes(network)) {
    throw new Error(`Unknown network setting: ${network}`);
  }
  let model = defaults.model ?? null;
  if (options.model !== undefined) {
    model = Object.hasOwn(config.aliases, options.model) ? config.aliases[options.model] : options.model;
  }
  return {
    mode, model,
    network: network ?? (options.mode ? undefined : previous?.network) ?? (mode === "native" ? "native" : "on"),
    // The user's own setting. Null when network is a default or inherited by a resume.
    requestedNetwork: network ?? null,
    addDirs: options["add-dir"]?.map(dir => path.resolve(cwd, dir)) ?? previous?.addDirs ?? [],
    effort: options.effort ?? defaults.effort ?? null
  };
}
