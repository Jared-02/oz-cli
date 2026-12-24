# oz-cli

oz lets one coding agent hand work to another: today, Claude Code, Codex and Antigravity (`agy`) delegating to Codex or, in preview, to `agy`; later, any direction between the three. The user decides when to delegate. oz carries the request across, keeps each external session addressable so it can be resumed precisely, and brings back a compact result.

## Where the repository stands

This repository began as a copy of [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) at commit `db52e28` and has been rebuilt into oz. The plugin lives under `plugins/oz/`. Its CLI entry point, `scripts/oz.mjs`, runs the host-independent core in `scripts/core/` with the adapters in `scripts/adapters/`. Some files still come from `codex-plugin-cc`. Where existing code disagrees with the PRD, the PRD is the target.

## Where things are written down

Each fact has one home, so that a change means one edit. Link to it from elsewhere instead of repeating it.

| Home | Holds |
|---|---|
| `docs/prd.md` | What oz does and refuses to do, why, and the acceptance criteria |
| `docs/specs/core.md`, `codex-adapter.md`, `agy-adapter.md` | How it works now: mechanisms that span files, verified target behavior, trade-offs. Update them with the code |
| Other files in `docs/specs/` | One batch of work each. Left as they are once the work is done |
| `plugins/oz/scripts/core/contract.d.ts` | Job record fields and the adapter interface |
| `README.md` and `oz --help` | Flags, configuration and paths |

Mappings that the code already states plainly, such as error codes to failure kinds, stay in the code.

A sentence belongs in the PRD if it would survive a rewrite or a different target CLI, and changing it would need the user's agreement. That includes some small-looking rules, such as a repository's `.oz.json` being unable to select `full`. The PRD is meant to stay stable, because other sessions build against it. Read it before changing behavior, and say in your summary which acceptance criteria (§6) the change covers and which tests show it.

When the code has to depart from the PRD, say so and record the actual behavior in the relevant spec. If the PRD statement itself is wrong, propose a more general wording instead of adding detail, and edit it once the user agrees.

## Design principles that shape the code

PRD §2 states the principles. This section says what they mean for code, because some of them run against the instincts of a careful engineer.

**Bridge, not gate.** oz carries requests and results between agents faithfully and adds no judgment of its own. It does not inject behavioral instructions into the external agent's prompt (`--mode readonly` sets the sandbox and adds no "read-only" text; Codex's auto reviewer judges anything beyond the sandbox), does not validate values the target CLI validates itself (model IDs and effort levels pass through untouched, so new ones work on release day), and offers no per-action approval commands or allowlists. Denials, the external agent's questions and failure causes come back verbatim. `codex-plugin-cc` does several of the things this rules out, such as `VALID_REASONING_EFFORTS`, the hard-coded `approvalPolicy: "never"`, and command text telling the main agent how to present results. oz removed them, so leave that pattern out of new code. The one safeguard oz keeps is the delegation depth limit (PRD §5.8).

**Explicit consent.** oz delegates only when the user asks for it, by slash command or by naming an external agent in plain language. Each delegation spends the user's subscription quota, and the proactive triggers in `codex-plugin-cc` (the `codex-rescue` subagent, the Stop-hook review loop) are a main reason oz exists. So oz has no hooks or agents that start a delegation, and its skill and command text never invites the main agent to delegate on its own initiative.

**Native config first.** When the user hasn't set a value (model, effort, or the permission fields under `--mode native`), pass `null` so the target CLI applies its own configuration, such as `~/.codex/config.toml` and the project's `.codex/config.toml`. People who tuned their Codex setup expect it to hold when Codex runs through oz.

**The main agent's context is the scarce resource.** Results carry the conclusion, touched files, denials, pending questions, the failure kind and the IDs needed to resume. Full event streams and command output go to log files the main agent can open when it needs them.

**A core that names no host or target.** Codex specifics belong in the Codex adapter, Claude Code specifics in the plugin shell, and what the entry point must know about the other hosts in `scripts/hosts.mjs`. Outside the adapter, use the generic fields (`remoteSessionId`, not `threadId`) so a new adapter needs no target-specific code in the core. A capability that only some targets have becomes a general field of the adapter contract, as `unsupportedModes` did.

## Facts about Codex

The protocol's shapes come from the TypeScript types the Codex CLI generates. `npm run build` writes them to `plugins/oz/.generated/app-server-types/` (git-ignored) and type-checks against them. `docs/specs/codex-adapter.md` records behavior verified in live runs. Leave unverified behavior visibly open until a live run settles it.

Ask the user before running the real Codex CLI or app-server against a model. A live run spends their Codex quota, and a Codex agent with write access changes files in the directory it runs in. Generating types makes no model call, and the tests use the fake app-server in `tests/fake-codex-fixture.mjs`. The same goes for `agy`, whose fake is `tests/fake-agy-fixture.mjs`; `docs/specs/agy-adapter.md` records its verified behavior.

## Building and testing

`npm test` runs the suite and `npm run build` type-checks; CI runs both on Node 22 (`.github/workflows/pull-request-ci.yml`). The build needs the `codex` CLI on `PATH`.

The version number appears in six manifests: `package.json`, `package-lock.json`, the root `.claude-plugin/marketplace.json`, and one `plugin.json` per host in the plugin's `.claude-plugin/`, `.antigravity-plugin/` and `.codex-plugin/`. Change it with `npm run bump-version -- <version>` so they stay in step; `npm run check-version` verifies them.

## Runtime constraints

Claude Code installs a plugin by copying its directory; no `npm install` runs. Runtime code therefore uses only Node built-ins (`package.json` sets Node 18.18 or later), and everything it loads at runtime has to live inside the plugin directory, which matters when the core CLI is split out.

The same code runs on Linux, macOS, WSL and native Windows. `plugins/oz/scripts/lib/process.mjs` and `broker-endpoint.mjs` already handle the platform differences (shell selection, named pipes on Windows), so spawn processes and build endpoints through them.

## Writing skills, commands and hook output

These files are prompts that another model reads, often Claude in someone else's session. Write them the way this file tries to be written: facts the reader can't get elsewhere and the reason behind each constraint, at normal volume. Describe when the oz skill applies by the user's intent, an explicit request to use an external agent, because that wording is what keeps the main agent from delegating on its own. Leave presentation, and the choice between resuming a session and starting fresh, to the main agent; give it facts and short heuristics instead.

## Licensing

`codex-plugin-cc` is Apache-2.0. Keep `LICENSE` and `NOTICE`. When you modify a file that came from it, add a one-line comment near the top saying it was modified for oz, where the file format allows comments; §4(b) of the license requires modified files to say so. Changes ported from it need the same scrutiny as new code, since much of its behavior is what oz removes.

## Conventions

Code, comments and commit messages are in English; the PRD and the specs are in Chinese.
