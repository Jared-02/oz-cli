// Modified for oz.
export function parseArgs(argv, { valueOptions = [], booleanOptions = [], repeatable = [] } = {}) {
  const options = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const equal = token.indexOf("=");
    const key = token.slice(2, equal === -1 ? undefined : equal);
    const inline = equal === -1 ? undefined : token.slice(equal + 1);
    if (booleanOptions.includes(key)) {
      options[key] = inline !== "false";
    } else if (valueOptions.includes(key) || repeatable.includes(key)) {
      const value = inline ?? argv[++i];
      if (!value || (inline === undefined && value.startsWith("--"))) {
        throw new Error(`Missing value for --${key}`);
      }
      if (repeatable.includes(key)) (options[key] ??= []).push(value);
      else options[key] = value;
    } else {
      throw new Error(`Unknown option: --${key}`);
    }
  }
  return { options, positionals };
}
