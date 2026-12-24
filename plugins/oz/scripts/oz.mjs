import { main } from "./core/cli.mjs";
import { registry } from "./core/registry.mjs";
import { adoptSession } from "./hosts.mjs";

adoptSession(process.env);
const argv = process.argv.slice(2);
const json = argv.slice(0, argv.includes("--") ? argv.indexOf("--") : argv.length).includes("--json");
try {
  const result = await main(argv, registry);
  if (result.text !== undefined) console.log(json ? JSON.stringify(result.data) : result.text);
  process.exitCode = result.exitCode ?? 0;
} catch (error) {
  if (json) console.log(JSON.stringify({ errorMessage: error.message }));
  else console.error(error.message);
  process.exitCode = 1;
}
