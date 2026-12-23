# Spec：`agy` 适配修复

> 状态：已实施。真实调用的复验结果见 [`agy` spec](agy-adapter.md) 第 7 节
> 日期：2026-12-23
> 依据：[PRD](../prd.md) 的目标与原则。本文只写这一批改动的行为、落点和验收。`agy` 的接入方式和现有映射见 [`agy` spec](agy-adapter.md)，实现时同步更新它。
> 验证环境：`agy 1.6.2`，Linux（WSL2），个人账号。除另外注明外，模型为 Gemini Neon（低推理档）

## 1. 范围

本批包含 6 项修复（A1–A6）和 3 项清理（第 3 节）。

“证据”一栏的含义：**已复现**指通过 oz 或真实 `agy acp` 跑出过该现象；**fake 复现**指用测试里的假 `agy` 跑出过；**读代码**指由代码确认，未单独运行。

不包含：

| 条目 | 原因 |
|---|---|
| 改用 print 模式 | 复测结论不变：被拒后同样立即结束，且丢失提问原文。它的错误是结构化的，但不足以抵消前者 |
| `readonly` | 用自定义 agent 只给读取工具，`agy` 仍通过用户配置的 MCP 工具写入了文件 |
| 被拒后由 oz 自动追加一轮 | 实测有效，但这是 oz 主动向外部 Agent 发言，还需要自设次数上限。是否继续由主 Agent 续接决定 |
| 补全 `touchedFiles` | MCP 工具、shell 和子 Agent 的修改没有统一的事件可供识别。属于 PRD 3.2 的“改动文件补全”，另行处理 |
| 把 `SKILL.md` 的 `agy` 差异拆成单独文件 | 该段 1.3 KB，全文 9.4 KB。拆开后每次委派 `agy` 都要多读一个文件，得不偿失 |

## 2. 修复项

### A1 失败被报成完成

- **证据**：已复现。`agy` 把轮次中的错误当作一段正文发出，轮次仍以 `end_turn` 结束，协议里没有结构化的错误信号。

  | 断网时机与参数 | `agy acp` 的表现 | oz 现在的结果 | 改后 |
  |---|---|---|---|
  | 任务中途 | 约 146 秒没有任何事件，然后发出 `\n⚠ There was a network issue connecting to the server, please try again.\n` | `completed`，退出码 0 | `failed`（`connection`） |
  | 会话建立前，`native` | `\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\n` | `completed`，退出码 0 | `failed`（`connection`） |
  | 会话建立前，`native`，指定了有效的模型 | `set_model` 报 `Unknown model ID: …` | `failed`（`model_not_found`） | `failed`（`connection`） |
  | 会话建立前，`auto` | `set_mode` 报 `Auto mode is not available: it needs the OS terminal sandbox…` | `failed`（`other`） | `failed`（`connection`） |

- **判定**：轮次以 `end_turn` 结束，且最后一段正文同时满足以下条件时，任务为 `failed`，该段原文写入 `errorMessage`，不进入答复；此前的正文照常返回。
  - 它之后没有工具事件（`tool_call`、`tool_call_update`）。
  - 它的 `messageId` 只对应这一个正文 chunk。
  - 整个 chunk 以 `\n⚠ ` 开头，以 `\n` 结尾。
- **为什么按格式而不按已知文本判定**：只认两种已见过的文本，额度耗尽之类的错误仍会报成完成，这正是要修的问题。该格式来自 `agy` 的包装，与模型的正文可以区分：20 个有答复的正常轮次（不含旧的提问格式）中，首段正文都不以换行开头，后续各段都以两个换行开头，没有一段以换行结尾。两种误判的代价也不对等：误判为失败时，原文仍在 `errorMessage` 中；误判为完成时，主 Agent 会以为任务做完了。
- **分类**：
  - 错误码 `-32000` 仍为 `unauthorized`。
  - 会话响应里没有 `models` 时，会话建立之后的 JSON-RPC 错误和上述错误段都归 `connection`，并在 `notes` 写明 `agy` 没有返回模型列表，因为原始错误会让人误以为是沙箱或模型的问题。断网时 `session/new` 仍然成功，只是取不到这个列表。
  - 错误段含 `network issue`：`connection`。
  - 其他失败，包括进程退出、无法解析的消息和其他 `stopReason`，与现在相同。
- **不做**：
  - 不因缺少 `models` 提前报错。其他账号类型可能本来就没有这个列表，所以只用它解释已经发生的失败。
  - 不给静默期加超时。`agy` 在自行重试，何时放弃由它决定，用户可以取消。
  - 不读取 `agy` 的日志文件来判断错误。
- **局限**：没有见过额度耗尽和限流的真实载荷。如果它们走同一路径，会以 `other` 失败并保留原文，见到后再细分。断网时真正写错的模型 ID 也会归为 `connection`。
- **验收**：上表四种情况；错误段之前有正文时正文保留；没有 `models` 但正常完成的任务不受影响，进程退出仍为 `runtime_exited`；正文中间出现 `⚠` 或流式答复以 `⚠` 开头时仍为 `completed`；远端报告 `cancelled` 或本地取消时仍为 `cancelled`。

### A2 答复丢失

- **证据**：读代码，事件流来自真实运行。oz 每遇到工具调用就清空已收集的正文。实测 `agy` 先写完说明，再写文件，最后说 `Done.`，oz 会只返回 `Done.`。同一提示词下，`agy -p` 返回了说明。
- **改法**：答复取本轮全部正文，按到达顺序直接拼接，不加任何字符。ACP 的后续各段自带开头的空行。工具调用之前的正文仍照常写入日志，便于查看进度。
- **代价**：答复可能带有过程旁白。三次编码任务（Neon 低档、Neon 高档、Claude Sonnet 5.5 低档）中，工具调用之前都没有正文；使用子 Agent 时会多一句“已启动，等待结果”。
- **验收**：上述事件序列原样返回两段正文，包括段间的空行。现有测试要求丢弃工具调用前的正文，需要相应修改。

### A3 载荷异常使 oz 崩溃

- **证据**：fake 复现。`edit` 事件缺少 `locations`，或 `ask_question` 缺少 `rawInput` 时，事件回调抛出异常，oz 进程退出。任务之后显示为 `orphaned`，看不到真实原因。真实载荷目前都带有这些字段。
- **落点**：`acp.mjs` 的 `receive()`。
- **改法**：在这一处捕获处理单条消息时的异常，交给现有的 `fail()`，走与“输出不是 JSON”相同的路径：任务以 `runtime_exited` 失败，`agy` 随标准输入关闭而退出。`errorMessage` 只含异常信息和事件类型，完整消息已经在事件日志中。连接一旦失败就不再分发后续消息，否则缺了一段的事件流仍会被当成正常结果收集。
- **不做**：不逐个字段加默认值。字段变化说明协议变了，应当暴露出来。
- **验收**：上述两种载荷都使任务立即失败并给出原因，此前收集的正文、拒绝和 `touchedFiles` 保留，同一批输出中其后的消息不再计入，会话锁释放。

### A4 提问中断轮次

- **证据**：已复现。oz 没有声明 `elicitation` 能力，`agy` 便把问题当作正文发出并结束轮次。声明之后，`agy` 发来 `elicitation/create` 请求，收到应答后继续工作。
- **改法**：
  - `initialize` 声明 `clientCapabilities.elicitation.form`。
  - 问题仍从 `ask_question` 工具调用记录，并记下它的 `toolCallId`。`elicitation/create` 的 `toolCallId` 与其中之一完全相同时，以 `accept` 应答，在表单的每个 `<问题>_other` 自由文本字段填入 Codex 适配现用的说明：主 Agent 无法同步作答，问题已转交，本轮之后答复。两个 Adapter 共用这段文字。
  - 其他 `elicitation/create`，以及没有自由文本字段的表单，以 `decline` 应答。前者（如来自 MCP server）记入 `denials[]`，与 Codex 适配一致。对它们填说明文字，会被当成真实数据使用。
  - `isBlocking` 改为 `null`。轮次不再因提问停止，`agy` 也没有报告该值。
  - `PendingQuestion` 增加可选的 `isMultiSelect`，只在目标报告时填写，文本结果中一并显示。否则主 Agent 会把多选题当成单选题作答。
- **为什么不用 `decline`**：`agy` 会把它转述为 `User Skipped`，与事实不符。填入的说明则原样到达模型。
- **行为变化**：由 `agy` 决定等待还是按假设继续，与 Codex 相同。实测问题无法自行决定时，它结束轮次并说明在等答复。实测默认的子 Agent 没有 `ask_question` 工具；用户可以自行配置，届时按同一规则处理。
- **验收**：单选、多选和一次两个问题都完整进入 `pendingQuestions[]`，应答的每个自由文本字段都有说明，轮次之后的正文正常返回；非 `ask_question` 的请求得到 `decline` 并出现在 `denials[]`。

### A5 `auto` 下用户的同意可能不起作用

- **证据**：已复现。对同一个操作（用 `curl` 向外部网站 POST 文件）三次写明用户已同意，其中两次在续接时，一次在首个提示词中。`agy` 的自动审查每次都升级为询问（`decision: "escalated"`，`trigger.type: "default_fallback"`），oz 只能再次拒绝。只试过这一类操作；同样离开沙箱的 `git commit` 没有询问就执行了。
- **影响**：`SKILL.md` 只说同意可以在 `--mode auto` 下生效，没有说可能再次被拒。主 Agent 会反复续接并消耗额度。
- **改法**：oz 不代为放行（PRD 5.3），只如实说明。
  - “本轮在权限请求被拒后结束”的说明改为只针对 `session/request_permission`，条件是任务正常完成，且最后一次这类拒绝之后没有非空白正文。现在任何被拒的客户端请求都会触发它。
  - 如果该请求的 `autoReview.decision` 是 `escalated`，再写明：转达同意后，审查仍可能再次询问。
  - `SKILL.md` 说明再次被拒时的出路：用户选择 `--mode full`，或在 `agy` 设置中添加允许规则。`README.md` 同步。
- **允许规则的依据**：print 模式的 `auto` 下加入 `command(curl)` 规则后，同一操作直接执行。用户规则在 ACP 下生效已经实测，但没有测过 ACP 的 `auto` 与该规则的组合，文案不作保证。
- **子 Agent**：子 Agent 的操作被拒时，父会话的轮次同样立即结束，按同一规则处理。
- **验收**：升级后被拒、`native` 下被拒、子 Agent 被拒三种情况的 `notes` 各自正确；被拒之前有正文时，正文和说明都出现；只有表单或未知请求被拒时没有该说明。

### A6 没有遵循用户的 `agy` 设置

- **证据**：已复现。`agy` 的 `agentMode` 未设置时默认为 `auto`，验证账号的交互界面也以 Auto 启动，`agy acp` 会话却从 `default` 开始。因此 `--mode native` 会拒绝用户平时自动通过的操作，与 PRD 5.2 的“完全遵循用户对目标 CLI 的配置”不符。`model` 同样不被应用，见 [`agy` spec](agy-adapter.md) 第 4 节。
- **改法**：由 `agy` 自己报告生效的设置，oz 在会话中设回去。

  ```
  agy -p "/config" --output-format json --settings '{"disableSlashCommands":false}'
  ```

  - 它不调用模型，断网时也能返回。设置在 `command.data.config` 中，只有出现这个结构才算查询成功，退出码和 `status` 不能作准。
  - `--settings` 不能省略。用户关闭斜杠命令时，`/config` 会被当成提示词发给模型，实测消耗 16,941 tokens，`status` 仍为 `SUCCESS`。
  - 以任务的 `cwd` 和 `env` 运行，不经过 shell，否则 Windows 会改写 JSON 参数。
- **何时查询、如何应用**：以解析后的请求为准，续接时重新查询。

  | 设置 | 何时应用 | 规则 |
  |---|---|---|
  | `agentMode` | 模式为 `native` | 原样传给 `session/set_mode`。值为空表示用户选择了 Default，不发送 |
  | `model` | 请求没有模型 | 配置里是显示名称（如 `Gemini Neon (High)`），按 `availableModels` 的 `name` 找到 ID 后传给 `session/set_model`。值为空时不发送；找不到时不发送，并在 `notes` 注明 |

  两项都不需要时不启动该进程。请求中的 `effort` 仍在模型之后设置。`auto` 和 `full` 不受 `agentMode` 影响。
- **`native` 不放宽权限**：
  - `toolPermission` 为 `strict`，且 `agentMode` 为 `auto` 或 `accept-edits` 时，不应用 `agentMode`。`agy` 规定 `strict` 优先于这两种模式，而 ACP 是否遵守没有验证。
  - `agentMode` 为 `auto`，但会话的 `availableModes` 中没有它时，保持 `default` 并在 `notes` 注明。这是 `agy` 自己的规则。
  - 其他情况下查询失败或 `set_mode` 被拒，任务在发送提示词之前失败，保留原始错误。改用 `default` 不一定更严格：用户可能设置的是 `plan`。
- **只涉及模型时**，查询失败不影响任务，在 `notes` 注明。
- **进程与时序**：查询与会话建立同时进行。得到会话 ID 后立即上报，再等待查询结果，否则这段时间内取消会丢失续接入口。查询可能远早于会话建立就失败，所以失败要在启动时接住，留到应用设置时处理，否则未处理的 Promise 拒绝会使 oz 退出。取消或 ACP 失败（包括 A3 的消息异常）时立即结束查询，不再发送后续请求。任务在两个进程都退出后才结束。
- **不变**：oz 不直接读取 `settings.json`。任务记录的 `model` 仍为 `null`。
- **代价**：查询单独运行约 5 秒，建立会话 3–5 秒。同时进行时，预计每个任务多等约 2 秒。
- **验收**：
  - `native` 应用 `agentMode`；值为空、`strict`、`auto` 不可用和查询失败各按上述规则处理。
  - 应用保存的模型，且与 ACP 的初始模型不同；请求已有模型时不查询模型；找不到时有说明。
  - 查询命令的参数、`cwd` 和环境正确。
  - 查询先成功、查询先失败、会话先建立、查询期间取消、查询期间 ACP 失败：都没有遗留进程，后两种不发送提示词，已知会话 ID 时可以续接。

## 3. 清理

### C1 网络提示改由 Core 生成

`requestedNetwork` 只有 `agy` 使用，用途只是生成“`--network` 未生效”的提示，而 Core 已经知道所需的两个事实：Adapter 声明了 `controlsNetwork: false`，用户本次设置了网络。改由 `runJob()` 在调用 Adapter 前取出 `requestedNetwork`，生成提示并与 Adapter 的 `notes` 合并。它已经在任务记录中，后台任务和旧记录不需要额外处理。`AdapterTaskRequest` 去掉这个字段。以后同类目标无需再写这段代码。

**验收**：现有的 `--network` 提示测试不改断言即通过；后台任务同样有提示，且与 Adapter 自己的说明并存。

### C2 `cancel` 改为可选

`agy` 每个任务独占进程，进程外没有可中断的轮次，现在的 `cancel()` 只返回一句固定文字。契约改为可选，Core 在 Adapter 没有实现时跳过兜底。

**验收**：没有 `cancel` 的 Adapter，所属进程退出后仍能取消并得到 `cancelled`。

### C3 文档

- `agy-adapter.md` 是现状文档，按 A1–A6 更新，并删去已经完成的第 6 节“改动清单”。`core.md` 第 3 节的取消流程按 C2 更新。
- `agy-adapter.md` 写明 `native` 为什么主动设置模式，而不像 Codex 那样把权限字段留空。
- `README.md` 和 `SKILL.md` 删去提问差异和“不应用保存的设置”，按 A5 修改同意的说法，并把 `native` 改为：遵循 `agy` 的生效设置，仍需 oz 确认的操作会被拒绝。

## 4. 与 PRD 的对应

| 改动 | 验收标准（PRD §6） |
|---|---|
| A1 | 7 失败归因；5.7 不凭退出码认定成功 |
| A2 | 5.7 答复原文 |
| A3 | 2 任务不崩溃；6 立即失败并给出原因 |
| A4、A5 | 2 拒绝与提问；5.3 转达同意 |
| A6 | 3 配置继承；5.2 `native` 的含义 |
| C1、C2 | 5 仅实现契约即可接入新目标 |

不需要修改 PRD。

## 5. 实施顺序

1. A1、A2、A3：都改结果收集，一起审查。
2. A4、A5。
3. A6。
4. C1、C2、C3。

每步都要通过 `npm test` 和 `npm run build`。fake `agy` 需要支持指定 `messageId`、错误段、`elicitation/create`、`/config`（含可控的耗时）、可用模式列表，以及缺少 `models` 的会话。

全部完成后，经用户同意，用真实 `agy` 跑五次小任务：中途断网、先答复后写文件、提问、升级后被拒、`native` 下用内置工具编辑文件。
