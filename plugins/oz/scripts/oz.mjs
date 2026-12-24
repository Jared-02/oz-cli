import path from "node:path";
import { main } from "./core/cli.mjs";
import { registry } from "./core/registry.mjs";
import { adoptSession, approvalRule } from "./hosts.mjs";

const host = adoptSession(process.env);
const argv = process.argv.slice(2);
const json = argv.slice(0, argv.includes("--") ? argv.indexOf("--") : argv.length).includes("--json");
try {
  const result = await main(argv, registry);
  if (argv[0] === "setup") {
    // Unlike import.meta.url this keeps symlinks, so it is the path that commands use.
    const rule = approvalRule(host, path.resolve(process.argv[1], "../../bin/oz"));
    if (rule) result.text += "\n\n" + rule;
  }
  if (result.text !== undefined) console.log(json ? JSON.stringify(result.data) : result.text);
  process.exitCode = result.exitCode ?? 0;
} catch (error) {
  if (json) console.log(JSON.stringify({ errorMessage: error.message }));
  else console.error(error.message);
  process.exitCode = 1;
}
