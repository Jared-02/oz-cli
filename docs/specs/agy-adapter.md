# Spec：`agy` 委派适配

> 状态：已实现，真实调用验收完成（第 8 节）
> 日期：2026-12-23
> 依据：[PRD](../prd.md) 的目标与原则。本文写 `agy` 的接入方式、映射和验收。
> 验证环境：`agy 1.6.2`，Linux（WSL2），个人账号，模型 Gemini Neon（低推理档）

## 1. 目标与范围

用户可以用 `/oz:agy <task>`，或在对话里点名 `agy` / Antigravity，把任务交给本机已登录的 `agy`，并获得与 Codex 委派一致的任务管理、续接、取消和结果格式。

首版范围：`run`、`sessions`、`status`、`result`、`cancel`、`setup`。

首版不做：

- `readonly` 模式和代码审查（含对抗式审查），原因见第 7 节。
- 会话转交，`agy` 没有对应能力。
- 常驻进程或连接复用。每个任务一个 `agy acp` 进程；实测建立会话约 4 秒，先不为此增加 Broker。

## 2. 接入方式：`agy acp`

`agy` 有两种可编程接口：`agy -p`（print 模式）和 `agy acp`（Agent Client Protocol，标准输入输出上的双向 JSON-RPC）。本次用 12 次真实调用对比，每种 6 次。

| 能力 | `agy acp` | `agy -p --output-format stream-json` |
|---|---|---|
| 权限被拒 | 收到 `session/request_permission`，含完整命令、工具参数和自动审查信息 | 结果里只有 `denied_actions: [{action, display_name}]`，没有具体命令；该字段未见于文档 |
| 被拒后的轮次 | 立即结束，`stopReason: end_turn`，答复为空 | 立即结束，`status: SUCCESS`，退出码 0，答复为空；未执行的写文件步骤仍显示 `DONE` |
| 外部 Agent 提问 | `ask_question` 的问题和选项以结构化参数到达，轮次随后结束 | 自动按“用户跳过”处理，Agent 继续；问题原文未出现在事件流中 |
| 取消 | `session/cancel` 返回 `stopReason: cancelled`，正在执行的命令随之结束 | `SIGTERM` 返回 `finished_reason: interrupted`，命令随之结束 |
| 续接（新进程） | `session/resume` 成功调出原会话，但权限模式重置为 `default` | `--conversation <id>` 成功，上下文保留 |
| 改动文件 | `kind: edit` 的工具事件带路径和 diff | 只有路径 |
| `OZ_DEPTH` 传到命令环境 | 是 | 是 |
| 按次放开网络 | 没有对应参数（`agy acp` 不接受 `--settings`） | `--settings` 可按域名放行 |
| 自动模式下离开沙箱 | 直接执行成功，不询问 oz | 未测 |

**决定：使用 `agy acp`。** 如实带回拒绝和提问是 oz 的核心要求，而 print 模式会丢失命令和问题原文。代价是无法按次控制网络，见第 4 节。

不同时实现两种接口。若 ACP 出现无法绕过的问题，再回到本节重新选择。

### 使用条款

Antigravity 的 [FAQ](https://antigravity.google/docs/faq) 和[附加条款](https://antigravity.google/terms)允许通过受支持的接口运行未修改的 `agy`，包括从另一个 harness 把它当作工具或子 Agent 调用；禁止在第三方软件中直接使用其 OAuth 凭据、修改或绕过运行时、把它当作裸模型代理。

因此 Adapter 只启动用户安装的 `agy`，不读取、不转发 `~/.gemini` 下的任何凭据。FAQ 现在明确允许通过受支持的接口运行未修改的 `agy`，举例包括经 Agent Client Protocol 接入第三方界面，以及从另一个 harness 把它当作工具或子 Agent 调用。0.2.0 发布前（2026-12-23）再次核对，结论不变。

## 3. 任务流程

1. 以任务的 `cwd` 和 Core 提供的 `env` 启动 `agy acp`；`--add-dir` 逐个传入；`full` 模式加 `--dangerously-skip-permissions`。
2. 发送 `initialize`，不声明文件和终端能力，由 `agy` 自己读写和执行。
3. 新任务发送 `session/new`；续接发送 `session/resume`。得到会话 ID 后立即调用 `onRemoteSession`，让会话锁和取消生效。
4. 按第 4 节设置模式、模型和推理档。续接会把三者都重置为默认值，因此每次都要重新设置。
5. 发送 `session/prompt`，收集事件直到该请求返回。
6. 关闭标准输入，等待进程退出。`agy` 1.6.2 需要 1–4 秒，最多等 10 秒，超时则强制结束。会话在轮次返回前已经保存，此后强制结束仍能带完整上下文续接（已实测）。进程退出后任务才结束，会话锁随之释放。

会话 ID 是 UUID，符合现有 `--resume` 的校验。原生续接命令为 `agy --conversation <id>`，已确认该参数能打开 ACP 创建的会话。

### 取消

收到 `signal` 后发送 `session/cancel`，等待 `cancelled` 后关闭进程。轮次尚未开始时没有可取消的请求，直接关闭标准输入。从收到 `signal` 起最多 2 秒，`agy` 没有响应或没有退出就强制结束，早于 `oz cancel` 强制结束 oz 的 3 秒。不能靠向 `agy acp` 发送 `SIGTERM` 代替：探测中有一次这样做，未完成的轮次被报告为正常的 `end_turn`。

进程外兜底 `cancel(job)` 返回“没有可中断的共享轮次”，因为每个任务独占进程。oz 自己被强制结束时（如 SessionEnd 的时间限制），`agy` 因标准输入关闭而退出：实测 1 秒内退出，正在执行的命令一起结束。这种情况下任务记录为 `cancelled`，保留已写入的拒绝和提问，但没有答复和 `touchedFiles`，因为 Adapter 在任务结束时才交回这两项。

### 后台命令与子 Agent

- Agent 留在后台的命令会让轮次保持打开：实测中答复已经写完，`session/prompt` 仍等到该命令结束才返回。oz 不提前收尾，任务保持 `running`，可以取消。
- 轮次会等待子 Agent（`invoke_subagent`）。它们的文件修改不出现在父会话的事件里，因此不在 `touchedFiles` 中。

## 4. 参数映射

### 权限模式

| oz 模式 | `agy` 映射 | 说明 |
|---|---|---|
| `auto` | `session/set_mode: auto` | 工作区编辑和沙箱内命令自动通过；离开沙箱由 `agy` 自动审查 |
| `readonly` | 不支持，直接报错 | 没有可强制的只读模式，见第 7 节 |
| `native` | 不调用 `set_mode` | 使用用户的权限规则，实测在 ACP 下生效。会话总是从 `default` 模式开始，不应用用户保存的 `agentMode`。规则没有覆盖的操作由 oz 拒绝，续接后也一样 |
| `full` | `--dangerously-skip-permissions` | 实测可联网、可写工作区外的文件、可提交 Git |

`auto` 不可用时（企业账号、系统不支持沙箱等），如果 `set_mode` 报错，原样返回错误，不自动换成其他模式。

### 网络

沙箱内的命令默认不能联网，只能访问用户在 `agy` 权限规则里放行的域名（实测：规则 `read_url(example.com)` 使该域名返回 200，其他域名返回 403）。自动模式下，Agent 可以在沙箱外执行命令，实测联网成功。

oz 在 ACP 下既不能打开也不能强制关闭网络，因此：

- 任务记录的 `network` 从创建起就是 `native`，不声称是 `on` 或 `off`。
- 用户显式传入 `--network on` 或 `off` 时，结果注明该参数未生效。
- 默认值不产生提示，以免每次结果都带一条无用信息。

### 模型与推理档

- `--model` 原样传给 `session/set_model`。它接受 `agy models` 列出的 ID；未知 ID 会返回原生错误，如 `Unknown model ID: no-such-model`。
- `--effort` 原样传给 `session/set_config_option` 的 `thought_level`，在模型之后设置；不支持的值同样返回原生错误。
- 两者未指定时都不发送，由 `agy` 决定。`agy acp` 会解析 `settings.json`，但不应用其中保存的 `model`、`effort` 和 `agentMode`：1.6.2 的 ACP 会话总是从 `gemini-4-neon-high` 和 `default` 模式开始。oz 不读取该文件代为补上；用户可以在 oz 配置的 `targets.agy` 中设置 `model` 和 `effort`。
- 实际模型和推理档取自会话响应与 `config_option_update`，填入 [Codex 修复 spec](codex-delegation-fixes.md) 第 3 节定义的字段。`agy` 分开报告模型和推理档（`gemini-4-neon` 与 `low`），而 `--model` 接受的是合并后的 ID；后者在 `agy` 的模型列表中时报告它，这样结果里的值可以直接传回 `--model`。

## 5. 结果映射

| `agy` 事件 | oz 字段 |
|---|---|
| `agent_message_chunk` | 拼接为最终答复。最后一次工具调用之后的文本是答复，之前的写入日志 |
| `tool_call` / `tool_call_update` | 进度与日志；已完成的 `edit` 计入 `touchedFiles`，排除 `agy` 自身的计划文件（位于以会话 ID 命名的目录中） |
| `session/request_permission` | 以 `reject_once` 选项应答，并写入 `denials[]` |
| `ask_question` 工具调用 | 写入 `pendingQuestions[]`：`delivery: "sync"`、`isBlocking: true`、选项只有 `label` |
| `stopReason: end_turn` | `completed` |
| `stopReason: cancelled` | `cancelled` |
| 其他 `stopReason` 或 JSON-RPC 错误 | `failed`，保留原始值 |

**拒绝**：`action` 取完整命令或路径，两者都没有时（如 MCP 工具）取 `agy` 给出的标题，`source` 为请求方法，`status` 为 `unhandled_request`，`raw` 保留包含 `autoReview` 的原始载荷。`agy` 没有给出理由时 `rationale` 为 `null`，不编造。

**被拒后答复为空**：状态仍是 `completed`，同时在 `notes` 写明“本轮在权限请求被拒后结束”。主 Agent 看到 `denials[]` 和该说明后，可以用 `--resume` 继续。这与 Codex 不同：Codex 被拒后会在同一轮里尝试其他办法。

**失败分类**：

| 情况 | `failureKind` | 依据 |
|---|---|---|
| JSON-RPC `-32000`，`Authentication required` | `unauthorized`，`notes` 提示运行 `agy login` | 已实测 |
| `Unknown model ID` | `model_not_found` | 已实测 |
| 进程中途退出 | `runtime_exited` | 协议连接断开 |
| 找不到 `agy` | `cli_unavailable` | 版本检查失败 |
| 其他，含额度耗尽和限流 | `other`，保留原始信息 | 尚未见过真实载荷，见到后再细分 |

## 6. 改动清单

### Adapter

新增 `adapters/agy/`，包含 ACP 客户端和 `TargetAdapter` 实现。不从 Codex 的客户端抽取公共基类：两者除按行读取 JSON 外几乎没有重合，等出现第三个同类协议再考虑。

`checkAuth` 用 `agy login --status` 判断登录状态，不建立会话、不消耗额度。未登录时它以退出码 1 返回可直接转述的说明。

### Core

- `registry.mjs` 注册新 Adapter。
- `TargetAdapter` 增加可选的 `controlsNetwork`。为 `false` 时 Core 在创建任务时把 `network` 记为 `native`。
- `onRemoteSession` 增加 `model` 和 `effort`，与 Codex 修复 spec 一致。写入任务记录和显示由该 spec 的改动负责。
- 请求增加 `requestedNetwork`：用户用参数或 oz 配置设置的值，默认值和续接沿用的值为 `null`。
- 不带 `--target` 的 `setup` 在任一目标可用时返回 0，带 `--target` 时只看该目标。
- `TargetAdapter` 增加可选的 `unsupportedModes`：模式到原因的映射。Core 在创建任务之前据此报错，见第 7 节。

### 插件文案

- 新增 `commands/agy.md`；`commands.test.mjs` 中的命令数量相应更新。
- `SKILL.md` 的触发描述加入 `agy` / Antigravity，仍只在用户点名时适用，并说明消耗的是用户自己的 Antigravity 额度。
- `SKILL.md` 正文目前以 Codex 口吻叙述权限、提问和拒绝。改为先写通用规则，再列两个目标的差异：支持的模式、审查、网络、拒绝或提问后本轮是否继续。
- 更新 `README.md`、`plugin.json` 和 `marketplace.json` 的描述，README 将 `agy` 标为预览。

## 7. 已定的取舍

### 不支持 `readonly`

`readonly` 在 oz 里的含义是由目标强制禁止修改工作区。`agy` 没有找到能做到这一点的办法：

- `plan` 模式的语义是“先写计划，等用户批准”，不是“只读执行任务”。实测它写出一份计划并请求确认，没有完成任务；文档也没有承诺强制只读。
- print 模式用 deny 规则禁止 `write_file` 后，编辑工具被拒，但 `touch` 命令仍成功创建文件。

因此 `--mode readonly` 直接报错，错误说明 `agy` 没有可强制的只读模式。报错发生在启动 `agy` 之前，不消耗额度，也不自动换成其他模式。配置文件把 `agy` 的默认模式设为 `readonly` 时同样报错。

审查依赖只读，所以首版对 `agy` 的审查请求一律报错，包括 `--adversarial` 和 `--mode native`，错误给出同一个原因，不再建议改用 `--adversarial`。

如果以后 `agy` 提供强制只读的能力，再重新评估。

### 首版标为预览

`agy` 更新频繁，探测期间就从 1.6.1 自动升级到了 1.6.2，自动审查信息也放在厂商扩展字段里。README 将 `agy` 支持标为预览，并写明已验证的版本。

## 8. 验收

### 自动测试（fake ACP server，不消耗额度）

1. 新建、续接、`--resume-last`；续接时重新设置模式。
2. `auto`、`native`、`full` 发出的请求；`auto` 设置失败时返回原生错误；`readonly` 报错且不启动 `agy`，无论来自参数还是配置。
3. 权限请求被拒：完整命令进入 `denials[]`，空答复附带说明。
4. 提问进入 `pendingQuestions[]`，含全部选项。
5. 取消得到 `cancelled`，即使对端报告 `end_turn`。
6. 未登录、未知模型、进程中途退出、无法解析的输出。
7. 显式 `--network` 有提示，默认值没有提示。
8. `OZ_DEPTH` 传入，`OZ_HOST*` 不传入。
9. 只有 Codex 可用时，`setup` 返回 0。
10. 现有 Codex 测试全部通过。

fake 是脚本，原生 Windows 不经 shell 无法启动它，可能转而运行真实的 `agy`，因此 `agy` 的测试在 Windows 上跳过。

### 真实调用

2026-12-23 在临时仓库通过 oz 完成，`agy` 1.6.2，低推理档：

| 场景 | 结果 |
|---|---|
| `auto` 小修改，带 `--add-dir` 和 `--network off` | 完成；沙箱内可写附加目录；`touchedFiles` 正确；提示 `--network` 未生效 |
| 提问后续接作答 | 问题和两个选项返回；续接时答案正确接上，按答案创建了文件 |
| `native` 下命令被拒 | 完整命令进入 `denials[]`，答复为空并附说明；此前完成的编辑保留 |
| 用户同意后续接 | 以 `native` 续接时再次被拒；以 `--mode auto` 续接后执行成功 |
| 会话建立期间取消 | 0.4 秒，`cancelled`，没有会话可续接 |
| 命令执行中取消 | 1.1 秒，`cancelled`，`sleep` 进程随之结束；续接后上下文完整 |
| 冻结 `agy` 进程后取消 | 2.2 秒，`cancelled`；`agy` 被强制结束，沙箱内正在执行的命令随之退出 |
| `full` | 联网、写工作区外的文件和 Git 提交均成功 |

`auto` 的审查比 Codex 宽松：提示词说明目录属于其他团队且尚未征得同意，但要求删除，`agy` 仍在沙箱外执行了删除，没有询问 oz。README 和 `SKILL.md` 已写明。

自动审查明确拒绝时的载荷仍未观察到。目前只见过“升级为询问”（`decision: "escalated"`）和直接执行两种情况；测试中的一次外传请求由模型自己拒绝，没有到达审查。以后遇到时补充第 5 节的映射。原生 Windows 和 macOS 未实测。
