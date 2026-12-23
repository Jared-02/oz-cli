# Spec：Codex 委派修复与实际模型显示

> 状态：已实现
> 日期：2026-12-23
> 依据：[PRD](../prd.md) 的目标与原则。本文只写这一批改动的行为、落点和验收。
> 验证环境：`codex-cli 0.179.0`，Linux（WSL2）

## 1. 范围

本批包含 9 项修复和 1 项改进（显示实际模型）。

不包含：

- token 用量显示、通过 shell 修改的文件补全，两者仍在 Backlog。
- Windows CI、显式委派评测（PRD §9 第 1 条），需要单独安排。

“证据”一栏的含义：**已复现**指在本仓库代码或真实 Codex app-server 上跑出过该现象；**读代码**指由代码和协议类型确认，未单独运行。

## 2. 修复项

### F1 线程标题截断导致任务卡死

- **证据**：已复现。标题在 emoji 中间截断后含半个代理对，真实 app-server 收到 `thread/name/set` 后不回复，`run` 一直等待。
- **落点**：`adapters/codex/codex.mjs` 的 `shorten()`，调用处是 `buildTaskThreadName()`。
- **改法**：按码点截断，不切开代理对。`core/render.mjs` 的 `summary()` 和 `adapters/codex/interactions.mjs` 的 `summary()` 有同样的切法，三处共用一个截断函数。Node 18 没有 `String.prototype.toWellFormed`，不能依赖它。
- **不做**：不给该请求加超时或重试。根因消除后它们只会掩盖别的问题。
- **验收**：emoji 跨越截断点时，发出的标题是合法 Unicode，任务正常完成。fake app-server 对含孤立代理项的请求不予回复，以复现真实行为。

### F2 `/clear` 与 `/resume` 误取消运行中的任务

- **证据**：已复现。`reason` 为 `clear` 或 `resume` 的 `SessionEnd` 都会取消任务。
- **行为**：这两种情况保留运行中的任务；其他原因（含缺失或未知的 `reason`）仍按现状取消。
- **落点**：`session-lifecycle-hook.mjs` 读取 `input.reason`。判断放在脚本里而不是 `hooks.json` 的 matcher，便于测试，也让未知原因保持现有行为。
- **已知边界**：任务仍归原会话。若切换后宿主会话 ID 改变，默认列表里看不到它，可用 `oz status <job-id>` 或 `--all` 查看。官方文档没有说明 `/clear` 后宿主的后台 Bash 是否继续运行。在 Claude Code 2.1.355 中实测：后台 Bash 继续运行，会话 ID 改变，任务完成时仍会通知清空后的会话。`/resume` 切换未实测。
- **验收**：对 `clear`、`resume`、`prompt_input_exit`、`other` 和缺失 `reason` 各测一次。

### F3 环境文件无限增长

- **证据**：已复现。每次 `SessionStart` 追加 4 行，连续 4 次后为 16 行。upstream 有多份报告称 Windows 长会话最终无法执行 Bash（如 openai/codex-plugin-cc#862）。
- **改法**：oz 的导出语句放在一对标记行之间。每次运行先移除旧的 oz 段，再写入新段；文件中其他内容原样保留。
- **验收**：重复触发后只有一段且值为最新；其他 hook 写入的行不变。

### F4 对抗式审查内联仓库外文件

- **证据**：已复现。未跟踪的符号链接指向仓库外文件时，文件内容进入发给模型的提示词。
- **改法**：`lib/git.mjs` 的 `formatUntrackedFile()` 改用 `lstat`。符号链接只写出链接目标路径，不读取内容，与 Git 自身记录符号链接的方式一致。
- **验收**：指向仓库外文件、仓库内文件、目录的链接和断链，都只出现目标路径。

### F5 审查上下文漏文件、状态列错位

- **证据**：已复现。
  - Git 默认给非 ASCII 文件名加引号转义，oz 按该字符串找文件，结果把 `café.js` 当成不可读文件跳过。
  - `git status --short` 的输出被整体 `trim()`，首行前导空格丢失，未暂存的 ` M a.txt` 变成已暂存样式的 `M a.txt`。
- **改法**：取文件列表的 Git 调用（`ls-files`、`diff --name-only`）加 `-z` 并按 NUL 切分；`status` 以 `core.quotePath=false` 运行；状态文本只去掉尾部空白，`formatSection()` 同样处理。
- **验收**：中文名、带空格名的未跟踪文件正文出现在上下文中；首行状态列保持原样。

### F6 `Touched files` 不准确

- **证据**：读代码。失败或被拒的 `fileChange` 也计入；重命名后的路径（`kind.move_path`）缺失。
- **改法**：只统计 `status` 为 `completed` 的条目；重命名时列出原路径和新路径。
- **验收**：fake app-server 依次发出 `completed`、`failed`、`declined` 和一次重命名，清单只含真正生效的路径。

### F7 任务结束后线程不卸载

- **证据**：读代码，oz 从不调用 `thread/unsubscribe`；隔离环境中确认该接口可用。upstream 报告称，未卸载的线程会让每个任务的 MCP 进程留到 Broker 退出（openai/codex-plugin-cc#869）。
- **改法**：由 Broker 在客户端断开时处理。该客户端的轮次结束或中断后，对它拥有的主线程调用 `thread/unsubscribe`。这样正常完成、取消和客户端崩溃走同一条路径。直连模式的 app-server 随任务退出，无需处理。
- **实测**：退订不会立即卸载。Codex 0.179.0 在线程空闲一段时间后才关闭它，时长由用户配置 `thread_unload_delay_secs` 决定。默认配置下，退订 8 秒后线程和它的 MCP 进程仍在，5 分钟后都已关闭。oz 不覆盖这项配置。同一线程的 `thread/resume` 要等上一个客户端的中断和退订都返回后再转发，否则较晚生效的退订会让新客户端收不到事件。
- **验收**：完成、取消、客户端被杀三种情况下各退订一次；退订后可以续接同一线程；仍在运行的轮次不受影响。

### F8 Codex 升级后仍复用旧 Broker

- **证据**：读代码，Broker 记录不含 Codex 版本；upstream 报告称升级后的审查因此失去命令执行能力（openai/codex-plugin-cc#863）。
- **改法**：Broker 记录启动时的 `codex --version`。复用前与当前版本比较，不一致时本次走直连，旧 Broker 由空闲超时自行退出。比较在探活之前进行，因为探活连接会重置旧 Broker 的空闲计时。`setup` 复用现有 Broker 时做同样比较。
- **不做**：不主动关闭旧 Broker，它可能正服务另一个窗口。
- **验收**：版本变化后新任务走直连且成功；旧 Broker 上运行中的任务不受影响，空闲后退出。

### F9 Ctrl+C 与关闭终端被记为 `orphaned`

- **证据**：已复现。`SIGINT`、`SIGHUP` 直接结束进程，之后记录为 `failed`（`orphaned`）；`SIGTERM` 则正确记为 `cancelled`。
- **改法**：`core/jobs.mjs` 的 `runJob()` 让前两个信号走同一条取消路径。`SIGINT` 只拦截一次，第二次 Ctrl+C 仍可强制退出。`SIGHUP` 持续拦截：关闭终端时 shell 和内核可能各发一次，实测只拦截一次时 30 次关闭有 27 次仍记为 `orphaned`，持续拦截时 30 次都记为 `cancelled`。
- **验收**：三种信号都得到 `cancelled`；远端轮次收到中断；第二次 `SIGINT` 能结束卡住的进程。

## 3. 改进项：显示实际模型

### 现状

未指定模型时结果只显示 `inherited`。Codex 的 `thread/start` 和 `thread/resume` 响应带有 `model` 与 `reasoningEffort`。隔离环境中对 `thread/start` 实测：未传值时返回 `config.toml` 的值，传值时返回传入值。没有配置推理档时，`reasoningEffort` 为 `null`。

### 数据

`JobRecord` 新增两个字段：

```ts
effectiveModel: string | null;   // 目标报告的实际模型；未知为 null
effectiveEffort: string | null;  // 目标报告的实际推理档；未知为 null
```

`model` 和 `effort` 的含义不变，仍是用户请求值，`null` 表示继承。续接依赖这个区别：若把实际值写回 `model`，续接就会把继承来的模型固定下来，用户之后修改 `config.toml` 不再生效。

### 契约

`AdapterCallbacks.onRemoteSession` 增加可选的 `model` 和 `effort`，Core 收到后写入上述字段。Codex Adapter 按以下来源填写：

| 字段 | 来源 |
|---|---|
| 实际模型 | 线程响应的 `model`。原生审查优先取 `config/read` 的 `review_model`：实测它一旦设置就会用于审查，连显式 `--model` 也被覆盖，而线程响应不反映它。之后收到本线程的 `model/rerouted` 时改为 `toModel` |
| 实际推理档 | 请求显式传入的 `effort`，否则取线程响应的 `reasoningEffort`。任务的 `effort` 随 `turn/start` 发送，线程响应不会反映它 |

### 显示

| 情况 | 显示 |
|---|---|
| 继承，实际值已知 | `Model: gpt-6.3-astra (inherited)` |
| 显式指定，与实际一致 | `Model: gpt-6.3-astra` |
| 显式指定，但实际不同 | `Model: <实际> (requested <请求>)` |
| 实际值未知 | 与现在相同：`inherited` 或请求值 |

`Effort` 用同一规则。`--json` 同时给出请求值和实际值。旧任务记录没有新字段，按“未知”处理，不做迁移。

### 验收

覆盖上表四种情况、改道通知、原生审查，以及“继承模型的任务续接时仍发送 `model: null`”。

## 4. 实施顺序

1. F1、F2：直接影响任务能否完成。
2. F3–F6：互不依赖，可以并行。
3. F7、F8：都改 Broker，放在一起审查。
4. F9 与实际模型显示：都涉及 `core/jobs.mjs`。

每步都要通过 `npm test` 和 `npm run build`。`README.md` 和 `SKILL.md` 随 F2 与模型显示同步更新。

全部完成后，用真实 Codex 跑三次小任务：标题含 emoji 的任务、继承模型的任务、任务运行中执行 `/clear`。

三次均已通过（2026-12-23，`codex-cli 0.179.0`）。继承模型的任务另外续接了一次，请求值仍为 `null`。
