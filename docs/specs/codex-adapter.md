# Spec：Codex 适配

> 状态：现状文档，随 `adapters/codex/` 更新
> 验证环境：`codex-cli 0.179.0`，Linux（WSL2）。标“实测”的结论来自真实运行，其余由代码和协议类型确认

各项映射以代码为准，本文只写代码看不出来的协议行为和取舍：

| 映射 | 代码 |
|---|---|
| 权限模式、网络、附加目录 → 线程与轮次参数 | `codex.mjs` 的 `delegationSettings()` |
| Codex 发来的请求 → 应答 | `interactions.mjs` 的 `serverReply()` |
| 自动审批事件 → `denials[]` | `interactions.mjs` 的 `recordReview()` |
| `codexErrorInfo` → `failureKind` | `codex.mjs` 的 `failureKind()` |

## 1. 权限与网络

- **`auto`**：网络和可写目录在线程配置、`turn/start.sandboxPolicy` 两处都能设置，oz 用后者。`sandboxPolicy` 会整体替换用户配置，所以要先用 `config/read` 取出已有的 `writable_roots` 再合并。
- **`readonly`**：网络只能由 `turn/start.sandboxPolicy` 设置，线程配置没有对应项。只读沙箱也没有可写目录的概念。
- **`native`**：权限字段全部传 `null`。用户另外传了 `--network` 或 `--add-dir` 时写入线程配置，只在用户配置的沙箱是 `workspace-write` 时起作用。
- **继承**：`<repo>/.codex/config.toml` 只在用户信任该项目时由 Codex 加载。实测 oz 以 `auto` 在一个新仓库里委派后，Codex 0.180.0 自己把该仓库以 `trusted` 写入 `~/.codex/config.toml`，此后就会加载仓库里的配置。`readonly` 没有单独验证。
- **原生审查**：`review/start` 不接受沙箱参数，网络沿用线程沙箱，默认关闭，联网请求由 auto reviewer 判断。oz 为它建立临时线程，因此不能续接。

实测中 auto reviewer 相当保守：任务上下文表明只读时，写操作不会被放行。

## 2. 拒绝与确认请求

- 自动审批事件（`item/autoApprovalReview/*`）在协议中标为 `[UNSTABLE]`，因此字段缺失不报错，并保留原始载荷。
- 账号或 Provider 不支持自动审批时，Codex 会改为向 oz 请求确认。oz 按各请求自己的格式拒绝，不能一律返回 JSON-RPC 错误。
- `item/permissions/requestApproval` 没有拒绝选项，以授予空权限表示拒绝。
- `item/tool/call`、`account/chatgptAuthTokens/refresh` 和 `attestation/generate` 对应 oz 没有注册的能力，正常不会收到，收到时返回 JSON-RPC 错误。
- auto reviewer 根据会话上下文评估用户授权程度（`unknown`、`low`、`medium`、`high`）。用户同意后续接同一会话能够放行，依据就在这里。

## 3. 提问

Codex 有两条提问通道：

- **异步**：`agentMessage` 带 `delivery: "async"` 和 `questions`，Codex 提问后继续工作，不需要应答。
- **同步**：`item/tool/requestUserInput`，协议标为 EXPERIMENTAL。oz 立即答复“暂时无法作答，问题已转交”，由 Codex 决定继续、按假设推进或收尾。

实测在 `experimentalApi: false` 下要求 Codex 提问，只出现异步通道。同步应答保留，以防协议下发。

异步提问的 `phase` 是 `final_answer`，但轮次随后还会继续。任务结束只以主线程的 `turn/completed` 为准。

## 4. 轮次与取消

- 恢复一个运行中的线程会重新加入该线程，对活跃轮次调用 `turn/start` 会追加输入，并忽略这次的沙箱参数。因此同一线程只能有一个 oz 进程驱动，见 [Core spec](core.md) 的会话锁。
- `turn/interrupt` 只能由持有该轮次的 app-server 执行，另起一个 app-server 无效。所以进程外的兜底 `cancel(job)` 只对经过 Broker 的任务有效。
- 实测 `turn/interrupt` 使轮次以 `interrupted` 结束，但 Codex 已启动的命令不会随之结束。直连时，oz 关闭 app-server，命令随沙箱退出；经 Broker 时，命令持续到自行结束或 Broker 退出。`command/exec/terminate` 只作用于客户端自己发起的命令，帮不上忙。

## 5. Broker

同一工作区的任务共用一个 Broker 和它的 app-server，以省去重复启动。Broker 一次只服务一个客户端，忙时新任务直连自己的 app-server，因此可以并行。

- **归属**：通知和请求按线程与轮次转发给所属客户端，不能发给“当前连接”。找不到所属客户端的请求由 Broker 直接拒绝，不能悬而不答。
- **客户端断开**：Broker 中断它的轮次，拒绝它未答复的请求，并丢弃后续事件。否则 Codex 会在无人跟踪时继续改文件。
- **app-server 退出**：直连和 Broker 两条路径都立即以 `runtime_exited` 结束任务。
- **退出**：没有连接和轮次达到 5 分钟后自行退出（`OZ_BROKER_IDLE_MS`）。宿主会话结束时不关闭它，它可能正服务同一仓库的另一个窗口。
- **版本**：不同宿主里的 oz 版本可能不同，却共用同一个 Broker。协议变更不兼容时，更换会话文件的名称，新旧版本就不会互相连接。
- 线程退订和 Codex 升级后的处理见[修复 spec](codex-delegation-fixes.md) 的 F7、F8。

直连时如果 oz 被强制结束，app-server 通常因标准输入关闭而退出，但不保证立即退出。

## 6. 委派深度

`OZ_DEPTH` 不能只靠进程环境传递：Broker 的环境在首次启动时就固定了，用户配置 `shell_environment_policy.inherit = "core"` 时还会过滤掉 `OZ_*`。所以 oz 在启动和恢复线程时写入 `shell_environment_policy.set.OZ_DEPTH`。实测它按线程生效，并与用户已有的 `set` 条目合并。

## 7. 失败与实际模型

- `codexErrorInfo` 有字符串和对象两种形态，对象形态以键名区分，如 `{ "httpConnectionFailed": { "httpStatusCode": 502 } }`。
- 只按最终轮次判定失败。`willRetry: true` 的错误是过程事件，之后可能重试成功。
- 实际模型和推理档的来源见[修复 spec](codex-delegation-fixes.md) 第 3 节。
