# 天工（TianGong）· `@erii0811/tiangong-dsh`

面向 **DeepSeek Harness (`>=0.3.0-rc.1 <0.4.0`)** 原生重写的开发增强插件，集成了双根目录 Markdown 记忆与按需召回、单会话上下文构成与跨会话用量洞察/全文检索、账号余额预警、P3 事中安全围栏与命令纠偏，以及写隔离的工作区开发服务器管理。

---

## 中文简介

### 当前版本能力（`0.3.0`）

12 项官方技能按需提供知识检索、经验提炼、审查、测试、暂停和接力。普通开源发行保留工程安全检查与维护者授权。企业受管部署另验 Windows 权限与独立签认。普通自动更新需一次安装独立的 GitHub 更新器，校验公开发行附件，空闲后切换，失败回退。企业更新器继续要求双签。

明确的项目偏好可在回合结束补记，一次性例外只作用于当次请求。纠正长期偏好需确认。可在「记忆评审」撤销空闲维护调整，查看或停用项目技能。全局共享和其他项目采纳分别确认。任务板勾选与正式验收分别处理。

#### 项目清单和个人规则

在工作区创建 `.tiangong-dsh/task-board.md`，写入 `- [ ] 验证重启恢复` 和 `- [x] 确认入口`，重新打开工程页即可查看进度。支持只读回退到 `.tiangong/task-board.md`、`.tiangong/execution-board.md`。围栏内的示例会被忽略。修改原文件即可更新清单。勾选只表示计划进度，工程回执仍需单独核验。

将下面的短语放在正常用户消息中，例如「请 /verify 这个修复」。这些短语在消息到达 DSH 的步骤钩子后生效。它们不会注册宿主命令，也不会自动运行项目脚本。

| 消息片段 | 可以看到什么 |
| --- | --- |
| `/plan` | 看板进度和最多六个待办。成功压缩后的下一步也会提醒。写入后未勾选的事项会进入守卫审计，`#skip-plan` 可跳过本轮收尾提醒。 |
| `/review`、`/review fast` | 独立或快速复核提示。产品和安全文件依次在 `.tiangong/`、`docs/`、根目录查找。设计文件依次查找 `.tiangong/design-system.md`、`DESIGN.md`、`docs/DESIGN.md`。每类只列首个安全文件。实际独立审查仍要从工程流程派发。 |
| `/test-craft src/app.js`、`/verify` | 按路径匹配的分层测试建议、实机候选命令或项目内的验证技能。有本轮改动时，先查改动文件所在目录，再逐层向上，最多给出三个技能。 |
| `/skill-craft audit`、`/ui-craft` | 抽查项目技能的元数据、重复说明、重复正文和本地文件链接，或提示界面检查事项。每份技能最多检查 24 个简单的相对文件链接，忽略代码围栏与外部网址。 |
| `/repo-watch` | 只读列出已登记仓库的基线和跟踪路径。普通提示保持离线。仅单独发送下述 `check` 请求时才会访问 GitHub。 |
| `/personal-audit`、个人规则体检 | 查看重复节名与正文、单文件体积、未索引长文档、仅指针项与疑似跨宿主约定。可用 `#skip-personal-audit` 跳过。 |

在 `.tiangong-dsh/test-tiers.json` 写入例如 `{"version":1,"tiers":{"t3":{"entryPoints":["npm run smoke:live"]}}}`。仅填写项目已有且经审查的命令。也可在 `.tiangong/policy.json` 用 `testTiers` 指定项目内 JSON 相对路径，或沿用 `.tiangong/test-tiers.json`、`docs/test-tiers.json`。配置只提供线索。通过当前写入之后的合格前台调用，才可能满足本轮验证提醒。退出码、输出和执行上下文都会检查。任务验收和发布授权仍由各自的流程处理。

将可跨项目使用的个人规则保存为 DSH 数据目录下的 `tiangong/personal/*.md`。使用 Markdown 节标题和可选的 `<!-- tg: keywords=ZQK -->` 设置触发词。首次提示只列索引，匹配时最多展开三节，环境档案仅提供位置。原生工具 `memory_search` 在全局或全部范围、未指定类型时也可返回只读命中。请勿把项目私密内容放在全局目录。单文件上限 64 KiB，凭据、链接和异常文件会被跳过。

在设置中用「工程约定」控制项目提示，记忆与提醒开关控制个人规则提示。移走新增文件即可停止相应输入，无需迁移工程记录。

在节标题下写入 `<!-- tg: hosts=dsh; paths=src/**/*.css; commands=npm run build; errors=build_error -->` 可按路径、命令或报错类别触发。工具执行后最多提醒两节，预执行被拒时不触发。保密内容请显式写入 `mode=pointer`，并选用可公开的标题。只读体检按单文件的 UTF-8 字节数列出 12、16、22 和 24 KiB 阈值，不估计模型的实际消耗。

#### 比较参考仓库

在工作区的 `.tiangong-dsh/repo-watch.json` 登记比较起点。例如下面的配置只跟踪 `src/` 下除 `src/ui/` 外的变更。

```json
{"schemaVersion":1,"repos":[{"repo":"jlxzl/TianGong","base_sha":"146907a97770057bbd7ef814e3af50e7dcbc9afc","tracked_paths":["src/"],"exclude_paths":["src/ui/"]}]}
```

- 离线比较时，在本地源码副本中运行 `node scripts/repo-watch-diff.mjs <参考仓库本地目录> jlxzl/TianGong <起点完整提交号> <终点完整提交号>`。检查输出后以无 BOM 的 UTF-8 保存为当前工作区的 `.tiangong-dsh/repo-watch-diff.json`。单独发送 `/repo-watch local jlxzl/TianGong@<起点完整提交号>...<终点完整提交号>`。两个提交号都要替换为小写的 40 位值。本地文件只用于统计，未验证来源。
- 要查询公开仓库，单独发送 `/repo-watch check jlxzl/TianGong@146907a97770057bbd7ef814e3af50e7dcbc9afc...main`。这会把仓库名、基线和比较目标发给 GitHub。请求不带凭据，不发送本机路径和项目文件，拒绝重定向，超时 6.5 秒，响应上限 2 MiB。只有唯一匹配的登记项才可查询。
- 两种方式都只报告提交方向和文件分类计数，最多统计 300 个文件，不会推进基线、更新代码或定时运行。不要把比较文件放入需要保密的仓库之外。

#### 用量与工程恢复

在「用量洞察」先按会话起始目录筛选，再看汇总、排行和模型分布。同名目录仍分别计算。目录标识只在本次服务生命周期内有效，失效时请重新选择。90 天热力图可切换 Token 和活跃会话，点选日期可查看当日计数。有输入样本才显示缓存命中率，连续两天都有样本才显示百分点变化。

工程暂停时仅保存看板来源和计数，恢复时重新读取清单。原文件被替换、移走或只有标题变化时，请手动核对内容。复核会追踪可识别的本地模块依赖。旧回执失效后需重跑对应入口。守卫的实测提醒按本轮最近一次尝试判断，跨项目写入和零用例结果不能消除待验状态。

#### 其他能力

1. **双根目录 Markdown 记忆与智能召回（10 个工具之 5 个记忆工具）**
   - 新建记忆时可选择全局或任一可见的 DSH 工作区，包括没有活跃会话的项目。切换列表保留草稿的目标。项目移除或目录失效时，保存会停止并提示重新选择。
   - **双根落盘**：项目级 `<workspace>/.tiangong-dsh/memory/*.md` 与全局级 `~/.dsh/tiangong/memory/*.md`，各自维护 `MEMORY.md` 索引；暴露 5 个工具：`memory_save`、`memory_update`、`memory_forget`、`memory_get`、`memory_search`。
   - **稳定召回与反重复**：首轮经 `systemPrompt.section`（`tiangong:memory-index`）按任务相关度与优先级注入索引（单会话冻结以保护 KV Cache），无项目索引且询问项目约定时提供冷索引边界提示；对话中按报错类别、路径 glob 与关键词按需提醒（支持按记忆版本去重及同轮 `memory_get` 全文抑重）。
   - **只读挂载隔离**：可选只读挂载外部 `~/.tiangong/memory`（默认关闭），仅支持浏览与检索，**严禁**向 `~/.tiangong` 写入、修改或删除任何文件。

2. **用量洞察、全文检索与余额预算预警**
   - **单会话与跨会话洞察**：复用 DSH 原生 `tokenUsage` / `contextPressure` / `contextBreakdown` / `sessionStats` / `modelSelection` 投影与自定义 `tiangongUsage`（v3）投影，全链路同步当前与待切换模型及推理档位（`reasoningEffort` / `reasoningTokens`），提供主面板「用量洞察」（`1d / 7d / 30d / all`、90 天 SVG 热力图、按模型与推理档位分布联动筛选、会话排行、可选本地价格表估算）、右侧栏「上下文」构成页签与对话轮次行内用量微条。
   - **跨会话全文检索**：主面板「会话检索」页签接入 DSH 原生 `sessionQuery`，支持历史与活跃会话关键词检索、游标翻页、详情展开与会话跳转。
   - **账号余额与预算提醒**：接入 `deepseekAccount`（60 秒缓存），在「用量洞察」顶部展示账户余额与预算卡，并在超过用户设定低水位阈值时按「每会话每币种 1 次」温和提醒（余额不可知或未登录时绝不按 0 处理、绝不阻断对话）。

3. **P3 事中安全围栏与非阻断命令纠偏**
   - **安全与审查**默认拒绝高危递归删除、明文凭据读取和破坏性 SQL。危险 Git 首次询问，超过同轮上限拒绝。达到源码变更阈值时须核验独立审查，静默和聊天标记不能解除欠审。例外只适用于经原生单次批准的低风险本地提交。记忆评审提供复发分析、纠错、采纳、撤销和项目技能库。工作台区分本地测试与交付验收，支持原主会话暂停、恢复和安全收工。在已登记的工作区暂停并排空后，可确认一次跨主会话接力。后继仅承接调度，旧根经 DSH 工具管线的写入受限。重启后请先核对并重连后继。交接结果不明时保持冻结，禁止重新创建或自动提交。
   - **实机证明**由管理员在 Host 配置 `liveAuthority` 中固定验收方公钥、工作区、任务、套件、DSH 版本和实测范围。v2 另需 `artifact` 和 `environment` 两项 SHA-256 摘要。Desktop 须选择 `gpuMode`，默认启动对应 `default`，经批准仅跳过 DX12 信息采集时对应 `skip-dx12-info`。插件不会改变启动参数。旧版证明须重签。高风险任务完成本地测试及独立审查后，交付核验会生成最多 1 小时有效的请求。独立方实测签发后再次核验并明确确认。签发私钥不进入插件。审后变化、换代、缺证、过期或上游高风险任务失效时停止计入交付，紧急批准不能豁免。正式发行另需独立双签。
   - **命令纠偏（`tools/post-execute`）**：对已校准的引号/heredoc 语法错误或连续两次同类诊断失败（`option` / `package` / `path`）非阻断追加脱敏写法建议。

4. **P4 开发服务器管理（5 个开发服务工具）**
   - **5 个工具**：注册 `dev_server_list`、`dev_server_configure`、`dev_server_start`、`dev_server_stop`、`dev_server_logs`，支持拓扑依赖启动与环检测、内存级临时 `env` 透传（绝不落盘）、Loopback 端口/HTTP 就绪探针、脱敏环形日志缓冲与跨平台进程树清理。
   - **严格配置写隔离**：新增、编辑、采纳与删除**仅写入** `<workspace>/.tiangong-dsh/launch.json`；可只读继承 `<workspace>/.tiangong/launch.json` 与只读探测 `package.json` / `pyproject.toml` / `manage.py` 候选，**绝不**写入或删除 `<workspace>/.tiangong/` 内的任何文件。

5. **全量原生 UI 槽位与安全基座**
   - **主面板 7 页签**（`main` + `sidebar.panellist`）：用量洞察（含余额卡）、记忆管理、会话检索、开发服务、记忆评审、工作台与守卫审计，底部附 Host 探针连通与脱敏自检卡。
   - **对话内槽位**：输入框右侧记忆速览浮层（`conversation.input.right`）、单会话面板记忆分栏（`conversation.session.panel.section`）、右侧上下文页签（`sidebar.right.pane.tab`）、轮次行内用量条（`conversation.chat.turnTail`）、侧栏行尾角标（`sidebar.panellist.trailing`）、插件详情页按钮（`plugins.detail.actions`）与完整设置页（`settings.section`）。
   - **工程与隐私基线**：零修改复用 14 个上游白名单模块（同步至 `jlxzl/TianGong` `v0.29.0` `a0df6c9`），7 条 Loopback 限制 RPC 通道，全链路 `--dsw-alias-*` 亮暗主题自适应、中英双语切换与 Bidi 切点感知凭据脱敏；禁用或卸载零残留。

---

## English Overview

**TianGong (`@erii0811/tiangong-dsh`)** is a native DeepSeek Harness (`>=0.3.0-rc.1 <0.4.0`) plugin combining dual-root Markdown memory recall, context/usage analytics, cross-session search, balance alerts, runtime safety guards, and workspace dev server management.

### Release Highlights (`0.3.0`)

Twelve built-in skills support project knowledge, review, testing and session continuity. Managed enterprise deployment adds independent approval and Windows policy checks. Install the standalone updater once to check GitHub assets and update the main package when idle. Managed deployments still require two trusted signatures.

Explicit project preferences can be saved at turn end. One-time exceptions apply to the current request. Changes to an existing preference require confirmation. In Memory Review you can undo maintenance and disable project skills. Sharing and adoption in another project require separate approvals. Checking a task does not grant delivery approval.

Open the engineering tab to see Markdown checkboxes from `.tiangong-dsh/task-board.md`, design references and candidate live checks from `.tiangong-dsh/test-tiers.json`. Use `/plan`, `/review fast`, `/verify` or `/test-craft src/app.js` inside an ordinary message for contextual hints. The plugin never executes a declared command automatically. Checklist progress cannot grant acceptance or release.

Review references follow the project's product, design and security file priorities. After a successful edit, verification hints search the changed packages before their shared parents and show up to three skills. The path history stays within the current workspace, session and turn.

Personal Markdown rules in `tiangong/personal` under the DSH data directory apply across projects. Match headings or add a comment such as `<!-- tg: keywords=ZQK -->`. The native `memory_search` tool includes these read-only results in untyped global searches. Environment sections provide pointers only. Use `/personal-audit` for a summary, `/skill-craft audit` to inspect local skill files and `/repo-watch` to list locally recorded repository baselines.

Use the usage panel to filter by the session's initial directory and switch the heatmap between tokens and active sessions. Select a day for measured cache hits. Resuming an engineering task compares checklist counts without storing the task text. A standalone `/repo-watch local owner/name@BASE...HEAD` reads local comparison data for two full commit IDs. Only an explicit `/repo-watch check owner/name@BASE...main` requests a public GitHub comparison for a registered baseline. It sends the repository and revisions without credentials or local file contents. Neither operation updates the baseline.

1. **Dual-Root Markdown Memory & Triggered Recall (5 `memory_*` Tools)**
   - Save a memory globally or choose any visible DSH workspace, including one with no active sessions. Switching the list keeps the draft destination fixed. If the workspace disappears or its directory becomes unavailable, saving stops until you select a valid destination.
   - Persists human-readable Markdown memories with `MEMORY.md` indexes in `<workspace>/.tiangong-dsh/memory/` and `~/.dsh/tiangong/memory/`, exposing `memory_save`, `memory_update`, `memory_forget`, `memory_get`, and `memory_search`.
   - Injects a session-frozen first-turn memory index via `systemPrompt.section` (`tiangong:memory-index`, ranked by task relevance and priority to protect KV Cache), adds a cold-index convention lookup notice when appropriate, and triggers contextual reminders (error category, path glob, keyword) with revision-aware deduplication and same-turn `memory_get` suppression.
   - Supports an opt-in **strictly read-only** mount of legacy `~/.tiangong/memory` (off by default; zero writes or deletes ever touch `~/.tiangong`).

2. **Context Breakdown, Usage Insights, Cross-Session Search & Balance Alerts**
   - Builds on native DSH projections (`tokenUsage`, `contextPressure`, `contextBreakdown`, `sessionStats`, `modelSelection`) plus the incremental `tiangongUsage` (v3) projection to sync active/pending models, `reasoningEffort`, and `reasoningTokens` across the right-pane **Context** tab (`sidebar.right.pane.tab`), inline turn metrics (`conversation.chat.turnTail`), and the cross-session **Usage Insights** dashboard (`1d / 7d / 30d / all`, 90-day SVG heatmap, model & reasoning effort breakdowns, session rankings, optional local pricing table).
   - Adds a **Search** tab powered by native DSH `sessionQuery` with cursor pagination and session jumping.
   - Integrates `deepseekAccount` (60s TTL cache) for an Account Balance & Budget card and opt-in once-per-session-per-currency low-balance notices (unavailable balances are never treated as zero or allowed to block chat).

3. **P3 Runtime Safety Guards & Command Retry Hints**
   - Blocks destructive deletes, plain credential reads and destructive SQL. Dangerous Git actions prompt once per turn by default. The guard log can mute quality reminders. Review memory proposals and undo accepted changes in Memory review. The workbench keeps the optional Markdown board separate from evidence for staged changes.
   - Hooks `tools/post-execute` to append non-blocking, redacted hints on calibrated quoting/heredoc syntax errors or repeated diagnostics (`option`, `package`, `path`).

4. **P4 Workspace Dev Servers (5 `dev_server_*` Tools)**
   - Registers `dev_server_list`, `dev_server_configure`, `dev_server_start`, `dev_server_stop`, and `dev_server_logs` with dependency-ordered startup, cycle detection, ephemeral in-memory `env` injection, loopback-only port/HTTP readiness probes, redacted ring-buffer logs, and process-tree cleanup on dispose.
   - **Strict Write Isolation**: All UI and tool writes/deletes target `<workspace>/.tiangong-dsh/launch.json` exclusively; legacy `<workspace>/.tiangong/launch.json` entries and workspace project scripts (`package.json` / `pyproject.toml` / `manage.py`) are read-only inherited and never mutated.

5. **Native UI Slots & Security Guarantees**
   - **7 Main Panel Tabs**: Usage Insights (with Balance Card), Memory, Search, Dev Servers, Memory Review, Workbench and Guard Log, paired with the Host Probe diagnostics card.
   - **In-Conversation & Host Slots**: `conversation.input.right` quick memory overlay, `conversation.session.panel.section` session memory list, `sidebar.right.pane.tab`, `conversation.chat.turnTail`, `sidebar.panellist.trailing`, `plugins.detail.actions`, and `settings.section`.
   - Built atop 14 verbatim whitelisted upstream modules (`jlxzl/TianGong` `v0.29.0` `@ a0df6c9`), 7 loopback-restricted RPC channels, `--dsw-alias-*` light/dark theme tokens, `zh-CN`/`en-US` locales, and Bidi-aware credential redaction with zero residue on disable or uninstall.

---

## 许可与致谢 / License & Attribution

- **License**: `GPL-3.0-only`
- **Upstream Attribution**: 原生重写自 [jlxzl/TianGong](https://github.com/jlxzl/TianGong)（基于 GPL-3.0-only 完整保留上游版权与 14 个白名单模块源码，详见 `docs/REUSE.md`）。
