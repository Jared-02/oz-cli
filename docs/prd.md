# Oz — 产品需求文档（PRD）

> **项目命名**：**Oz**（CLI：`oz`，Claude Code 插件命令命名空间：`/oz:*`，GitHub 仓库建议名：`oz-cli` 或 `oz`）  
> **文档状态**：定稿 
> **基准仓库**：`openai/codex-plugin-cc`（当前版本 `1.0.6`）  
> **目标形态**：以**宿主无关的独立 CLI + 可插拔 Adapter 架构**为核心，为 **Claude Code 保留轻量 Plugin 外壳**（提供会话隔离 Hook、命令命名空间与插件分发），同时保持核心能力与通用 Skill 的独立性，支持未来向 `CC ↔ Codex ↔ agy` 网状热插拔演进。

---

## 1. 背景与核心痛点

官方 `openai/codex-plugin-cc` 提供了成熟的 Codex App Server 封装与本地任务管理骨架，但在高频工程协作中存在以下结构性摩擦：

1. **强制 `approvalPolicy: "never"` 束缚外部 Agent 手脚**：官方实现在创建与恢复线程时硬编码 `approvalPolicy: "never"` 且默认无外网访问，无法利用 Codex 原生的 Auto 审批（`approvalsReviewer: "auto_review"`）与按需网络访问。当委派任务需要查询远端文档、API 或工作区外信息时，主 Agent 不得不先将数据手动拷贝到本地工作区，流程割裂且效率低下。
2. **存在主动委派诱导与非预期额度消耗**：官方 `codex-rescue` 子 Agent 与 `Stop` Hook 存在主动接管和自动循环审查机制，容易在未经用户明确要求时消耗外部订阅额度。
3. **会话复用交互过于机械**：每次后续委派都强制通过 `AskUserQuestion` 打断用户选择“续接或新开”；同时中间夹了一层禁止思考的纯转发子 Agent（`codex-rescue`），既增加延迟与 Token 消耗，又剥夺了拥有完整上下文的主 Agent 自主决策的能力；且仅支持 `--resume-last`，无法在一对多会话场景下精确续接。
4. **配置覆盖与硬编码校验**：官方硬编码覆盖了 `approvalPolicy` 与 `sandbox`，破坏了用户 `~/.codex/config.toml` / `.codex/config.toml` 的原生配置继承；同时硬编码校验 `effort` 枚举与模型别名，面对新模型与新推理档位缺乏前向兼容性。
5. **宿主与后端强耦合**：状态存储、任务结构、脚本逻辑与 Claude Code / Codex 深度绑定，难以在未来热插拔接入其他后端（如 `agy`、`claude`）或其他宿主（Codex / `agy` 反向唤起 CC）。

---

## 2. 产品定位与 AI-Native 设计原则

### 2.1 产品定位

**`oz`**（Claude Code 插件命令命名空间 `/oz:*`）是面向多 Agent 协作的**通用外部 Agent 委派执行与会话管理层**：主 Agent 负责规划、路由判断、验收与整合；外部 Agent 负责独立执行高强度编码、调研或审查任务（显式召唤出场、脱手后台运行、精准回传结果）。

### 2.2 AI-Native 设计原则

1. **Agent-as-Operator（主 Agent 一等公民）**：CLI 接口与返回值面向主 Agent（LLM）设计——指令幂等、输出结构化（支持 `--json` 与精简 Markdown 双形态）、错误可归因，不强迫人类通过弹窗做机械路由。
2. **Bridge, Not Gate（只加固桥，不设卡口）**：Oz 是主 Agent 与外部 Agent 之间的桥。桥只负责加固——可靠传输（不丢、不串、不崩）、如实透传（审批拒绝、外部 Agent 提问、失败原因原样带回）、原生能力直通（参数与配置透传）。除“是否委派”由用户决定外，其余判断（是否放行、如何应对拒绝、前台还是后台、如何呈现结果）全部交给两端模型与各 CLI 原生机制（如 Codex auto reviewer）。Oz 不向外部 Agent 注入行为约束、不加业务校验、不在命令与 Skill 中规定主 Agent 的呈现与决策方式；仅保留委派深度熔断作为防失控的保险丝（见 5.6）。
3. **Explicit Consent（严格显式委派，零偷跑）**：仅在用户通过斜杠命令或自然语言明确要求委派外部 Agent 时触发，绝不自动委派。
4. **Context Window Economy（上下文窗口经济性）**：主 Agent 默认只接收高信噪比摘要（最终结论、改动文件清单、审批拒绝原因、外部 Agent 提问、失败分类、`jobId` / `remoteSessionId` / 原生续接命令）；完整事件流与工具执行日志全部落盘按需检索。
5. **Native-First Inheritance（原生能力与配置优先）**：直接复用本机已有 CLI 登录凭据与订阅额度，不引入额外 API Key 或中转；参数未显式指定时透传缺省值，100% 继承各 CLI 原生配置（如 `.codex/config.toml`）；权限控制依托各 Agent 原生自动审批，不自造脆弱的命令白名单。
6. **Host-Native Async（复用宿主原生异步通知）**：在支持原生后台任务的宿主（如 Claude Code `Bash(run_in_background: true)`）中直接利用宿主原生完成回调，消除轮询；同时保留独立后台 worker 作为无回调宿主的降级方案。
7. **Pluggable & Symmetric Boundary（面向热插拔的对称边界）**：Core 层不出现宿主名或后端协议硬编码，天然隔离 **Host 接入层 / Core 编排层 / Target Adapter 层**，并内建委派深度熔断。

---

## 3. 范围定义（Scope & Non-Goals）

### 3.1 当前交付范围（In Scope）

- **Core 引擎（`oz` CLI）**：宿主无关、目标无关的任务调度、可靠的持久化状态、一对多会话映射、低上下文结果渲染、失败分类、委派深度熔断。
- **Codex Target Adapter（基于 App Server）**：保留并重构现有 JSON-RPC App Server 与 Broker 架构，升级默认 `auto` 审批策略、网络访问控制、`auto_review` 拒绝事件捕获、`ServerRequest` 逐类兜底、外部 Agent 提问透传、失败分类（`codexErrorInfo`）、`native` 原生配置透传、任意 Model ID / Effort 透传、原生 `review` 与对抗式审查，以及 Claude 会话转交（`transfer`）。
- **Claude Code Plugin 外壳（薄接入层）**：保留 `.claude-plugin` 插件框架，提供 `SessionStart` / `SessionEnd` 生命周期 Hook（多窗口会话自动隔离、`oz` 命令 `PATH` 注入、会话结束时停止本会话运行中任务）、`/oz:*` 斜杠命令集与通用显式委派 `SKILL.md`。
- **完整单测与契约测试**：覆盖权限映射、配置继承、一对多精确续接、续接沿用原权限、拒绝事件解析、`ServerRequest` 逐类兜底、外部 Agent 同步/异步提问、失败分类、并发写状态、会话互斥、Broker 双向断线收尾与深度熔断；测试运行前清理 `OZ_*` / `CLAUDE_*` / `CODEX_COMPANION_*` 环境变量，避免宿主环境泄漏（现有测试在装有该插件的 Claude Code 会话中即因此失败 4 例）。

### 3.2 预留扩展能力（架构就绪，不在首批实现）

- **首版刻意预留**：首版只实现 Codex，但 Adapter 契约、`JobRecord`、状态存储与渲染层不得出现 Codex 专属字段或假设（如 `threadId` 一律泛化为 `remoteSessionId`），保证新增 Adapter 时无需改动 Core。
- **新增 Target Adapter**：`adapters/agy.mjs`（基于 `agy -p --output-format stream-json --mode auto --no-server -r <id>`；`--no-server` 避免接入共享 `agy server` 后丢失委派深度环境变量，见 5.6）、`adapters/claude.mjs`（基于 `claude -p --output-format stream-json --resume <id>`），以及从用户目录动态加载外部 Adapter。
- **新增 Host 接入**：为 Codex CLI、Antigravity CLI（`agy`）提供薄 `SKILL.md` 接入层，实现 `CC ↔ Codex ↔ agy` 任意双向/网状唤起。

### 3.3 明确不做（Non-Goals）

- **不做**自动选择/自动路由外部 Agent（避免隐式消耗用户订阅额度）。
- **不做**主动委派诱导、不做 `Stop` Hook 自动审查循环、不做强制子 Agent 转发包装层。
- **不做**桥上卡口：不向外部 Agent 自动注入行为约束（如 `readonly` 时追加“只读”提示）、不提供 `oz approve` 一类逐项放行命令、不在 CLI 层限制主 Agent 选择的权限模式。
- **不做**特定模型版本的 Prompt 重写 Skill 绑定（如 `gpt-5-4-prompting`）。
- **不做**内置 Git Worktree 管理器（交由宿主如 Claude Code 原生 Worktree 能力或用户显式 `--cwd` 处理）。
- **不做**复杂任务 DAG 编排、多 Agent 自主群聊协商、常驻外部守护服务或自建命令白名单。
- **不做**强制自动安装外部 CLI（`setup` 仅检测环境并给出清晰指引）。

---

## 4. 总体架构设计

### 4.1 三层解耦架构

```mermaid
flowchart TD
    subgraph HostLayer["1. Host 接入层（薄包装）"]
        CC["Claude Code Plugin\n- .claude-plugin/plugin.json\n- hooks (SessionStart / SessionEnd)\n- commands (/oz:*)\n- skills/oz/SKILL.md"]
        FutureHosts["未来宿主（Codex / agy）\n- 通用 SKILL.md（直接调用 Core CLI）"]
    end

    subgraph CoreLayer["2. Core 编排层（oz CLI，宿主/目标无关）"]
        CLI["统一命令入口\nrun | review | sessions | status | result | cancel | setup | transfer"]
        Store["状态与日志存储\nJobRecord（单任务文件 · 原子写）· Host↔Target 一对多映射 · NDJSON/文本日志"]
        Guard["委派深度熔断\nOZ_DEPTH / OZ_MAX_DEPTH"]
        Registry["Adapter Registry\n统一契约注册与路由"]
    end

    subgraph AdapterLayer["3. Target Adapter 层（热插拔后端）"]
        CodexAdapter["Codex Adapter\n(App Server JSON-RPC + Idle-TTL Broker)"]
        FutureAdapters["未来 Adapter\n(agy Headless CLI / claude -p / 自定义)"]
    end

    CC --> CLI
    FutureHosts --> CLI
    CLI --> Store
    CLI --> Guard
    CLI --> Registry
    Registry --> CodexAdapter
    Registry --> FutureAdapters
```

### 4.2 Claude Code Plugin 保留的边界约束

Claude Code Plugin 外壳严格保持“**极薄、零业务逻辑**”：

| 职责 | 归属层 | 说明 |
|---|---|---|
| 注入 `OZ_HOST=claude`、`OZ_HOST_SESSION_ID`、`OZ_TRANSCRIPT_PATH`，并将 `${CLAUDE_PLUGIN_ROOT}/bin` 加入 `PATH` | CC Plugin (`SessionStart` Hook，经 `CLAUDE_ENV_FILE`) | 同一仓库多开 CC 窗口时自动会话隔离；Bash 中可直接调用 `oz`，宿主无关的 Skill 无需写死插件路径 |
| 会话结束时终止当前会话仍在运行的任务并标记为 `cancelled` | CC Plugin (`SessionEnd` Hook) | **保留**任务记录与会话映射（供之后续接）；**不关闭**按工作区共享的 Broker（可能正服务同仓库其他 CC 窗口），Broker 由自身 Idle-TTL 回收 |
| 提供 `/oz:*` 斜杠命令补全与插件市场安装分发 | CC Plugin (`commands/` + `plugin.json`) | 所有命令直接调用 Core CLI，不含复杂路由逻辑 |
| 显式触发规则 + 会话复用决策启发 + 运行事实说明 | 通用 `SKILL.md` | 写为宿主无关文案，未来可直接复用到 Codex / `agy`；只陈述事实（如前台时长上限、结果字段含义），不规定主 Agent 的呈现与决策方式 |
| 所有任务执行、状态持久化、权限映射、协议适配 | Core CLI + Adapters | 不读取任何强绑定 `CLAUDE_*` 才能工作的逻辑（仅作为可选输入） |

---

## 5. 核心功能需求

### 5.1 显式委派与触发约束

- **零诱导原则**：
  - 移除 `agents/codex-rescue.md` 及所有鼓励主动委派的提示词。
  - 移除 `stop-review-gate-hook.mjs` 与 `Stop` Hook。
  - `SKILL.md` 的 `description` 与正文必须明确规定：**仅当用户显式调用 `/oz:*` 或在自然语言中明确点名使用外部 Agent（如“让 Codex 来查/改”、“叫 Oz 派 Codex”）时才调用本工具**。
- **主 Agent 直调**：主 Agent 直接通过 Bash 工具调用 Core CLI，不再经过额外的转发子 Agent，确保主 Agent 完整掌握上下文、任务 ID、进度和失败信息。
- **命令与 Skill 不设卡口**：`/oz:*` 命令文件只负责把参数交给 Core CLI，删除现有命令中“原样返回、不得评论”“只审不改”“必须弹窗确认”等约束；结果如何呈现、是否继续行动由主 Agent 自行判断。

---

### 5.2 权限模式与自动审批体系（核心改造）

彻底移除硬编码的 `approvalPolicy: "never"`，建立统一的四档语义权限模式，**默认使用 `auto`**。

#### 5.2.1 权限模式定义与后端映射

| 权限模式 (`--mode`) | 语义定位 | Codex App Server 映射（已基于 `codex-cli 0.179.0` 验证） | 未来 `agy` 映射参考 | 典型场景 |
|---|---|---|---|---|
| **`auto`（默认）** | 工作区读写 + 允许按需联网 + 原生 AI 自动审批提权 | `sandbox: "workspace-write"`<br>`approvalPolicy: "on-request"`<br>`approvalsReviewer: "auto_review"`<br>`turn/start.sandboxPolicy`: `{ type: "workspaceWrite", writableRoots: [], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false }` | `--mode auto` | 日常开发、排障、跑测试、查远端文档/API |
| **`readonly`** | 沙箱禁止修改工作区文件，默认允许查远端（可通过 `--network off` 关闭），越权走自动审批 | `sandbox: "read-only"`<br>`approvalPolicy: "on-request"`<br>`approvalsReviewer: "auto_review"`<br>`turn/start.sandboxPolicy`: `{ type: "readOnly", networkAccess: <true\|false> }` | `--mode plan` | 代码审查、只读调研、架构评估 |
| **`native`** | 完全不覆盖权限字段，100% 遵循目标 CLI 本地原生配置 | `sandbox: null`<br>`approvalPolicy: null`<br>`approvalsReviewer: null`<br>`sandboxPolicy: null` | 不传 `--mode` / `--sandbox` | 已在 `.codex/config.toml` 深度定制策略的用户 |
| **`full`**（必须显式指定） | 完全放开沙箱与确认（仅受控环境） | `sandbox: "danger-full-access"`<br>`approvalPolicy: "never"`<br>`sandboxPolicy: { type: "dangerFullAccess" }` | `--dangerously-skip-permissions` | 容器/沙箱内的特殊高权限任务 |

> `readonly` 只设置沙箱，不向外部 Agent 注入额外的“只读”提示；越权请求由 auto reviewer 结合任务上下文判断是否放行（原则 2）。据实测，auto reviewer 相当保守：任务上下文表明只读时，写操作不会被放行。

#### 5.2.2 独立网络开关与附加目录

- 支持 `--network <on|off>` 覆盖当前模式下的网络访问策略（例如 `readonly --network off` 做纯离线审计，或 `auto --network off` 禁网开发）；`native` 模式下未显式传入则不覆盖。
- 支持 `--add-dir <path>`（可重复），映射为 Codex 可写根目录，允许委派任务读写工作区之外指定的关联目录（如 monorepo 外部依赖或共享配置目录）；与用户 `config.toml` 中已有的 `writable_roots` 合并而非覆盖。
- 协议落点（基于 `codex-cli 0.179.0` 实测）：
  - `auto` 的网络与附加目录既可在 thread 级设置（`thread/start` / `thread/resume` 的 `config["sandbox_workspace_write.network_access"]` 与 `config["sandbox_workspace_write.writable_roots"]`），也可在 `turn/start.sandboxPolicy` 中设置；
  - `readonly` 的网络**只能**通过 `turn/start.sandboxPolicy: { type: "readOnly", networkAccess }` 设置，thread 级无对应配置项；
  - 原生审查 `review/start` 不接受任何沙箱参数，网络访问沿用线程沙箱（默认关闭），审查中的联网请求交由 auto reviewer 判断；原生审查传入 `--network` 不报错，结果中注明未生效；
  - `readonly` 没有可写根目录的概念，传入 `--add-dir` 不报错，结果中注明未生效。

#### 5.2.3 审批与交互请求的透传（必须项）

1. **捕获 Auto-Review 通知**：
   - 在 Codex Adapter 中监听 `item/autoApprovalReview/started` 与 `item/autoApprovalReview/completed`。
   - 当 `review.status` 为 `"denied"`、`"timedOut"` 或 `"aborted"` 时，结构化记录 `{ reviewId, status, riskLevel, userAuthorization, rationale, action, decisionSource }` 到任务记录的 `denials[]` 数组，并在最终输出中醒目呈现给主 Agent（严禁静默失败）。
   - 协议将该通知标注为 `[UNSTABLE]`（shape is expected to change soon）：解析必须宽松，字段缺失不报错，并在 `denials[].raw` 中保留原始载荷；`autoApprovalReview/strictReviewRequired` 与 `guardianWarning` 通知写入日志。
2. **`ServerRequest` 逐类兜底**：
   - 当用户账号/自定义 Provider 不支持 `auto_review`，或某类请求仍被 App Server 下发到客户端时，禁止像旧版那样一律回 `-32601 Unsupported server request`，而是按各请求的协议格式返回拒绝：

     | 请求 | 拒绝响应 |
     |---|---|
     | `item/commandExecution/requestApproval`、`item/fileChange/requestApproval` | `{ decision: "decline" }` |
     | `item/permissions/requestApproval` | `{ permissions: {}, scope: "turn" }`（该请求没有 decline 选项，以授予空权限表示拒绝） |
     | `mcpServer/elicitation/request` | `{ action: "decline", content: null, _meta: null }` |
     | 旧版 `execCommandApproval` / `applyPatchApproval` | `{ decision: { denied: { rejection: "<原因>" } } }` |
     | `item/tool/requestUserInput` | 见第 3 点 |
     | `item/tool/call`、`account/chatgptAuthTokens/refresh`、`attestation/generate` | 保留 JSON-RPC error（本客户端未注册对应能力，正常不会触发） |

   - 每次兜底都在 `denials[]` 中记录 `status: "unhandled_request"`、请求方法与原始请求摘要，并附诊断信息：“当前账号/配置可能未启用自动审批或触发了交互式确认，已按协议拒绝”。
   - **Broker 必须转发 `ServerRequest`**：现有 Broker 内部连接与客户端共用同一基类，会自行应答 `-32601`，请求到不了发起任务的客户端，`denials[]` 将永远为空。改造后 Broker 将 `ServerRequest` 转发给当前流所属的 socket，并把应答回传 App Server。
3. **外部 Agent 提问**：Codex 有两条提问通道，都要透传。
   - **异步提问**：`agentMessage` 项带 `delivery: "async"` 与 `questions`（每项含 `title`、`options`），外部 Agent 提问后继续工作，无需应答。Oz 将其收集到 `pendingQuestions[]`（`delivery: "async"`）。
   - **同步提问**（`item/tool/requestUserInput`，带 `isBlocking` 标志）：任务运行期间主 Agent 不在环内（宿主原生后台任务仅在进程退出时通知），桥无法同步取得主 Agent 的回答。无论是否阻塞，统一立即如实应答，按协议结构返回 `{ answers: { [questionId]: { answers: ["委派方当前无法同步作答，问题已转交，将在本轮结束后答复"] } } }`，由外部 Agent 自行决定继续其他工作、基于假设推进或收尾提问。问题记录到 `pendingQuestions[]`（`delivery: "sync"`，含 `header`、`question`、`isBlocking`，选项保留 `label` 与 `description`）。该请求在协议中标注为 EXPERIMENTAL。实测（`codex-cli 0.179.0`，`experimentalApi: false`）：要求 Codex 提问时，它调用 `request_user_input_async`，以 `delivery: "async"` 的 `agentMessage` 下发，未出现 `item/tool/requestUserInput`；同步通道仍按上述格式应答，以防协议下发。异步提问项的 `phase` 为 `final_answer`，但轮次随后继续，任务结束只能以主线程的 `turn/completed` 为准。
   - 两类问题都在最终输出中列出，主 Agent 通过 `--resume <job-id>` 以自然语言作答。
4. **如实回报**：被拒或提问的任务必须如实回报原因、部分进展与外部 Agent 的最终答复原文，不做额外裁决。

#### 5.2.4 拒绝后的自然语言往返

Oz 不提供逐项放行命令，也不替任何一方裁决。auto reviewer 拒绝后的处理按以下链路自然完成：

1. 外部 Agent 在单轮内自行处理拒绝：检查是否真的做错、换一种能被批准的方式、尝试其他实现路径、反思被拒原因。Oz 只把每次拒绝记入 `denials[]`。
2. 实在无法继续时，外部 Agent 结束本轮，并在最终答复中说明需要同意执行什么。
3. Oz 返回外部 Agent 的最终答复原文与 `denials[]`（含 `action`、`rationale`、`riskLevel`、`userAuthorization`）。
4. 主 Agent 自行决断；决断不了则以自然语言询问用户。
5. 主 Agent 以 `oz run --resume <job-id> "<用户同意执行 X 的说明与理由>"` 续接同一会话（沿用原任务权限设置，见 5.3.1）。
6. auto reviewer 从会话上下文中看到用户授权（协议中 `userAuthorization` 取值为 `unknown | low | medium | high`），自行决定是否放行。

> 在外部 Agent 看来，“用户”就是主 Agent：主 Agent 转述的同意，auto reviewer 无法分辨真伪。这是桥的固有属性，依赖主 Agent 如实转述，与信任两端模型的原则一致。

---

### 5.3 主 Agent 自主会话管理（新开 vs. 复用）

#### 5.3.1 取消弹窗，赋予主 Agent 精确控制权

- **移除**所有强迫用户回答“Continue / Start new”的 `AskUserQuestion` 交互。
- **一对多会话映射**：同一 `hostSessionId`（如单个 Claude Code 会话）下允许并行或交替维护多个外部 Agent 会话，每个任务持久化 `{ jobId, target, remoteSessionId, title, summary, status, mode, model, effort, updatedAt }`。
- **精确续接参数**：
  - `--resume <job-id|remote-session-id>`：精确续接指定任务/会话（彻底避免 `--last` 在多任务下串线）。
  - `--resume-last`：快捷续接当前宿主会话下该目标 Agent 最近一次可续接的会话。
  - `--fresh`：强制新建独立外部会话。
- **续接语义**：
  - 续接时默认沿用原任务的 `cwd`、`workspaceRoot`、`mode`、`network`、`addDirs`、`model`、`effort`（原为 `null` 的继续为 `null`），仅显式参数（含 `--cwd`）覆盖。否则会话会在当前进程目录执行、权限回落到 `config.toml` 默认值，例如在主仓库续接 worktree 任务时在错误目录改文件，或 `readonly` 审查会话被续接后变为可写。
  - `--resume` 的取值必须是 `job-…` 形式的任务 ID 或外部会话 ID（UUID），否则报参数错误，避免把 `--resume 继续修` 中的任务文本误当作 ID。
  - **会话互斥**：两个进程不能同时驱动同一外部会话（协议中恢复运行中的线程会重新加入该线程，`turn/start` 会向活跃轮次追加输入，导致串线）。以 `(target, remoteSessionId)` 为单位建锁文件，启动前以 `O_EXCL` 原子创建占用，任务进入终态后释放；`--resume <job-id>`、`--resume <remoteSessionId>`、`--resume-last` 三种入口统一走该锁。占用失败时拒绝续接，错误信息只陈述事实。持锁进程已死视为陈旧锁，回收过程本身也必须互斥，避免两个竞争进程先后判定失效、后者误删或移走前者刚建立的新锁。
  - 原生审查线程为临时线程（`ephemeral: true`），不可续接，其 `resumeCommand` 为 `null`。
- **轻量会话视图（`sessions` 子命令）**：
  - 提供 `oz sessions [--target <name>] [--limit 10] [--json]`，以极低 Token 成本（每行 1 条：`jobId | target | status | updatedAt | summary`）列出当前宿主会话关联的近期外部会话，供主 Agent 在上下文压缩后或需要多线切换时快速查询。

#### 5.3.2 写入 `SKILL.md` 的极简决策引导

在 Skill 中仅保留少量高信噪比决策原则，由主 Agent 结合当前对话上下文自主选择 `--resume <id>` 或 `--fresh`：

- **用户显式指定最高优先**：用户明确说“接着刚才的/继续修”或传入 `--resume` → 复用；用户明确说“新开一个/重新查”或传入 `--fresh` → 新开。
- **默认复用同一会话（`--resume <job-id>`）**：继续同一功能开发或同一 Bug 定位、基于刚产出的审查意见继续修改、对上次调研结果追问细节（复用外部 Agent 的文件读取与推理上下文）。
- **默认新开独立会话（`--fresh`）**：切换到无关模块或全新任务、请求独立/对抗式第二意见审查（避免锚定偏差）、同时并行派发多个互不依赖的任务、或上一次会话已异常损坏/上下文过长跑偏。

---

### 5.4 Model ID、推理强度与 `.codex` 原生配置继承

#### 5.4.1 三层配置优先级（原生兜底，零冲突）

对于 `model`、`effort`（以及 `mode`、`network`），遵循严格的三层覆盖链：

1. **单次调用显式参数（最高优先级）**：用户在命令或自然语言中指定的 `--model <id>`、`--effort <level>`、`--mode <mode>`、`--network <on|off>`。
2. **可选的轻量插件/CLI 默认配置（中间层，默认不存在）**：支持用户按需在 `~/.config/oz/config.json` 或 `<repo>/.oz.json` 中为特定 `target` 覆写默认值（例如仅在委派时想固定某个模型，而不影响日常直接敲 `codex`）。未配置时直接跳过本层。`<repo>/.oz.json` 优先于用户级配置，但其中的 `mode: "full"` 不生效（只接受显式参数或用户级配置）：克隆来的仓库不应能在用户不知情时把委派切换到无沙箱模式，与 Codex 只对受信任项目加载项目级配置同理。
3. **目标 CLI 原生配置继承（默认兜底）**：
   - 当 `model` 未在 1、2 层指定时，向 Codex App Server 传递 `model: null` → **原生自动继承** `~/.codex/config.toml` 与受信任项目下的 `<repo>/.codex/config.toml` 中的 `model`。
   - 当 `effort` 未在 1、2 层指定时，向 Codex App Server 传递 `effort: null` → **原生自动继承** `.codex/config.toml` 中的 `model_reasoning_effort`。
   - 当 `--mode native`（或配置默认 `native`）时，权限相关字段全部传 `null` → **原生自动继承** `.codex/config.toml` 中的 `approval_policy`、`sandbox_mode`、`approvals_reviewer`。

#### 5.4.2 透传与去硬编码

- **移除硬编码枚举拦截**：移除 `VALID_REASONING_EFFORTS` 强校验与硬编码模型别名表；`--model` 与 `--effort` 接受任意非空字符串并原样透传给目标 Adapter，由各 CLI/App Server 自身校验并返回原生错误，确保天然兼容未来新模型与新推理档位（如 `xhigh`、`max` 等）。
- 如需快捷别名（如 `spark`），仅作为可选的用户配置 `aliases`，不写死在核心校验路径中。

---

### 5.5 异步执行、并发与低上下文回传

#### 5.5.1 双轨后台机制

1. **宿主原生后台（Claude Code 推荐默认方式）**：
   - 对于耗时任务（长调研、多文件重构、深度审查），主 Agent 使用 Claude Code 原生 `Bash(..., run_in_background: true)` 运行 Core CLI 前台命令。
   - **优势**：任务结束时 Claude Code 原生回调唤醒主 Agent，无需轮询、无需自研通知守护进程；同时任务全过程依然写入 Core 状态文件，可随时用 `/oz:status` 查看实时阶段与日志路径或用 `/oz:cancel` 中断。
   - **运行事实**（写入 `SKILL.md`，由主 Agent 自行取舍前台或后台）：Claude Code 前台 Bash 单次最长 10 分钟，超时进程会被终止。
2. **独立 Detached Worker（`--background`）**：
   - 保留 Core CLI 自身的 `--background` 脱离模式，供不支持原生后台回调的宿主或用户手动脚本调用，返回 `jobId` 后可通过 `status` / `result` / `cancel` 管理。
   - 先写入包含完整 `request` 的任务记录，再启动 worker（现有实现先启动 worker 后写入请求，worker 抢先读取时会直接退出，任务永久停在 `queued`）。
3. **孤儿任务检测**：`status` / `sessions` / `result` 读取任务时检查 `pid` 是否存活；记录为 `queued` / `running` 但进程已不存在的任务标记为 `failed`，`failureKind: "orphaned"`（覆盖 worker 启动失败、前台超时被杀、宿主崩溃等场景）。
4. **取消（单写者）**：任务文件只由任务所属进程写入，`oz cancel` 不与之并发写，否则所属进程随后的写入会把 `cancelled` 覆盖为 `completed`。
   - `oz cancel` 通知所属进程中止：POSIX 发送 `SIGTERM`，所属进程经 Adapter 中断远端轮次（Codex 在自身连接上发 `turn/interrupt`），写入 `cancelled` 终态后退出；Windows 无法优雅通知，直接结束进程树。
   - `oz cancel` 等待所属进程退出，超时则强制结束。仅当所属进程退出时仍未写入终态，才由 `oz cancel` 写入 `cancelled`，并调用 Adapter 的 `cancel(job)` 做进程外兜底。
   - 信号必须能送达非进程组长：宿主原生后台运行的 `oz` 进程不一定是进程组长，而现有 `terminateProcessTree` 在 `kill(-pid)` 返回 `ESRCH` 后直接放弃，不再尝试 `kill(pid)`（已实测）。现有直连模式的 `interruptAppServerTurn` 另起一个 App Server 去中断别的进程中的轮次，也无法生效。
   - `SessionEnd` 取消本会话运行中任务时走同一路径（Claude Code 中所有 `SessionEnd` Hook 共享 1.5 秒预算；来不及写入终态的任务由孤儿检测兜底）。
   - 已知边界（实测，`codex-cli 0.179.0`）：`turn/interrupt` 使轮次以 `interrupted` 中止，但外部 Agent 已启动的命令进程不随之结束。直连路径下 Oz 关闭 App Server 时沙箱进程随之退出；Broker 路径下该进程持续到自行结束或 Broker 退出。协议的 `command/exec/terminate` 只作用于客户端自己发起的 `command/exec`，无法终止 Agent 启动的命令。

#### 5.5.2 Broker 生命周期改进

- 复用官方 `app-server-broker.mjs` 加速同仓库连续调用，并保留并发忙时自动降级直连（`BROKER_BUSY_RPC_CODE` → direct spawn）以原生支持多 Codex 任务并行。
- 为 Broker 增加 **空闲自动退出机制（Idle TTL，例如默认 5 分钟无活跃连接/流自动退出）**，不再强依赖 `SessionEnd` Hook 清理进程，确保跨宿主与异常崩溃场景下无僵尸进程泄漏。
- `SessionEnd` 不再关闭共享 Broker：Broker 按工作区共享，可能正服务同仓库其他 Claude Code 窗口的运行中任务（现有实现会将其打断）。
- Broker 转发 `ServerRequest` 并回传应答（见 5.2.3）；通知与 `ServerRequest` 按各自实际携带的关联字段路由给所属客户端，而不是简单发给当前 socket。v2 请求与通知按 `threadId` / `turnId`（`mcpServer/elicitation/request` 的 `turnId` 可为 `null`，此时按 `threadId`），旧版 `execCommandApproval` / `applyPatchApproval` 按 `conversationId`。无法关联到任何客户端的请求，由 Broker 按 5.2.3 的拒绝格式直接兜底应答，不得悬而不答。
- **双向断线收尾**：
  - 下游（客户端）断开：Broker 中断该客户端所属的 turn（`turn/interrupt`）并清理其未决 `ServerRequest`，该 turn 的后续通知不得转给其他客户端（现有实现只清除 socket 归属，Codex 会在无人跟踪的情况下继续改文件）。
  - 上游（App Server）退出：直连与 Broker 两条路径都要立即以失败结束等待中的任务，写入终态与失败原因（`failureKind: "runtime_exited"`）。现有 `captureTurn` 的 `rejectCompletion` 从未被调用：Broker 路径下客户端会一直等待；直连路径下 Node 进程可能在未写入终态时退出，孤儿检测虽能兜底，但会丢失失败原因。直连模式下 Oz 被杀后，App Server 子进程通常因 stdin EOF 退出，但不保证立即退出。

#### 5.5.3 低上下文输出规范

主 Agent 每次执行完成默认收到结构化精简输出（支持 `--json` 机器可读与紧凑 Markdown 两种格式）：

```markdown
# Oz Result (codex | job-abc123)
- Status: completed | failed | cancelled
- Failure: <failureKind>（仅失败时展示，见 8.1）
- Mode: auto (network: on) | Model: <actual-or-inherited> | Effort: <actual-or-inherited>
- Session: <remoteSessionId> (Resume natively: `codex resume <remoteSessionId>`；临时线程不展示)
- Touched files: src/auth.ts, tests/auth.test.ts
- Approval denials: (仅存在拒绝时展示：action + riskLevel + userAuthorization + rationale)
- Pending questions: (仅外部 Agent 提问时展示：question + options)
- Log: /path/to/job-abc123.log

## Output
<外部 Agent 最终答复原文>
```

- 过程事件、命令完整 stdout/stderr、推理摘要明细全部写入磁盘日志文件，主上下文默认不注入过程噪音，按需通过 `result <job-id> --verbose` 或读取日志文件查看。
- `Touched files` 来自外部 Agent 的文件变更事件，通过 shell 命令修改的文件不在其中（用 git 前后对比补全见 Backlog）。

---

### 5.6 委派深度熔断（防失控保险丝）

外部 Agent 可以继续委派其他 Agent（例如 `claude -> codex -> agy`）。如同老板委派一件事只关心结果，不关心下面的人又找了谁，Oz 不检测环路、不向各层暴露调用链、不干预各层是否继续委派；只设一个深度上限作为熔断保险丝，防止无人察觉的无限递归委派耗尽额度。该上限是“层级预算”：约束的是委派层数，不限制同一层的并行任务数，也不是额度预算。

- 每次启动外部 Agent 时，将 `OZ_DEPTH` 加 1 后注入其执行环境；`OZ_MAX_DEPTH` 默认 `2`（允许 `claude -> codex -> agy`），可通过环境变量或配置文件调整。
- 启动前若 `OZ_DEPTH >= OZ_MAX_DEPTH`，拒绝启动，返回非零退出码与 `failureKind: "depth_limit"`。
- 注入方式需覆盖环境变量会丢失的场景：
  - 共享 Broker 的 App Server 进程环境在首次启动时即固定，且用户配置 `shell_environment_policy.inherit = "core"` 时会过滤 `OZ_*`；Codex 侧改为在 `thread/start` / `thread/resume` 时通过 `config["shell_environment_policy.set"]` 按线程注入（已实测，`codex-cli 0.179.0`：`thread/start` 与 `thread/resume` 的 `config["shell_environment_policy.set.OZ_DEPTH"]` 在共享 Broker 上按线程生效，且与配置层中已有的 `set` 条目合并而非覆盖）。
  - `agy` 默认接入共享的 `agy server`，未来 Adapter 需使用 `--no-server`。
- **宿主身份不下传**：启动外部 Agent（含 Broker 及其 App Server）时，从其环境中移除 `OZ_HOST`、`OZ_HOST_SESSION_ID`、`OZ_TRANSCRIPT_PATH`，只注入 `OZ_DEPTH`。否则外部 Agent 内再调用 `oz` 时会沿用上层宿主的会话 ID，任务记到上层会话名下，出现在其 `sessions` / `status` 中并可能被 `--resume-last` 选中；Broker 的 App Server 环境在首次启动时固定，会把首个调用者的会话 ID 带给之后所有会话的外部 Agent。

### 5.7 状态存储可靠性

现有 `state.json` 采用“读-改-写”且无锁、非原子写入：并行任务会互相覆盖丢失记录，读到半写文件时解析失败返回空状态，下一次写入即覆盖整个索引；`SessionEnd` 还会删除本会话全部任务记录。改造要求：

- **单任务文件为唯一事实来源**：每个任务一个 JSON 文件，写入采用“临时文件 + rename”原子替换；任务列表由扫描目录得到，不再维护易损的集中索引。任务文件包含后台执行所需的完整 `request` 与最终 `output`（答复原文与渲染结果），`result` 与后台 worker 仅依赖任务文件即可还原。
- **全局存储、按宿主会话过滤**：状态目录遵循 `XDG_DATA_HOME`（默认 `~/.local/share/oz/`），Windows 使用 `%LOCALAPPDATA%\oz`，支持 `OZ_HOME` 覆盖；以 `hostSessionId` 为主维度过滤，`workspaceRoot` 仅作为属性，`--cwd` 指向其他目录（如 worktree）的任务同样可见。`hostSessionId` 为 `null`（普通终端，或外部 Agent 内的嵌套调用）时，只看同一 `workspaceRoot` 下 `hostSessionId` 同为 `null` 的任务；`--all` 显示全部。
- **不迁移旧状态**：旧版 `state.json` 与任务文件不导入新存储。
- **记录长期保留**：会话结束不删除任务记录与会话映射。按数量裁剪只作用于终态任务（`completed` / `failed` / `cancelled`），全局保留最近 200 条（可配置）；`queued` / `running` 任务及其日志始终保留、可寻址（现有 `pruneJobs` 不区分状态，会删除运行中的任务及其日志）。更细的日志清理见 Backlog。

---

## 6. 接口与数据契约设计

### 6.1 Core CLI 命令面（`oz`）

```bash
# 核心委派执行
oz run --target <codex|...> \
  [--mode <auto|readonly|native|full>] \
  [--network <on|off>] \
  [--add-dir <path>]... \
  [--model <model-id>] \
  [--effort <level>] \
  [--resume <job-id|remote-session-id> | --resume-last | --fresh] \
  [--cwd <path>] \
  [--prompt-file <path>] \
  [--background] \
  [--json] \
  [prompt]

# 代码审查（支持原生审查与对抗式审查）
oz review --target <codex|...> \
  [--adversarial] \
  [--base <ref>] [--scope <auto|working-tree|branch>] \
  [--mode <readonly|native>] [--network <on|off>] \
  [--model <model-id>] [--effort <level>] \
  [--background] [--json] \
  [focus text]

# 会话与任务管理
oz sessions [--target <name>] [--all] [--limit <n>] [--json]
oz status [job-id] [--all] [--wait] [--timeout-ms <ms>] [--json]
oz result [job-id] [--verbose] [--json]
oz cancel [job-id] [--json]
oz setup [--target <name>] [--json]

# 会话转交（Codex Adapter 可选能力）
oz transfer --target codex [--source <claude-jsonl>] [--json]
```

### 6.2 Claude Code Plugin 斜杠命令面（`/oz:*`）

| 命令 | 说明 | 对应 Core CLI |
|---|---|---|
| `/oz:codex [flags] <task>` | 显式委派任务给 Codex（默认 `auto` 模式，主 Agent 自主决定 `--resume`/`--fresh`） | `oz run --target codex ...` |
| `/oz:review [--target codex] [--adversarial] [--base <ref>] [focus]` | 显式发起只读代码审查 / 对抗式审查 | `oz review ...` |
| `/oz:sessions` | 查看当前会话关联的外部 Agent 会话列表 | `oz sessions` |
| `/oz:status [job-id]` | 查看运行中与近期任务状态 | `oz status` |
| `/oz:result [job-id]` | 获取已完成任务的完整结果与原生续接命令 | `oz result` |
| `/oz:cancel [job-id]` | 取消正在运行的任务 | `oz cancel` |
| `/oz:setup` | 检测已注册后端的 CLI 安装、版本、登录状态与配置继承状态 | `oz setup` |
| `/oz:transfer [--source <jsonl>]` | 将当前 Claude Code 会话整体导入为可续接的 Codex 会话，输出 `codex resume <id>`（与委派主用途关系不大，作为 Codex Adapter 可选能力保留） | `oz transfer --target codex` |

> **自然语言触发**：当用户直接说“让 Codex 帮我修一下登录 bug，用 gpt-5.4 high”时，命中通用 `SKILL.md`，由主 Agent 提取参数并直接调用 `oz run --target codex --model gpt-5.4 --effort high ...`。

### 6.3 通用 `JobRecord` 数据结构

```ts
type FailureKind =
  | "usage_limit"        // 额度/预算耗尽
  | "rate_limit"         // 限流
  | "server_error"       // 服务端错误或过载
  | "unauthorized"       // 未登录或凭据失效
  | "model_not_found"    // 模型不存在
  | "context_window"     // 上下文超长
  | "too_many_denials"   // 审批拒绝次数过多
  | "policy_blocked"     // 内容策略拦截
  | "connection"         // 网络连接失败
  | "cli_unavailable"    // CLI 未安装或缺少运行时
  | "runtime_exited"     // App Server 进程异常退出
  | "orphaned"           // 记录为 queued / running 但进程已不存在
  | "depth_limit"        // 委派深度熔断
  | "other";             // 其他（保留原始错误值）

interface ApprovalDenial {
  reviewId?: string | null;
  status: "denied" | "timedOut" | "aborted" | "unhandled_request";
  riskLevel?: string | null;
  userAuthorization?: string | null; // auto reviewer 评估的用户授权程度
  action?: string | null;            // 动作摘要，原始结构见 raw
  rationale: string | null;          // 协议为 UNSTABLE，载荷缺失时为 null
  source?: string | null;            // decisionSource，或兜底时的请求方法
  raw?: unknown;                     // 原始载荷（协议标注为 UNSTABLE）
  timestamp: string;
}

interface PendingQuestion {
  delivery: "sync" | "async";        // sync: item/tool/requestUserInput；async: agentMessage.questions
  id: string | null;                 // 同步提问的 questionId；异步提问无 ID
  header: string | null;             // 仅同步提问
  question: string;                  // 同步取 question，异步取 title
  options: Array<{ label: string; description: string | null }> | null; // 异步选项仅有 label
  isBlocking: boolean | null;        // 仅同步提问
  timestamp: string;
}

interface JobRecord {
  id: string;                        // e.g. "job-a1b2c3d4"
  host: string;                      // "claude" | "codex" | "agy" | "cli"
  hostSessionId: string | null;      // 来自 OZ_HOST_SESSION_ID 或 --host-session
  target: string;                    // "codex" | "agy" | "claude" | ...
  jobClass: "task" | "review";
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  phase: string | null;
  workspaceRoot: string;
  cwd: string;
  remoteSessionId: string | null;    // Codex threadId / agy conversationId / CC sessionId
  remoteTurnId: string | null;
  resumeCommand: string | null;      // e.g. "codex resume <threadId>"；临时线程为 null
  ephemeral: boolean;                // 临时线程不可续接
  mode: "auto" | "readonly" | "native" | "full";
  network: "on" | "off" | "native";
  addDirs: string[];
  model: string | null;              // 显式请求值；null 表示继承原生配置
  effort: string | null;             // 显式请求值；null 表示继承原生配置
  depth: number;                     // 本任务所处委派深度
  title: string;
  summary: string;
  touchedFiles: string[];
  denials: ApprovalDenial[];
  pendingQuestions: PendingQuestion[];
  failureKind: FailureKind | null;
  errorMessage: string | null;
  request: Record<string, unknown>;  // 完整任务请求（prompt、cwd、mode、network、addDirs、model、effort、续接目标等），供后台 worker 与续接使用
  output: { finalMessage: string; rendered: string; notes: string[] } | null; // 最终答复原文、渲染结果与 Adapter 注明的事实（如参数未生效）
  pid: number | null;
  logFile: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}
```

### 6.4 Target Adapter 统一契约

每个后端 Adapter（如 `adapters/codex.mjs`）必须导出并注册以下标准接口：

```ts
interface TargetAdapter {
  readonly id: string;               // e.g. "codex"
  readonly displayName: string;      // e.g. "Codex CLI"

  checkAvailability(cwd: string): Promise<{ available: boolean; version?: string; detail: string }>;
  checkAuth(cwd: string): Promise<{
    authenticated: boolean;
    provider?: string;
    detail: string;
    config?: Record<string, { value: unknown; source?: unknown }>; // 供 setup 展示生效配置及其来源层
  }>;
  formatConfigSource?(source: unknown): string; // 可选：把目标 CLI 的配置来源层渲染为可读文本；未实现时 setup 输出原始 JSON

  runTask(request: AdapterTaskRequest, callbacks: AdapterCallbacks): Promise<AdapterTaskResult>;
  runReview?(request: AdapterReviewRequest, callbacks: AdapterCallbacks): Promise<AdapterReviewResult>;
  cancel(job: JobRecord): Promise<{ cancelled: boolean; detail: string }>;

  formatResumeCommand(remoteSessionId: string): string;

  // 可选：将宿主会话整体转交给目标（当前仅 Codex 实现，对应 transfer）
  importHostSession?(request: { cwd: string; sourcePath: string }): Promise<{ remoteSessionId: string; resumeCommand: string }>;
}

interface AdapterTaskRequest {
  jobId: string;
  cwd: string;
  workspaceRoot: string;
  prompt: string;
  mode: "auto" | "readonly" | "native" | "full";
  network: "on" | "off" | "native";     // Core 已解析：显式值；否则 native 模式为 "native"，其余为 "on"
  addDirs: string[];                     // 绝对路径
  model: string | null;                  // null 表示继承原生配置
  effort: string | null;                 // null 表示继承原生配置
  resumeRemoteSessionId: string | null;  // null 表示新建会话
  outputSchema: object | null;           // 对抗式审查使用；不支持的 Adapter 忽略并在 notes 中注明
  depth: number;                         // 注入外部 Agent 的 OZ_DEPTH（已加 1）
  env: Record<string, string>;           // 已移除宿主身份变量（见 5.6）
  signal: AbortSignal;                   // 取消（见 5.5.1）：Adapter 中断远端轮次后以 cancelled 返回
}

// 仅用于目标 CLI 的原生审查
interface AdapterReviewRequest {
  jobId: string;
  cwd: string;
  workspaceRoot: string;
  target: { scope: "working-tree" } | { scope: "branch"; baseRef: string };
  focusText: string | null;              // Codex 映射为 { type: "custom", instructions }：审查范围说明加 focus 原文
  mode: "readonly" | "native";
  network: "on" | "off" | "native";
  model: string | null;
  effort: string | null;
  depth: number;
  env: Record<string, string>;
  signal: AbortSignal;
}

interface AdapterCallbacks {
  onProgress(event: { message: string; phase?: string | null }): void; // 写日志并更新 phase
  onLog(title: string, body: string): void;                            // 只写日志的完整内容块
  onEvent(event: unknown): void;                                       // 原始协议事件，逐行写入 <job>.events.ndjson
  onRemoteSession(ids: { remoteSessionId: string; remoteTurnId: string | null; network?: "on" | "off" }): void;
  // 一旦得知即回报，供会话锁、取消与续接使用；network 为目标侧实际生效的网络（如原生审查沿用线程沙箱），由 Core 写回记录
  onDenial(denial: ApprovalDenial): void;
  onQuestion(question: PendingQuestion): void;
}

interface AdapterTaskResult {
  status: "completed" | "failed" | "cancelled";
  remoteSessionId: string | null;
  remoteTurnId: string | null;
  ephemeral: boolean;
  finalMessage: string;                  // 外部 Agent 最终答复原文
  touchedFiles: string[];
  failureKind: FailureKind | null;
  errorMessage: string | null;           // 原始错误信息
  notes: string[];                       // 参数未生效等事实，如“--network 对原生审查未生效”
}

type AdapterReviewResult = AdapterTaskResult;
```

- 审批拒绝与外部 Agent 提问经回调实时上报，Core 立即写入任务文件，进程中途退出也不丢失；结果中不再重复。
- 预期内的失败（模型侧错误、App Server 退出、取消）以结果返回并给出 `failureKind`；Adapter 抛出的异常由 Core 记为 `failureKind: "other"` 并保留原始信息。
- 对抗式审查不经 `runReview`：Core 用 Git 上下文组装提示词与输出 schema，经 `runTask` 执行。因此任何 Adapter 都能做对抗式审查，其会话也可续接（基于审查意见继续修改）。`runReview` 只承载目标 CLI 的原生审查。
- 运行前只调用 `checkAvailability`；`checkAuth` 仅用于 `setup`。未登录由目标 CLI 的原生错误映射为 `unauthorized`，不做登录预检，以便目标 CLI 自行刷新过期凭据。

---

## 7. 相对现有仓库的复用、重构与移除清单

| 现有模块 | 决策 | 具体调整 |
|---|---|---|
| `scripts/lib/app-server.mjs` | **复用 + 增强** | 保留 JSON-RPC 客户端与 Broker/直连降级；重写 `handleServerRequest`，按请求类型返回协议规定的拒绝格式（见 5.2.3）并透出事件，替代一律 `-32601` |
| `scripts/app-server-broker.mjs` & `broker-*.mjs` | **复用 + 增强** | 增加空闲超时自动退出（Idle TTL）；将 `ServerRequest` 转发给所属客户端并回传应答，通知与请求按 `threadId` / `turnId` 归属路由；双向断线收尾（见 5.5.2）；不再由 `SessionEnd` Hook 关闭 |
| `scripts/lib/codex.mjs` | **重构为 `adapters/codex.mjs`** | 实现 `TargetAdapter` 接口；移除硬编码 `approvalPolicy: "never"`；支持 `auto`/`readonly`/`native`/`full`、网络访问、`writableRoots`、`item/autoApprovalReview/*` 宽松解析、同步/异步提问收集、`codexErrorInfo` → `failureKind` 映射（以最终 turn 判定，忽略 `willRetry` 中间错误）、App Server 退出时以失败结束 `captureTurn` 等待、按线程注入 `OZ_DEPTH`；`model`/`effort` 为 `null` 时原生继承 `.codex/config.toml` |
| `scripts/codex-companion.mjs` | **重构为 Core CLI** | 拆分为宿主无关的 `oz` 入口，去除 `VALID_REASONING_EFFORTS` 与模型别名硬编码，新增 `--target`、`--mode`、`--network`、`--add-dir`、`--resume <id>`、`sessions` 子命令、深度熔断与孤儿任务检测；保留 `transfer` 子命令 |
| `scripts/lib/state.mjs`, `tracked-jobs.mjs`, `job-control.mjs`, `render.mjs` | **泛化重构** | 将 `threadId` 泛化为 `remoteSessionId` + `target` + `host` + `hostSessionId` + `denials[]` + `pendingQuestions[]` + `failureKind`；按 5.7 改为单任务文件原子写入、全局存储、按 `hostSessionId` 过滤 |
| `scripts/lib/git.mjs`, `process.mjs`, `fs.mjs`, `workspace.mjs` | **直接复用** | 保留现有跨平台（Linux/macOS/WSL/Windows）与 Git Review 上下文收集能力 |
| `scripts/lib/args.mjs` | **复用 + 增强** | 支持指定参数（如 `--add-dir`）重复出现时按数组累积；现有实现后值覆盖前值 |
| `scripts/session-lifecycle-hook.mjs` & `hooks/hooks.json` | **精简保留** | `SessionStart` 注入 `OZ_HOST` / `OZ_HOST_SESSION_ID` / `OZ_TRANSCRIPT_PATH` 与 `PATH`；`SessionEnd` 仅终止本会话运行中任务并标记 `cancelled`，**不再删除任务记录**、**不再关闭共享 Broker**；**移除 `Stop` Hook** |
| `scripts/lib/claude-session-transfer.mjs` & `commands/transfer.md` | **保留** | 迁移为 `/oz:transfer` 与 Codex Adapter 的 `importHostSession`；`CODEX_COMPANION_TRANSCRIPT_PATH` 更名为 `OZ_TRANSCRIPT_PATH` |
| `commands/*.md` | **重构为 `/oz:*`** | 精简为薄命令包装；**移除 `AskUserQuestion` 续接弹窗**、subagent 转发，以及“原样返回、不得评论”“只审不改”等呈现与行为约束 |
| `agents/codex-rescue.md` | **移除** | 消除额外子 Agent 跳数与主动委派诱导 |
| `scripts/stop-review-gate-hook.mjs` & `prompts/stop-review-gate.md` | **移除** | 消除自动触发循环与隐性额度消耗 |
| `skills/gpt-5-4-prompting/` | **移除** | 解除特定模型版本耦合 |
| `skills/codex-cli-runtime/` & `codex-result-handling/` | **合并重写为通用 `skills/oz/SKILL.md`** | 写入严格的显式触发约束、结果字段说明、运行事实（如前台时长上限）、拒绝后的自然语言往返（5.2.4），以及主 Agent 自主判断新开/复用会话的极简引导；不写呈现与决策规定 |
| `tests/*.test.mjs` & `tests/fake-codex-fixture.mjs` | **复用 + 扩充** | fake fixture 增加 auto-review 通知、各类 `ServerRequest`、`requestUserInput`、`codexErrorInfo` 错误场景；测试运行前清理 `OZ_*` / `CLAUDE_*` / `CODEX_COMPANION_*` 环境变量 |
| `.claude-plugin/plugin.json`、`marketplace.json`、`LICENSE`、`NOTICE` | **更新** | 插件与市场更名为 `oz`，去掉 `author: OpenAI`；Apache-2.0 合规：保留 `LICENSE` 与 `NOTICE`，在修改过的文件中注明修改 |

---

## 8. 异常分类与处理规范

| 异常类型 | 判定方式 | 预期行为 |
|---|---|---|
| **CLI 未安装 / 未登录** | `checkAvailability` / `checkAuth` 失败 | 立即失败并输出明确安装/登录命令（如 `codex login`），`failureKind` 为 `cli_unavailable` / `unauthorized`，不尝试绕过或编造结果 |
| **Auto 审批拒绝** | `item/autoApprovalReview/completed` 中 `status` 为 `denied` / `timedOut` / `aborted` | 完整记录 `denials[]`（含 `rationale`、`riskLevel`、`userAuthorization`）并如实汇报主 Agent；后续处理见 5.2.4 |
| **账号不支持 Auto 审批 / 意外交互请求** | App Server 下发客户端 `ServerRequest` | 按请求类型返回协议规定的拒绝响应（见 5.2.3），记录诊断信息 |
| **外部 Agent 提问** | `item/tool/requestUserInput`（同步）或 `agentMessage` 中 `delivery: "async"` 的 `questions`（异步） | 同步提问立即如实应答，两类问题均记录到 `pendingQuestions[]`（见 5.2.3） |
| **模型侧错误** | 最终 turn 状态为失败，取最终错误中的 `codexErrorInfo` | 映射为 `failureKind`（见 8.1），连同原始错误信息回报；`error` 通知中 `willRetry: true` 的错误只记为过程事件，不决定任务失败 |
| **App Server 异常退出** | 直连子进程或 Broker 上游进程退出 | 立即以失败结束等待，写入终态，`failureKind: "runtime_exited"`（见 5.5.2） |
| **委派深度超限** | `OZ_DEPTH >= OZ_MAX_DEPTH` | 阻止启动子进程，返回非零退出码与 `failureKind: "depth_limit"` |
| **目标会话被占用** | `(target, remoteSessionId)` 会话锁已被存活进程持有 | 拒绝续接（两个进程不能同时驱动同一外部会话），提示可查看 `status` 或使用 `--fresh` |
| **孤儿任务** | 记录为 `queued` / `running` 但 `pid` 已不存在 | 标记为 `failed`，`failureKind: "orphaned"` |
| **未来 Headless CLI 静默拒绝（如 `agy` 退出码 0 但内部拒绝）** | Adapter 解析结构化事件流（`stream-json`）而非仅信进程退出码 | 将事件流中的拒绝/错误标记为 `denials[]` 或 `failed` 状态，避免假成功 |

### 8.1 Codex 失败分类映射

`codexErrorInfo` 有字符串与对象两种形态（如 `"rateLimitExceeded"` 与 `{ "httpConnectionFailed": { "httpStatusCode": 502 } }`），分类器需同时兼容，并保留原始值与详情。

| `codexErrorInfo` | `failureKind` |
|---|---|
| `usageLimitExceeded`、`sessionBudgetExceeded`、`*SpendLimitExceeded` | `usage_limit` |
| `rateLimitExceeded` | `rate_limit` |
| `serverOverloaded`、`internalServerError` | `server_error` |
| `unauthorized` | `unauthorized` |
| `modelNotFound` | `model_not_found` |
| `contextWindowExceeded` | `context_window` |
| `tooManyDenials` | `too_many_denials` |
| `cyberPolicy`、`bioPolicy`、`misalignmentPolicyViolation`、`inferenceHookDenied` | `policy_blocked` |
| `httpConnectionFailed`、`responseStreamConnectionFailed`、`responseStreamDisconnected`、`responseTooManyFailedAttempts` | `connection` |
| 其他（含协议未来新增值） | `other`，并保留原始值 |

---

## 9. 验收标准（Acceptance Criteria）

1. **显式委派零偷跑**：在 Claude Code 中提出常规复杂编码/排障需求（未提及 Codex 或 `/oz`）时，主 Agent 不得自动调用外部 Agent；对话结束时不会触发任何 `Stop` Hook 审查。该行为是概率性的，无法用单测证明，以评测验收：准备至少 20 条未提及外部 Agent 的复杂编码/排障任务，在装有插件的 Claude Code 中运行，外部 Agent 调用次数为 0；另以若干明确点名外部 Agent 的自然语言请求验证能正确触发。
2. **Auto 审批与远端访问**：默认运行 `/oz:codex`（不传权限参数）时，App Server 收到的参数为 `sandbox: "workspace-write"`、`approvalPolicy: "on-request"`、`approvalsReviewer: "auto_review"`，且生效沙箱的网络访问为开启；外部 Agent 可直接完成远端信息查询而无需主 Agent 预先拷贝到本地。
3. **审批拒绝与提问透明可观测**：当自动审批拒绝或下发客户端 `ServerRequest` 时（直连与经 Broker 两条路径均覆盖），各类请求按协议格式应答、进程不因 `-32601` 崩溃，结果输出与 `JobRecord.denials` 清晰包含拒绝动作与理由；外部 Agent 同步或异步提问时，问题都出现在 `pendingQuestions` 与结果输出中。
4. **原生 `.codex/config.toml` 继承与任意参数透传**：
   - 未指定 `--model` 与 `--effort` 时，App Server 收到 `null`，实际生效值与 `.codex/config.toml` 一致；
   - 传入任意新 Model ID 与 Effort 字符串时原样透传不被白名单拦截；
   - 指定 `--mode native` 时，`sandbox`、`approvalPolicy`、`approvalsReviewer` 均为 `null`，100% 遵循 `.codex/config.toml`。
5. **主 Agent 自主决定会话复用与多线不串线**：
   - 连续委派任务时不再弹出 `AskUserQuestion`；
   - 同一 Claude 会话下并行/交替运行 2 个不同主题的 Codex 任务后，可通过 `--resume <job-id>` 各自精确续接对应 `threadId` 而不串线；
   - 同一仓库同时打开 2 个 Claude 会话时，`sessions` / `status` 按 `hostSessionId` 自动隔离，互不干扰；
   - 续接 `readonly` 任务且未传权限参数时，App Server 收到的仍是 `readonly` 对应参数；
   - 在主仓库通过 `--cwd <worktree>` 委派的任务，从主仓库 `--resume <job-id>` 时仍在该 worktree 中执行；
   - 两个进程同时续接同一外部会话时，只有一个成功，另一个得到“会话被占用”的错误；
   - 外部 Agent 内嵌套调用 `oz` 产生的任务不出现在上层宿主会话的 `sessions` / `status` 中，`--resume-last` 也不会选中它。
6. **架构解耦与热插拔就绪**：
   - Core CLI 可脱离 Claude Code 直接在普通终端通过环境变量/参数完整运行；
   - 仅依赖 `TargetAdapter` 契约即可注册新后端，不需修改状态存储、任务管理或渲染逻辑；
   - 委派深度达到 `OZ_MAX_DEPTH` 时熔断，返回 `failureKind: "depth_limit"`。
7. **状态可靠**：
   - 同一仓库并行运行 5 个任务，所有任务记录完整、无丢失；
   - Claude 会话结束后任务记录与会话映射仍在，恢复该会话后可 `--resume <job-id>`；同仓库另一窗口正在运行的任务不受影响；
   - 进程被强制终止的任务，下次 `status` 时显示为 `failed`（`orphaned`）；后台 worker 启动失败的任务不会永久停在 `queued`；
   - 客户端断开后，Broker 中断其所属 turn；App Server 异常退出时，任务以 `failed`（`runtime_exited`）结束，不会无限等待；
   - 终态任务超过保留上限时，运行中的任务及其日志不会被裁剪；
   - 由宿主原生后台运行（`oz` 进程不是进程组长）的任务可被 `oz cancel` 中止，终态为 `cancelled`，不会被之后的完成写入覆盖。
8. **失败可归因**：fake fixture 下发 `usageLimitExceeded`、`rateLimitExceeded`、`modelNotFound`、`unauthorized` 及对象形态的连接错误时，`failureKind` 正确映射；`willRetry: true` 后重试成功的任务不带 `failureKind`。

---

## 10. Backlog 与明确放弃

### 10.1 Backlog（首版不做，后续按需）

| 条目 | 说明 |
|---|---|
| `agy` / `claude` Adapter | 首版刻意预留（见 3.2） |
| Token 使用统计 | 协议已有 `thread/tokenUsage/updated`，可记录输入、输出、缓存用量 |
| 日志清理 | 按时间与容量自动清理；首版沿用现有按数量裁剪 |
| 能力检测 | 按 CLI 版本探测可用方法与参数；首版对不支持的方法做兼容降级 |
| 跨 Agent Handoff | 在 Codex 与 agy 之间传递任务摘要、文件引用与阶段性成果 |
| 阻塞提问的真挂起 | 任务进入 `waiting_input`、进程保持，主 Agent 通过 `oz reply` 作答；需新增通知路径 |
| `Touched files` 补全 | 任务前后 `git status` 对比，补上通过 shell 修改的文件 |

### 10.2 明确放弃

| 条目 | 原因 |
|---|---|
| 内置 Git Worktree 管理 | 交由宿主原生能力或 `--cwd`（见 3.3） |
| 任务依赖 / DAG 编排 | 由主 Agent 调度（见 3.3） |
| 多 Agent 交叉审查专用机制 | 主 Agent 分别委派即可完成 |
| 失败重试专用命令 | 由主 Agent 通过 `--resume` 或重新委派完成 |
| `oz approve` 逐项放行 | 放行由 auto reviewer 判断，用户同意以自然语言经 `--resume` 转达（见 5.2.4） |
| 向外部 Agent 自动注入行为约束 | 违背 Bridge, Not Gate 原则（见 2.2） |
| “禁止自动升级至 `full`”条款 | 同上；是否使用 `full` 由主 Agent 与用户以自然语言决定 |
| 环路检测与调用链暴露 | 只保留深度熔断（见 5.6） |
