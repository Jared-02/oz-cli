<!-- Modified for oz. -->
<div align="center">
  <img src=".github/assets/oz-icon.png" width="200" alt="oz">
  <h1>oz</h1>
  <p><strong>A familiar for your coding agent.</strong></p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0"></a>
    <img src="https://img.shields.io/badge/node-%E2%89%A518.18-339933" alt="Node.js 18.18 or later">
    <a href="plugins/oz/CHANGELOG.md"><img src="https://img.shields.io/github/package-json/v/Jared-02/oz-cli" alt="Version"></a>
  </p>
  <p>
    <a href="#install">Install</a> ·
    <a href="#commands">Commands</a> ·
    <a href="#permissions">Permissions</a> ·
    <a href="#configuration-and-state">Configuration</a>
  </p>
</div>

oz lets Claude Code, Codex and Antigravity's `agy` hand work to the local Codex CLI and, in preview, to `agy`. When you ask, with a `/oz:*` command in Claude Code or in plain words in any of them, it hands over a task or review, tracks the job and brings back the result.

- **Runs only when you ask.** Nothing in oz starts a delegation on its own, because each one spends your own quota.
- **Resumes the exact session.** Each task keeps its session, and `--resume <job-id>` continues it with the same context, working directory and settings.
- **Brings back results, not transcripts.** The result carries the answer, changed files, approval denials and the agent's questions. The full event stream stays in a log file you can open.
- **Keeps your Codex setup.** Model and effort you leave unset come from your Codex configuration, and new model IDs pass straight through.

## Install

You need Node.js 18.18 or later and at least one signed-in CLI to hand work to. Install Codex with `npm install -g @openai/codex` and sign in with `codex login`. For Antigravity, [install `agy`](https://antigravity.google/docs/install) and sign in with `agy login`. You can use either one alone.

Install oz in each tool you want to delegate from. Each keeps its own copy, and all copies share the same job records.

### Claude Code

Run these commands in order.

```text
/plugin marketplace add Jared-02/oz-cli
/plugin install oz@oz
/reload-plugins
/oz:setup
```

### agy

```sh
agy plugin install https://github.com/Jared-02/oz-cli/tree/main/plugins/oz
```

Run the same command again to update.

### Codex

```sh
codex plugin marketplace add Jared-02/oz-cli
codex plugin add oz@oz
```

`codex plugin marketplace upgrade oz` updates it.

### Using oz from agy and Codex

There are no `/oz:*` commands here. Ask in plain words, as in “have Codex fix the login bug”. In Codex, mention oz as well, as in “use oz to have agy fix the login bug”: Codex shows its agent the names of installed skills without their descriptions, and when we named only `agy`, it ran `agy` directly instead of oz. This was verified with the `agy` 1.6.3 and Codex 0.180.0 CLIs on Linux (WSL2). The desktop apps and IDE extensions are untested.

oz runs outside the host's terminal sandbox, because it needs the network, the target's login and its own job records. With automatic approval Codex did not ask in our tests, while `agy` passed some oz calls on to the user. If you approve commands by hand, you are asked for every oz call. To allow the calls that only look at jobs or stop them, have the agent run `oz setup` and add the rule it prints:

- The rule names the full path of the installed `oz` and covers `sessions`, `status`, `result` and `cancel`. A rule for the bare name `oz` would also allow a file called `oz` in a repository, and a sandboxed agent can write one.
- `result` and `cancel` take the ID of any job. With the rule in place, an agent in one repository can read results and logs from another, or cancel another session's job, without asking you.
- The Codex path contains the version, so run `oz setup` again after an update. The `agy` path stays the same.
- The “always allow” choices in an `agy` prompt for an oz command cover every oz subcommand, `run` included.
- Native Windows gets no rule. There `oz.cmd` could start a `node.cmd` from the workspace.
- Allowing `oz run` as well is up to you, but a rule sees only the start of a command. It cannot exclude `--mode full`, `--cwd` or `--add-dir`, so it lets the host's agent start another agent without any sandbox and without asking you.

Exiting Codex while it is connected to its shared background server (the default when that server is running) leaves the turn and its oz jobs running; use `oz cancel <id>` to stop a job. Otherwise, exiting `agy` or Codex ends the oz commands it is running. Their jobs show as `failed` (`orphaned`), and can be resumed unless they had no session yet or were native reviews. Jobs started with `--background` keep running until they finish or you cancel them.

## Commands

| Example | What it does |
| --- | --- |
| `/oz:codex Fix the login redirect loop` | Starts a Codex task in the current workspace. |
| `/oz:agy Find out why the nightly build is slow` | Starts an Antigravity task (preview). |
| `/oz:review --base main Check for lost writes` | Has Codex review the branch against `main` with a specific focus. |
| `/oz:sessions --limit 5` | Lists recent jobs and their IDs. |
| `/oz:status job-3a82f6c1 --wait` | Waits for one job. Omit the ID and `--wait` to list active and recent jobs. |
| `/oz:result job-3a82f6c1 --verbose` | Shows the result, readable log and path to the raw events. |
| `/oz:cancel job-3a82f6c1` | Stops the selected job. |
| `/oz:setup` | Checks CLI availability and login, and the settings Codex runs inherit. |
| `/oz:transfer` | Imports the current Claude Code transcript into Codex and gives its native resume command. Use `--source <path>` for another transcript under `~/.claude/projects`. |

Plain language works too. “Have Codex fix the login bug using gpt-5.4 with high effort” selects `--model gpt-5.4 --effort high`. A task gets the prompt and repository. Only an explicit transfer imports the conversation.

## Running and resuming

- The CLI starts a new session with `--fresh` or when no resume flag is given. `/oz:codex --resume job-3a82f6c1 Add a regression test` keeps that session's context, working directory and settings. `--resume` also accepts a session UUID. `--resume-last` selects the latest resumable session in scope.
- Reviews default to `readonly` and use the working tree if it has changes, otherwise the branch diff. `--scope working-tree` or `--scope branch` selects one explicitly. Native reviews are temporary. `/oz:review --adversarial` runs a resumable critique.
- `--cwd <path>` selects a directory or worktree. Tasks accept `--prompt-file <path>` for long prompts. `--background` returns a job ID immediately. All commands accept `--json`.
- Listings cover the current session of the tool you are in, including jobs from its subagents. On `sessions` and `status`, `--all` removes that filter and `--limit` changes the default of 10 jobs. Exiting Claude Code cancels the session's active jobs and keeps their records. `/clear` and `/resume` leave them running.

## Permissions

| `--mode` | Sandbox and approvals |
| --- | --- |
| `auto` (task default) | Workspace writes and network access. Codex's auto reviewer decides escalations. |
| `readonly` (review default) | Writes require escalation. Network is on for tasks. |
| `native` | Uses the sandbox and approval settings from Codex configuration. |
| `full` | No sandbox or approval checks. |

The table describes Codex. Reviews accept `readonly` and `native`. Native reviews inherit thread network access (usually off) and ignore `--network`. For tasks, `--network on|off` controls access in `auto` and `readonly`. Repeat `--add-dir <path>` to extend the configured writable roots in `auto`. In `native` mode both overrides apply only to workspace-write sandboxes.

## Antigravity (preview)

`agy` changes often. oz drives it through `agy acp` and was verified with `agy` 1.6.2 and 1.6.3 on Linux (WSL2).

- `auto`, `native` and `full` work. `agy` has no read-only mode that it enforces, so oz refuses `readonly` and reviews for it.
- In `auto`, `agy` decides for itself when to leave the sandbox. In our runs it deleted a directory outside the workspace because the prompt asked, so treat it as less strict than Codex.
- `native` follows the settings in effect for your `agy`, including its agent mode. What they leave to a confirmation is declined, because nobody is there to approve it.
- `agy` ends its turn after a declined permission request. `--resume` continues it, but `agy` can ask for the same approval again, even when the prompt says you agreed. Choose `--mode full` for such an action, or add an allow rule to your `agy` settings.
- `--network` has no effect. Commands in the sandbox reach the domains your `agy` rules allow.
- A model you leave unset comes from your `agy` settings. `agy models` lists the IDs that `--model` takes.

## Configuration and state

For new tasks, explicit flags take precedence over `<workspaceRoot>/.oz.json`, then the user file at `$XDG_CONFIG_HOME/oz/config.json` (default `~/.config/oz/config.json`) or `%APPDATA%\oz\config.json` on Windows. Only an explicit flag or the user file can select `full`. oz ignores `"mode": "full"` in a repository file so a cloned project cannot disable the sandbox.

```json
{
  "maxDepth": 2,
  "retention": 200,
  "targets": { "codex": { "mode": "auto", "network": "on" } }
}
```

Each target, `codex` or `agy`, also accepts `model` and `effort`. The target validates these values and uses its own when they are unset. `OZ_MAX_DEPTH` overrides `maxDepth` and limits nested delegation to two levels by default.

Job records and logs live in `$XDG_DATA_HOME/oz` (default `~/.local/share/oz`) or `%LOCALAPPDATA%\oz` on Windows. `OZ_HOME` overrides this path. Keep the directory out of the sandbox of any tool that runs oz: don't add it to the writable directories, and don't point `OZ_HOME` at a workspace or `/tmp`. Inside a sandbox, oz can't see processes outside it, so it would mark running jobs as `orphaned` and let two processes drive one session.

oz keeps the latest 200 finished jobs by default and retains all active jobs.

## In a plain terminal

Run the wrapper from a checkout or add `plugins/oz/bin` to `PATH`. On Windows use `oz.cmd`. Terminal listings default to jobs in the same workspace without a host session.

```sh
plugins/oz/bin/oz run --target codex --mode readonly "Trace the login redirect"
plugins/oz/bin/oz sessions
```

Derived from [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) under Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
