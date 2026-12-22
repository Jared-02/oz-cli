# Spec：`agy` 委派适配

> 状态：待实现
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
| 按次放开网络 | 没有对应参数 | `--settings` 可按域名放行 |
| 自动模式下申请离开沙箱 | 由 `agy` 自行批准并执行成功 | 未测 |

**决定：使用 `agy acp`。** 如实带回拒绝和提问是 oz 的核心要求，而 print 模式会丢失命令和问题原文。代价是无法按次控制网络，见第 4 节。

不同时实现两种接口。若 ACP 出现无法绕过的问题，再回到本节重新选择。

### 使用条款

Antigravity 的 [FAQ](https://antigravity.google/docs/faq) 和[附加条款](https://antigravity.google/terms)允许通过受支持的接口运行未修改的 `agy`，包括从另一个 harness 把它当作工具或子 Agent 调用；禁止在第三方软件中直接使用其 OAuth 凭据、修改或绕过运行时、把它当作裸模型代理。

因此 Adapter 只启动用户安装的 `agy`，不读取、不转发 `~/.gemini` 下的任何凭据。FAQ 点名的是 `agy -p`；`agy acp` 属于“受支持的接口”是我们的理解，没有找到官方逐字说明。发布前再核对一次条款。

## 3. 任务流程

1. 以任务的 `cwd` 和 Core 提供的 `env` 启动 `agy acp`；`--add-dir` 逐个传入；`full` 模式加 `--dangerously-skip-permissions`。
2. 发送 `initialize`，不声明文件和终端能力，由 `agy` 自己读写和执行。
3. 新任务发送 `session/new`；续接发送 `session/resume`。得到会话 ID 后立即调用 `onRemoteSession`，让会话锁和取消生效。
4. 按第 4 节设置模式、模型和推理档。续接时也要重新设置模式。
5. 发送 `session/prompt`，收集事件直到该请求返回。
6. 关闭标准输入，等待进程退出。

会话 ID 是 UUID，符合现有 `--resume` 的校验。原生续接命令为 `agy --conversation <id>`，已确认该参数能打开 ACP 创建的会话。

### 取消

收到 `signal` 后发送 `session/cancel`，等待 `cancelled` 后关闭进程。不能靠向 `agy acp` 发送 `SIGTERM` 代替：探测中有一次这样做，未完成的轮次被报告为正常的 `end_turn`。

进程外兜底 `cancel(job)` 返回“没有可中断的共享轮次”，因为每个任务独占进程。

## 4. 参数映射

### 权限模式

| oz 模式 | `agy` 映射 | 说明 |
|---|---|---|
| `auto` | `session/set_mode: auto` | 工作区编辑和沙箱内命令自动通过；离开沙箱由 `agy` 自动审查 |
| `readonly` | 不支持，直接报错 | 没有可强制的只读模式，见第 7 节 |
| `native` | 不调用 `set_mode` | 使用用户的权限规则。ACP 会话实测从 `default` 开始；是否读取用户保存的 `agentMode` 尚未确认 |
| `full` | `--dangerously-skip-permissions` | 未实测 |

`auto` 不可用时（企业账号、系统不支持沙箱等），如果 `set_mode` 报错，原样返回错误，不自动换成其他模式。

### 网络

沙箱内的命令默认不能联网，只能访问用户在 `agy` 权限规则里放行的域名。自动模式下，Agent 可以申请在沙箱外执行命令，实测由 `agy` 批准后联网成功。

oz 在 ACP 下既不能打开也不能强制关闭网络，因此：

- 任务记录的 `network` 写为 `native`，不声称是 `on` 或 `off`。
- 用户显式传入 `--network on` 或 `off` 时，结果注明该参数未生效。
- 默认值不产生提示，以免每次结果都带一条无用信息。

### 模型与推理档

- `--model` 原样传给 `session/set_model`。它接受 `agy models` 列出的 ID；未知 ID 会返回原生错误，如 `Unknown model ID: no-such-model`。
- `--effort` 原样传给 `session/set_config_option` 的 `thought_level`，在模型之后设置；不支持的值同样返回原生错误。
- 两者未指定时都不发送，使用 `agy` 自身的配置。
- 实际模型和推理档取自会话响应与 `config_option_update`，填入 [Codex 修复 spec](codex-delegation-fixes.md) 第 3 节定义的字段。

## 5. 结果映射

| `agy` 事件 | oz 字段 |
|---|---|
| `agent_message_chunk` | 拼接为最终答复。最后一次工具调用之后的文本是答复，之前的写入日志 |
| `tool_call` / `tool_call_update` | 进度与日志；已完成的 `edit` 计入 `touchedFiles`，排除工作区外的 `agy` 自身计划文件 |
| `session/request_permission` | 以 `reject_once` 选项应答，并写入 `denials[]` |
| `ask_question` 工具调用 | 写入 `pendingQuestions[]`：`delivery: "sync"`、`isBlocking: true`、选项只有 `label` |
| `stopReason: end_turn` | `completed` |
| `stopReason: cancelled` | `cancelled` |
| 其他 `stopReason` 或 JSON-RPC 错误 | `failed`，保留原始值 |

**拒绝**：`action` 取完整命令或路径，`source` 为请求方法，`status` 为 `unhandled_request`，`raw` 保留包含 `autoReview` 的原始载荷。`agy` 没有给出理由时 `rationale` 为 `null`，不编造。

**被拒后答复为空**：状态仍是 `completed`，同时在 `notes` 写明“本轮在权限请求被拒后结束”。主 Agent 看到 `denials[]` 和该说明后，可以用 `--resume` 继续。这与 Codex 不同：Codex 被拒后会在同一轮里尝试其他办法。

**失败分类**：

| 情况 | `failureKind` | 依据 |
|---|---|---|
| JSON-RPC `-32000`，`Authentication required` | `unauthorized` | 已实测 |
| `Unknown model ID` | `model_not_found` | 已实测 |
| 进程中途退出 | `runtime_exited` | 协议连接断开 |
| 找不到 `agy` | `cli_unavailable` | 版本检查失败 |
| 其他，含额度耗尽和限流 | `other`，保留原始信息 | 尚未见过真实载荷，见到后再细分 |

## 6. 改动清单

### Adapter

新增 `adapters/agy/`，包含 ACP 客户端和 `TargetAdapter` 实现。不从 Codex 的客户端抽取公共基类：两者除按行读取 JSON 外几乎没有重合，等出现第三个同类协议再考虑。

`checkAuth` 用 `agy models` 判断登录状态，不建立会话、不消耗额度。

### Core

- `registry.mjs` 注册新 Adapter。
- `onRemoteSession` 的 `network` 增加取值 `native`。
- Adapter 要能区分用户显式传入的 `--network` 与默认值。现在 Core 把两者都解析成 `on`，需要在请求中保留来源。
- 不带 `--target` 的 `setup` 目前要求所有目标都已登录才返回 0。注册 `agy` 后，只用 Codex 的用户会得到失败结果；改为任一目标可用即返回 0，带 `--target` 时仍只看该目标。
- 目标没有原生审查时，错误提示不再一律建议 `--adversarial`，见第 7 节。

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

对抗式审查默认使用 `readonly`，所以首版也不支持对 `agy` 发起审查。目前 Core 对没有原生审查的目标会提示改用 `--adversarial`，这对 `agy` 会把用户引向第二个错误，实现时需要避免。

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

### 真实调用

需要用户同意，约 6 次小任务，全部在临时仓库进行：

1. `auto` 下完成一次小修改。
2. 回答上一轮的提问并续接。协议允许续接，但“答案能否正确接上未答的问题”还没有验证。
3. 用户同意被拒操作后续接。
4. 任务运行中取消。
5. `full` 模式。
6. `native` 模式，确认是否读取用户保存的 `agentMode`。

自动审查明确拒绝时的载荷还没有观察到。探测只见过“升级为询问”（`decision: "escalated"`）和自动批准两种情况。真实调用中若遇到，补充第 5 节的映射。

## 9. 实施顺序

1. 完成 Codex 修复 spec 中的实际模型字段，本 Adapter 会复用。
2. Core 的四处改动：`network` 取值、参数来源、`setup` 退出码、审查错误提示。
3. ACP 客户端、Adapter 和 fake server 测试。
4. 命令、Skill 和 README。
5. 真实调用验收，按结果更新本文，然后发布。
