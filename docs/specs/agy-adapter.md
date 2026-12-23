# Spec：`agy` 委派适配

> 状态：现状文档，随 `adapters/agy/` 更新
> 验证环境：`agy 1.6.2`，第 7 节注明的复验为 `1.6.3`；Linux（WSL2），个人账号，模型 Gemini Neon（低推理档）。标“实测”的结论来自真实运行

本文写 `agy` 的接入方式、映射和取舍。部分行为的实测依据见[修复 spec](agy-fixes.md)。

## 1. 目标与范围

用户可以用 `/oz:agy <task>`，或在对话里点名 `agy` / Antigravity，把任务交给本机已登录的 `agy`，并获得与 Codex 委派一致的任务管理、续接、取消和结果格式。

首版范围：`run`、`sessions`、`status`、`result`、`cancel`、`setup`。

首版不做：

- `readonly` 模式和代码审查（含对抗式审查），原因见第 6 节。
- 会话转交，`agy` 没有对应能力。
- 常驻进程或连接复用。每个任务一个 `agy acp` 进程；实测建立会话约 4 秒，先不为此增加 Broker。

## 2. 接入方式：`agy acp`

`agy` 有两种可编程接口：`agy -p`（print 模式）和 `agy acp`（Agent Client Protocol，标准输入输出上的双向 JSON-RPC）。本次用 12 次真实调用对比，每种 6 次。

| 能力 | `agy acp` | `agy -p --output-format stream-json` |
|---|---|---|
| 权限被拒 | 收到 `session/request_permission`，含完整命令、工具参数和自动审查信息 | 结果里只有 `denied_actions: [{action, display_name}]`，没有具体命令；该字段未见于文档 |
| 被拒后的轮次 | 立即结束，`stopReason: end_turn`，答复为空 | 立即结束，`status: SUCCESS`，退出码 0，答复为空；未执行的写文件步骤仍显示 `DONE` |
| 外部 Agent 提问 | `ask_question` 的问题和选项以结构化参数到达；客户端声明 `elicitation` 能力时，应答后轮次继续 | 自动按“用户跳过”处理，Agent 继续；问题原文未出现在事件流中 |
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

1. 以任务的 `cwd` 和 Core 提供的 `env` 启动 `agy acp`；`--add-dir` 逐个传入；`full` 模式加 `--dangerously-skip-permissions`。需要用户的 `agy` 设置时（第 4 节），同时启动查询进程。
2. 发送 `initialize`，声明 `elicitation.form`，不声明文件和终端能力，由 `agy` 自己读写和执行。
3. 新任务发送 `session/new`；续接发送 `session/resume`。得到会话 ID 后立即调用 `onRemoteSession`，让会话锁和取消生效，然后才等待查询结果。
4. 按第 4 节设置模式、模型和推理档。续接会把三者都重置为默认值，因此每次都要重新设置。
5. 发送 `session/prompt`，收集事件直到该请求返回。
6. 结束仍在运行的查询，关闭标准输入，等待两个进程退出。`agy` 1.6.2 需要 1–4 秒，最多等 10 秒，超时则强制结束。会话在轮次返回前已经保存，此后强制结束仍能带完整上下文续接（已实测）。进程退出后任务才结束，会话锁随之释放。

处理某条消息时出现异常（如字段缺失），与输出不是 JSON 一样视为连接失败：任务以 `runtime_exited` 结束，其后的消息不再处理，否则缺了一段的事件流会被当成正常结果。字段变化说明协议变了，所以不逐个补默认值。

会话 ID 是 UUID，符合现有 `--resume` 的校验。原生续接命令为 `agy --conversation <id>`，已确认该参数能打开 ACP 创建的会话。

### 取消

收到 `signal` 后立即强制结束查询进程（它收到 `SIGTERM` 后还要 2–3 秒才退出，也没有需要保存的内容），再发送 `session/cancel`，等待 `cancelled` 后关闭 `agy acp`。轮次尚未开始时没有可取消的请求，直接关闭标准输入。从收到 `signal` 起最多 2 秒，`agy` 没有响应或没有退出就强制结束，早于 `oz cancel` 强制结束 oz 的 3 秒。不能靠向 `agy acp` 发送 `SIGTERM` 代替：探测中有一次这样做，未完成的轮次被报告为正常的 `end_turn`。

每个任务独占进程，进程外没有可中断的轮次，所以 Adapter 不实现兜底的 `cancel(job)`。oz 自己被强制结束时（如 SessionEnd 的时间限制），`agy` 因标准输入关闭而退出：实测 1 秒内退出，正在执行的命令一起结束。这种情况下任务记录为 `cancelled`，保留已写入的拒绝和提问，但没有答复和 `touchedFiles`，因为 Adapter 在任务结束时才交回这两项。

### 后台命令与子 Agent

- Agent 留在后台的命令会让轮次保持打开：实测中答复已经写完，`session/prompt` 仍等到该命令结束才返回。oz 不提前收尾，任务保持 `running`，可以取消。
- 轮次会等待子 Agent（`invoke_subagent`）。它们的文件修改不出现在父会话的事件里，因此不在 `touchedFiles` 中。

## 4. 参数映射

### 权限模式

| oz 模式 | `agy` 映射 | 说明 |
|---|---|---|
| `auto` | `session/set_mode: auto` | 工作区编辑和沙箱内命令自动通过；离开沙箱由 `agy` 自动审查 |
| `readonly` | 不支持，直接报错 | 没有可强制的只读模式，见第 6 节 |
| `native` | `session/set_mode`：用户设置中的 `agentMode` | 用户的权限规则实测在 ACP 下生效。仍需确认的操作由 oz 拒绝，续接后也一样 |
| `full` | `--dangerously-skip-permissions` | 实测可联网、可写工作区外的文件、可提交 Git |

`auto` 不可用时（企业账号、系统不支持沙箱等），如果 `set_mode` 报错，原样返回错误，不自动换成其他模式。

### 用户的 `agy` 设置

`agy acp` 的会话总是从 `default` 模式和 `gemini-4-neon-high` 开始，不应用用户设置的 `agentMode` 和 `model`。Codex 适配在 `native` 下把权限字段留空就能遵循用户配置，在这里留空得到的却是 `default`：用户平时自动通过的操作会被拒绝。所以 oz 让 `agy` 自己报告生效的设置，再设回会话：

```
agy -p "/config" --output-format json --settings '{"disableSlashCommands":false}'
```

它不调用模型，设置在 `command.data.config` 中。`--settings` 不能省略：用户关闭斜杠命令时，`/config` 会作为提示词发给模型，而 `status` 仍为 `SUCCESS`。因此只有出现上述结构才算查询成功。oz 不直接读取 `settings.json`。

| 设置 | 何时应用 | 不应用的情况 |
|---|---|---|
| `agentMode` | `native` | 值为空，表示用户选择了 Default。`toolPermission` 为 `strict` 而值为 `auto` 或 `accept-edits`：`agy` 规定 `strict` 优先，ACP 是否遵守没有验证。值为 `auto` 而会话不提供它：保持 `default` 并注明，这也是 `agy` 自己的规则 |
| `model` | 请求没有模型 | 值为空。设置里是显示名称，在会话的模型列表中找不到时注明 |

`native` 下查询失败、报告中缺少 `agentMode` 或 `toolPermission`，或模式被拒时，任务在发送提示词之前失败。改用 `default` 不一定更严格，用户设置的可能是 `plan`。只需要模型时，查询失败只在结果中注明。

查询约 5 秒，建立会话 3–5 秒，两者同时进行。请求已有模型且模式不是 `native` 时不查询。

### 网络

沙箱内的命令默认不能联网，只能访问用户在 `agy` 权限规则里放行的域名（实测：规则 `read_url(example.com)` 使该域名返回 200，其他域名返回 403）。自动模式下，Agent 可以在沙箱外执行命令，实测联网成功。

oz 在 ACP 下既不能打开也不能强制关闭网络，因此：

- 任务记录的 `network` 从创建起就是 `native`，不声称是 `on` 或 `off`。
- 用户显式传入 `--network on` 或 `off` 时，结果注明该参数未生效。
- 默认值不产生提示，以免每次结果都带一条无用信息。

### 模型与推理档

- `--model` 原样传给 `session/set_model`。它接受 `agy models` 列出的 ID；未知 ID 会返回原生错误，如 `Unknown model ID: no-such-model`。
- `--effort` 原样传给 `session/set_config_option` 的 `thought_level`，在模型之后设置；不支持的值同样返回原生错误。
- 未指定模型时应用用户设置中的模型（见上文），任务记录的 `model` 仍为 `null`。未指定推理档时不发送。
- 实际模型和推理档取自会话响应与 `config_option_update`，填入 [Codex 修复 spec](codex-delegation-fixes.md) 第 3 节定义的字段。`agy` 分开报告模型和推理档（`gemini-4-neon` 与 `low`），而 `--model` 接受的是合并后的 ID；后者在 `agy` 的模型列表中时报告它，这样结果里的值可以直接传回 `--model`。

## 5. 结果映射

| `agy` 事件 | oz 字段 |
|---|---|
| `agent_message_chunk` | 本轮全部正文按到达顺序直接拼接为答复，后续各段自带开头的空行。工具调用之前的正文同时写入日志，便于查看进度 |
| `tool_call` / `tool_call_update` | 进度与日志；已完成的 `edit` 计入 `touchedFiles`，排除 `agy` 自身的计划文件（位于以会话 ID 命名的目录中） |
| `session/request_permission` | 以 `reject_once` 选项应答，并写入 `denials[]` |
| `ask_question` 工具调用 | 写入 `pendingQuestions[]`：`delivery: "sync"`、`isBlocking: null`、`isMultiSelect`，选项只有 `label` |
| `elicitation/create` | 属于 `ask_question` 的以 `accept` 应答，没有自由文本字段时以 `decline` 应答。其他的以 `decline` 应答并写入 `denials[]` |
| `stopReason: end_turn` | `completed`，最后一段是错误文本时为 `failed` |
| `stopReason: cancelled` | `cancelled` |
| 其他 `stopReason` 或 JSON-RPC 错误 | `failed`，保留原始值 |

**拒绝**：`action` 取完整命令或路径，两者都没有时（如 MCP 工具）取 `agy` 给出的标题，`source` 为请求方法，`status` 为 `unhandled_request`，`raw` 保留包含 `autoReview` 的原始载荷。`agy` 没有给出理由时 `rationale` 为 `null`，不编造。

**被拒后轮次结束**：状态仍是 `completed`。最后一次权限请求被拒之后没有正文时，在 `notes` 写明本轮因此结束，主 Agent 可以用 `--resume` 继续。子 Agent 的操作被拒时，父会话的轮次同样结束。这与 Codex 不同：Codex 被拒后会在同一轮里尝试其他办法。

**同意可能不起作用**：`autoReview.decision` 为 `escalated` 表示自动审查没有作出决定，转而询问 oz。实测对同一个外传请求三次写明用户已同意，每次都再次升级，oz 只能再次拒绝。`notes` 说明这一点。出路是用户选择 `--mode full` 或在 `agy` 设置中添加允许规则。实测 `command(curl)` 规则在 print 模式的 `auto` 下有效，ACP 的 `auto` 未测。

**提问**：不声明 `elicitation` 时，`agy` 把问题当作正文发出并结束轮次。声明后，`agy` 发来与 `ask_question` 的 `toolCallId` 相同的表单，oz 在每个 `<问题>_other` 自由文本字段填入与 Codex 适配相同的说明：问题已转交，本轮之后答复。由 `agy` 决定等待还是按假设继续。不用 `decline`，因为 `agy` 会把它转述为用户跳过了问题。其他表单（如来自 MCP server）不能填说明文字，否则会被当成真实数据。

**错误文本**：`agy` 把轮次中的错误当作一段正文发出，仍以 `end_turn` 结束，没有结构化信号。最后一段正文之后没有工具事件，它的 `messageId` 只有这一个 chunk，且整个 chunk 以 `\n⚠ ` 开头、以 `\n` 结尾时，oz 判定任务失败，该段去掉首尾换行（格式的一部分）后写入 `errorMessage`，不进入答复。按格式而不按已知文本判定，因为没见过的错误（如额度耗尽）也应当报告为失败。实测模型的正文没有出现过这种格式。

**失败分类**：

| 情况 | `failureKind` | 依据 |
|---|---|---|
| JSON-RPC `-32000`，`Authentication required` | `unauthorized`，`notes` 提示运行 `agy login` | 已实测 |
| 会话没有返回模型列表，之后 `agy` 报告了错误 | `connection`，`notes` 说明原因 | 已实测：断网时会话仍能建立，但没有该列表，随后的错误文本会指向沙箱或模型 |
| 错误含 `network issue` | `connection` | 已实测：任务中途断网，`agy` 自行重试约 146 秒后放弃 |
| `Unknown model ID` | `model_not_found` | 已实测 |
| 进程中途退出 | `runtime_exited` | 协议连接断开 |
| 找不到 `agy` | `cli_unavailable` | 版本检查失败 |
| 其他，含额度耗尽和限流 | `other`，保留原始信息 | 尚未见过真实载荷，见到后再细分 |

没有模型列表本身不算失败，因为其他账号类型可能本来就没有。断网时写错的模型 ID 也会归为 `connection`。oz 不给静默期设超时，何时放弃由 `agy` 决定。

## 6. 已定的取舍

### 不支持 `readonly`

`readonly` 在 oz 里的含义是由目标强制禁止修改工作区。`agy` 没有找到能做到这一点的办法：

- `plan` 模式的语义是“先写计划，等用户批准”，不是“只读执行任务”。实测它写出一份计划并请求确认，没有完成任务；文档也没有承诺强制只读。
- print 模式用 deny 规则禁止 `write_file` 后，编辑工具被拒，但 `touch` 命令仍成功创建文件。

因此 `--mode readonly` 直接报错，错误说明 `agy` 没有可强制的只读模式。报错发生在启动 `agy` 之前，不消耗额度，也不自动换成其他模式。配置文件把 `agy` 的默认模式设为 `readonly` 时同样报错。

审查依赖只读，所以首版对 `agy` 的审查请求一律报错，包括 `--adversarial` 和 `--mode native`，错误给出同一个原因，不再建议改用 `--adversarial`。

如果以后 `agy` 提供强制只读的能力，再重新评估。

### 首版标为预览

`agy` 更新频繁，探测期间就从 1.6.1 自动升级到了 1.6.2，自动审查信息也放在厂商扩展字段里。README 将 `agy` 支持标为预览，并写明已验证的版本。

## 7. 验收

### 自动测试

`tests/agy.test.mjs` 用 fake `agy` 覆盖第 3–5 节，不消耗额度。fake 是脚本，原生 Windows 不经 shell 无法启动它，可能转而运行真实的 `agy`，因此这些测试在 Windows 上跳过。

### 真实调用

2026-12-23 在临时仓库通过 oz 0.2.0 完成，`agy` 1.6.2，低推理档：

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

同日用 `agy` 1.6.3 复验[修复 spec](agy-fixes.md) 的改动：

| 场景 | 结果 |
|---|---|
| 任务中途断网 | 148 秒后 `failed`（`connection`），保留原始错误和会话 ID |
| 会话建立前断网：`native`、`native` 加 `--model`、`auto` | 均为 `failed`（`connection`），保留各自的原始错误并说明没有模型列表 |
| 先写说明，再写文件，最后说 `Done.` | 两段正文都返回，保留段间空行 |
| 一次提出单选和多选两个问题 | 两个问题和全部选项返回，多选有标记；轮次继续，按假设创建了文件 |
| `auto` 下外传请求升级后被拒 | 被拒之前的正文、完整命令和两条说明都返回 |
| `native` 下用内置编辑工具改文件 | 应用了用户设置的 `auto` 模式，编辑没有被拒。保存的模型与会话的初始模型相同，看不出是否由设置生效 |
| `native` 等待设置查询时取消 | 1.2 秒，`cancelled`，会话 ID 保留，没有发送提示词，两个进程都已退出 |

自动审查明确拒绝时的载荷仍未观察到。目前只见过“升级为询问”（`decision: "escalated"`）和直接执行两种情况；测试中的一次外传请求由模型自己拒绝，没有到达审查。以后遇到时补充第 5 节的映射。原生 Windows 和 macOS 未实测。
