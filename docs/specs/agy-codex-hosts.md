# Spec：`agy` 与 Codex 作为宿主

> 状态：已实现，真实调用已完成（第 6 节），遗留见第 7 节
> 日期：2026-12-24
> 依据：[PRD](../prd.md) 第 4 节的宿主接入边界。本文只写这一批改动的行为、落点和验收
> 验证环境：`agy 1.6.3`、`codex-cli 0.179.0` 和 `0.180.0`，Linux（WSL2），个人账号

## 1. 范围

用户在 `agy` 或 Codex 的 CLI 里点名另一个 Agent，主 Agent 就能通过 oz 委派、续接、查看和取消。本批支持 `agy` → Codex 和 Codex → `agy`。两个目标的 Adapter 已经存在，改动集中在宿主接入。

不包含：

| 条目 | 原因 |
|---|---|
| Claude Code 作为目标 | 需要新的 Adapter，下一批 |
| DeepSeek Harness | 仍是开发者预览版，接口会有不兼容变更 |
| Antigravity App、Codex 桌面端和 IDE 插件 | 没有验证。它们可能读取同一份插件，但不作承诺 |
| 会话转交（`transfer`） | Codex 只能导入 Claude Code 的会话 |

## 2. 方案

一份 Skill 供所有宿主使用，每个宿主有自己的原生插件清单。CLI 随插件目录安装，与 Claude Code 相同。

| 没有采用 | 原因 |
|---|---|
| 只分发 Skill | 不带 CLI，用户要另外安装并保持版本一致 |
| MCP server | 默认单次调用限时（Codex 60 秒，`agy` 3 分钟），长任务要另做一套启动、查询和归属机制。宿主已有的后台命令正好满足需要 |
| 单独安装一份全局 CLI | 各宿主共用一个版本，不会有 H6 的问题。但用户要多装一步，Skill 与 CLI 的版本也可能不一致 |

## 3. 已验证的行为

“实测”来自真实宿主会话，“本地”指不调用模型的命令，在隔离的主目录中运行。

| 行为 | 依据 |
|---|---|
| 两个方向都能完成委派：读到 Skill 后直接在沙箱外运行 oz，结果正确返回 | 实测 |
| Codex 的 `auto_review` 放行 oz，没有询问用户。`agy` 的 `auto` 模式不稳定：同样的 `oz run` 有时放行，有时转交用户，`oz sessions` 也有一次因安全检查没有得出结论而转交 | 实测，`agy` 8 次调用中有 3 次询问 |
| `agy` 把长命令转入后台，结束时唤醒主 Agent。Codex 在同一轮里等到命令结束 | 实测 |
| 命令环境中有会话 ID。子 Agent 中 `ANTIGRAVITY_ROOT_CONVERSATION_ID` 和 `CODEX_SESSION_ID` 仍是主会话，`ANTIGRAVITY_CONVERSATION_ID` 和 `CODEX_THREAD_ID` 是子会话 | 实测 |
| 外部 `agy`（`agy acp`）会设置自己的会话变量，同时继承上层的 `CODEX_*` | 实测 |
| 沙箱内 oz 无法工作：状态目录不可写（`agy` 中不可见，新建目录返回 `EROFS`）、不能联网、看不到沙箱外的进程。Codex 沙箱还禁止监听 Unix socket | 实测，Codex 为本地 |
| 主 Agent 运行命令时退出宿主 CLI（Codex 未连接 daemon），命令立即被结束，收不到 `SIGTERM`、`SIGHUP` 或 `SIGINT`。以 `detached` 启动的进程继续运行，`--background` 的 worker 和 Broker 都这样启动 | 实测，用替身命令 |
| Codex 的 TUI 连接常驻的 app-server daemon 时，命令由 daemon 启动。退出 TUI 后，这一轮和其中的 oz 继续运行到完成。daemon 在运行时默认连接它，带 `-c` 启动时没有连接 | 实测，Codex 0.180.0 |
| 按完整路径写的放行规则在两个宿主中生效，允许附加参数。命令带前导环境变量、`&&` 或 `$(…)` 时不匹配，仍需审批 | 实测 |
| 一个目录可以同时放三份清单。有原生清单时 `agy` 不再转换 Claude Code 的命令 | 本地 |
| Codex 清单中 `"hooks": {}` 使默认的 `hooks/hooks.json` 不加载，`[]` 不起作用 | 本地 |
| Codex 默认只向主 Agent 列出 Skill 的名称和路径，不含描述（`omit_skill_descriptions`）。主 Agent 看到的是 `oz:oz`，其中没有 `agy`。用户只说 `agy` 时，它直接运行 `agy -p`，没有使用 oz | 描述为本地（`codex debug prompt-input`），行为为实测，两个模型各 1 次 |
| Claude Code 的默认权限模式不允许直接读取已安装插件的 Skill 目录。`allowed-tools` 中的 `Read(/<绝对路径>/references/*)` 只放行这些文件，插件的其他文件仍需授权 | 实测，`claude -p` |
| 从 0.2.1 升级后，`agy` 中转换出的 9 个命令和 Hook 消失，Codex 不再加载 Hook。`agy` 重新运行安装命令即可更新，Codex 只需 `codex plugin marketplace upgrade` | 本地，用本分支和改高的版本号 |
| 从 GitHub 安装：`agy` 接受子目录 URL，Codex 接受现有的 `.claude-plugin/marketplace.json` | 本地，用 0.2.1 |

## 4. 改动

### H1 宿主清单

- **现状**：0.2.1 已能装进两个宿主，但不可用。`agy` 转换出的 9 个命令引用未设置的 `${CLAUDE_PLUGIN_ROOT}`；Codex 加载 Claude Code 的 Hook，并要求用户审核。
- **改法**：新增 `plugins/oz/.antigravity-plugin/plugin.json` 和 `plugins/oz/.codex-plugin/plugin.json`，后者设 `"hooks": {}`。两者都使用默认的 `skills/`。`commands/` 和 `hooks/` 仍只供 Claude Code 使用。
- **不注册 Hook**：两个宿主的 Hook 都不能为后续命令设置环境变量，会话 ID 也不需要它（H2）。`agy` 没有会话结束事件。Codex 有，但用户要先审核，插件每次更新后还要重新审核，而前台任务本来就随宿主退出而结束。
- **版本号**：`scripts/bump-version.mjs` 覆盖新增的两份清单。

### H2 会话归属

- **现状**：只有 Claude Code 的 Hook 提供会话 ID。在其他宿主里任务记为 `cli`，同一仓库的不同会话互相可见。
- **改法**：新增 `scripts/hosts.mjs`，为每个宿主声明 ID 和按优先级排列的会话变量：

  | 宿主 | 变量 |
  |---|---|
  | `agy` | `ANTIGRAVITY_ROOT_CONVERSATION_ID`，其次 `ANTIGRAVITY_CONVERSATION_ID` |
  | `codex` | `CODEX_SESSION_ID`，其次 `CODEX_THREAD_ID` |

  入口 `oz.mjs` 在调用 Core 之前读取它们。找到时写入 `OZ_HOST` 和 `OZ_HOST_SESSION_ID`，删除 `OZ_TRANSCRIPT_PATH`；无论是否找到，都从自身环境中删除这些原生变量。Core 不变，也不认识宿主。优先使用主会话 ID，子 Agent 启动的任务才会出现在主会话的列表里。
- **嵌套**：原生变量已经删除，外部 Agent 继承不到上层会话。外部 Agent 自己的会话 ID 由它的 CLI 重新设置，因此它再委派的任务归入它自己的会话，而不是现在的“没有宿主会话”。这仍满足 PRD 5.4。
- **手动嵌套**：在一个宿主的命令行里手动启动另一个宿主时，两层变量会同时存在。

  | 外层 → 内层 | 处理 |
  |---|---|
  | Claude Code → `agy` 或 Codex | 原生变量优先于继承来的 `OZ_*`，归属正确 |
  | `agy` 或 Codex → Claude Code | `SessionStart` 在环境文件中 `unset` 这些原生变量，归属正确 |
  | `agy` 与 Codex 互相启动 | 无法区分内外，按没有宿主会话处理，同时清除继承的 `OZ_HOST*` |

  最后一种不能任选一个：选到外层时，不带 ID 的 `oz cancel` 会取消外层会话的任务，`--resume-last` 会续接外层的会话。
- **空值**：空字符串视为未设置。否则所有工作区里会话 ID 为空的任务会互相可见。

### H3 状态目录不可写

- **现状**：在 Codex 沙箱内运行时只报 `ENOENT … mkdir`，看不出原因。在 `agy` 沙箱内，`oz sessions` 会因目录不可见而显示没有任务。如果记录可读可写而进程不可见，`oz status` 会把运行中的任务误判为 `orphaned`。
- **改法**：除帮助外，每个命令开始时创建状态目录，并实际写入再删除一个临时文件。不能只用 `fs.access` 检查，它在 Windows 上不看 ACL。失败时报告目录和系统错误码，并说明：如果命令运行在终端沙箱里，请在沙箱外重试。不检测具体是哪种沙箱。
- **已知边界**：状态目录在沙箱内可写时检查会通过，例如用户把它加入可写目录，或把 `OZ_HOME` 设在工作区或 `/tmp` 下。此时沙箱内的 oz 看不到外面的进程，会把运行中的任务标为 `orphaned`，还会回收仍在使用的会话锁，使两个进程能同时驱动一个会话。README 说明不要这样设置。

### H4 Skill

- **触发**：描述里的“through a /oz:* command”改为不绑定宿主的说法。触发条件不变，仍是用户点名外部 Agent 或 oz。
- **入口**：在 `agy` 和 Codex 中始终使用本 Skill 目录下 `../../bin/oz` 的绝对路径（Windows 为 `oz.cmd`），Claude Code 仍使用 `oz`。不能优先使用 `PATH` 里的 `oz`：它可能是从 Claude Code 终端继承来的另一个版本，也匹配不上按路径写的放行规则（H5）。
- **沙箱**：说明 oz 需要网络、目标的登录状态和主目录下的任务记录，因此所有 oz 命令都要在终端沙箱外运行。只陈述事实和原因，是否放行由宿主决定。
- **拆分**：`SKILL.md` 保留共用流程，包括以上三项。宿主差异移到 `references/host-<宿主>.md`，目标差异移到 `references/target-<目标>.md`。主 Agent 在会话中第一次委派前读取自己的宿主文件，第一次委派给某个目标前读取该目标的文件。PRD 第 4 节要求 Skill 文案不绑定宿主，因此 `SKILL.md` 除入口一项外不提具体宿主。

  Claude Code 读取这些文件需要授权，所以 `SKILL.md` 和指向它们的命令在 `allowed-tools` 中放行 `references/`。其他宿主不使用这个字段。

  [`agy` 修复 spec](agy-fixes.md) 曾因为要多读一个文件而决定不拆，当时只有一个宿主和两个目标。现在有三个宿主，下一批还会增加目标，不拆则每个会话都要带上无关宿主和目标的说明。
- **长任务**（写入宿主文件）：`agy` 和 Codex 都能等待长命令，正常运行即可。退出宿主会中断任务，之后显示为 `failed`（`orphaned`），会话仍可续接；Codex 连接 daemon 时例外，任务继续运行。`--background` 的任务在退出后继续运行，直到完成或被 `oz cancel` 取消。

### H5 放行规则

自动审批的用户不需要规则。手动审批的用户每次运行 oz 都会被询问，快速开始提供一条可选规则，只放行 `sessions`、`status`、`result` 和 `cancel`。

- **必须绑定完整路径**。按命令名写的 Codex 规则 `["oz", …]` 会匹配任意目录下名为 `oz` 的文件，包括仓库里的 `./oz`（已用 `codex execpolicy check --resolve-host-executables` 确认）。沙箱内的 Agent 能写这样的文件，于是可以借它离开沙箱。`agy` 用正则匹配路径结尾时同理。
- **由 `oz setup` 打印**。Codex 的安装路径含版本号，用户不容易写对。`oz setup` 在这两个宿主中运行时，在文本输出末尾给出规则和应写入的文件，不修改用户配置。`--json` 的结构不变。规则模板放在 `scripts/hosts.mjs`，由入口 `oz.mjs` 追加到输出，Core 不参与。
- **不含 `setup`**：它会在沙箱外启动目标 CLI，而且很少运行，询问一次即可。
- **放行的范围**：`result` 和 `cancel` 可以按任务 ID 操作任何仓库的任务。放行后，当前仓库里的 Agent 不经询问就能读取其他仓库的任务结果和日志，或取消其他会话的任务。README 在规则旁说明。
- **原生 Windows 不打印**：`oz.cmd` 调用不带路径的 `node`，而 `cmd` 先在当前目录查找，工作区里的 `node.cmd` 会在沙箱外运行。解决并验证后再提供。
- **升级**：Codex 的旧规则在升级后不再匹配，恢复为询问，需要重新运行 `oz setup`。`agy` 的安装路径不变。

```python
# $CODEX_HOME/rules/oz.rules（默认 ~/.codex/rules/oz.rules），重启 Codex 后生效
prefix_rule(pattern = ["<安装路径>/bin/oz", ["sessions", "status", "result", "cancel"]], decision = "allow")
```

```json
// ~/.gemini/antigravity-cli/settings.json 的 permissions.allow
["command(<安装路径>/bin/oz sessions)", "command(<安装路径>/bin/oz status)",
 "command(<安装路径>/bin/oz result)", "command(<安装路径>/bin/oz cancel)"]
```

不推荐放行 `oz run`。规则只匹配命令开头，无法排除 `--mode full`、`--cwd` 或 `--add-dir`，等于允许宿主 Agent 不经审批启动一个没有沙箱的 Agent。README 在进阶说明中写明这一风险，由用户决定。

### H6 不同版本共用状态

每个宿主有自己的插件副本，版本可能不同，但共用任务记录、锁和 Codex Broker。已发布的 0.2.1 不会检查任何新增的版本字段，所以兼容只能由新版本保证。以下约束写入 [Core spec](core.md) 和 [Codex Adapter spec](codex-adapter.md)：

| 共用的内容 | 约束 |
|---|---|
| 任务记录 | 只增加字段，不改变已有字段的含义和任务 ID 的格式 |
| 锁文件 | 内容始终是纯数字 PID。旧版本读到其他内容会当作失效的锁回收 |
| Broker | 协议变更不兼容时，更换会话文件的名称，新旧版本就不会互相连接 |

本批不改变这三种格式。需要修改的代码只有一处：`oz cancel` 和 `SessionEnd` 遇到不认识的目标时，仍结束所属进程并写入 `cancelled`，只跳过 Adapter 的兜底。否则下一批增加目标后，停留在本版本的宿主无法取消那些任务。

### H7 文档

- README：两个宿主的安装和更新命令、手动审批的规则、不要把状态目录加入沙箱。
- [Core spec](core.md) 第 2、5 节和 `contract.d.ts` 中 `hostSessionId` 的注释：外部 Agent 内的嵌套调用现在有自己的宿主会话。
- `AGENTS.md` 中的清单数量，PRD 3.1 和 3.2 的交付状态。

安装命令：

```sh
agy plugin install https://github.com/Jared-02/oz-cli/tree/main/plugins/oz

codex plugin marketplace add Jared-02/oz-cli
codex plugin add oz@oz
```

## 5. PRD 变更

以下两处已与用户确认，随本文提交：

- 5.6：结束宿主会话时“尽力取消”未结束的任务，因为不是每个宿主都提供可用的结束事件。
- 3.3：增加“同一 Harness 内部的委派”。oz 不为它设计，也不拦截，Skill 不提及。

## 6. 验收

对应 PRD 第 6 节的 4（会话）、5（解耦）和 6（可靠性）。

### 自动测试

| 项目 | 覆盖 |
|---|---|
| H1 | 三份插件清单的名称和版本一致；Codex 清单的 `hooks` 为 `{}` |
| H2 | 每个宿主的主、备变量和空值；原生变量优先于继承的 `OZ_*`；两个宿主的变量同时存在时没有宿主会话，不带 ID 的 `cancel` 和 `--resume-last` 不影响外层；前台、后台和 Broker 中的外部 Agent 都看不到上层的原生变量（假 `agy` 目前只记录 `OZ_*`，需要扩展）；同一仓库两个会话的列表互相隔离；加载 `SessionStart` 写入的环境文件后，原生变量不存在 |
| H3 | 状态目录无法创建，或已存在但只读时，各命令都给出目录、错误码和提示，不创建任务，也不启动目标 |
| H4 | `SKILL.md` 和目标文件不出现 `/oz:` 和宿主变量；每个宿主和目标都有对应的 `references/` 文件 |
| H5 | 两个宿主中 `oz setup` 打印的规则使用实际路径，只含四个子命令；普通终端、Claude Code 和原生 Windows 中不打印；`--json` 不变 |
| H6 | 目标未知的任务可以用 `oz cancel` 和 `SessionEnd` 取消，同一会话的其他任务照常取消 |

### 真实调用

2026-12-24 用原生安装的插件，在临时仓库中以低推理档完成。Codex 用 `gpt-6.3-astra` 和 `gpt-6.2-sol`，`agy` 用 `gemini-4-neon-low` 和 `gemini-helium-low`，每个模型都当过宿主和目标。除另有说明外，各项均通过：

1. 两个方向各委派一次小修改并续接一次。
2. 子 Agent 启动的任务出现在主会话的 `oz sessions` 中。
3. 任务运行中退出宿主：外部 Agent 停止工作，任务显示为 `orphaned`，之后可以续接。Codex 作为宿主并连接 daemon 时不适用，见第 3 节。Codex 作为目标时，已启动的终端命令会继续到结束，见 [Codex Adapter spec](codex-adapter.md) 第 1 节。
4. 手动审批下加入 `oz setup` 打印的规则：四个子命令不再询问，`oz run` 仍询问，仓库里的 `./oz status` 仍询问。
5. 从 0.2.1 升级：`agy` 中转换出的旧命令消失，Codex 不再加载 Claude Code 的 Hook。已在隔离的主目录中完成，见第 3 节。
6. 在三个宿主中读取 `references/` 下的文件，不需要额外授权。Claude Code 起初需要，加上 H4 的 `allowed-tools` 后不再需要，拆分保留。

## 7. 未决

- macOS 和原生 Windows 未验证。
- 在 Codex 中只点名 `agy` 时，主 Agent 会绕过 oz（第 3 节）。README 建议同时提到 oz，没有更好的办法之前先这样处理。
- `agy` 的安装路径含空格时，打印的规则能否匹配。官方文档只说明按词匹配，没有说明规则中如何引用。不匹配时仍会询问用户。
