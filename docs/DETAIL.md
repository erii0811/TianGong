# 天工（TianGong）· `@erii0811/tiangong-dsh`

面向 **DeepSeek Harness (`>=0.3.0-rc.1 <0.4.0`)** 原生重写的开发增强插件，集成了双根目录 Markdown 记忆与按需召回、单会话上下文构成与跨会话用量洞察/全文检索、账号余额预警、P3 事中安全围栏与命令纠偏，以及写隔离的工作区开发服务器管理。

---

## 中文简介

### 当前版本能力（`0.2.0-alpha.2`）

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
   - **安全与审查**默认拒绝高危递归删除、明文凭据读取和破坏性 SQL。危险 Git 首次询问，超过同轮上限拒绝。达到源码变更阈值时须核验独立审查，静默和聊天标记不能解除欠审。例外只适用于经原生单次批准的低风险本地提交。记忆评审提供复发分析、纠错、采纳、撤销和项目技能库。工程蓝图区分本地测试与交付验收，支持原主会话暂停、恢复和安全收工。在已登记的工作区暂停并排空后，可确认一次跨主会话接力。后继仅承接调度，旧根经 DSH 工具管线的写入受限。重启后请先核对并重连后继。交接结果不明时保持冻结，禁止重新创建或自动提交。
   - **实机证明**由管理员在 Host 配置 `liveAuthority` 中固定验收方公钥、工作区、任务、套件、DSH 版本和实测范围。v2 另需 `artifact` 和 `environment` 两项 SHA-256 摘要。Desktop 须选择 `gpuMode`，默认启动对应 `default`，经批准仅跳过 DX12 信息采集时对应 `skip-dx12-info`。插件不会改变启动参数。旧版证明须重签。高风险任务完成本地测试及独立审查后，交付核验会生成最多 1 小时有效的请求。独立方实测签发后再次核验并明确确认。签发私钥不进入插件。审后变化、换代、缺证、过期或上游高风险任务失效时停止计入交付，紧急批准不能豁免。正式发行另需独立双签。
   - **命令纠偏（`tools/post-execute`）**：对已校准的引号/heredoc 语法错误或连续两次同类诊断失败（`option` / `package` / `path`）非阻断追加脱敏写法建议。

4. **P4 开发服务器管理（5 个开发服务工具）**
   - **5 个工具**：注册 `dev_server_list`、`dev_server_configure`、`dev_server_start`、`dev_server_stop`、`dev_server_logs`，支持拓扑依赖启动与环检测、内存级临时 `env` 透传（绝不落盘）、Loopback 端口/HTTP 就绪探针、脱敏环形日志缓冲与跨平台进程树清理。
   - **严格配置写隔离**：新增、编辑、采纳与删除**仅写入** `<workspace>/.tiangong-dsh/launch.json`；可只读继承 `<workspace>/.tiangong/launch.json` 与只读探测 `package.json` / `pyproject.toml` / `manage.py` 候选，**绝不**写入或删除 `<workspace>/.tiangong/` 内的任何文件。

5. **全量原生 UI 槽位与安全基座**
   - **主面板 7 页签**（`main` + `sidebar.panellist`）：用量洞察（含余额卡）、记忆管理、会话检索、开发服务、记忆评审、工程蓝图与守卫审计，底部附 Host 探针连通与脱敏自检卡。
   - **对话内槽位**：输入框右侧记忆速览浮层（`conversation.input.right`）、单会话面板记忆分栏（`conversation.session.panel.section`）、右侧上下文页签（`sidebar.right.pane.tab`）、轮次行内用量条（`conversation.chat.turnTail`）、侧栏行尾角标（`sidebar.panellist.trailing`）、插件详情页按钮（`plugins.detail.actions`）与完整设置页（`settings.section`）。
   - **工程与隐私基线**：零修改复用 14 个上游白名单模块（同步至 `jlxzl/TianGong` `v0.29.0` `a0df6c9`），7 条 Loopback 限制 RPC 通道，全链路 `--dsw-alias-*` 亮暗主题自适应、中英双语切换与 Bidi 切点感知凭据脱敏；禁用或卸载零残留。

---

## English Overview

**TianGong (`@erii0811/tiangong-dsh`)** is a native DeepSeek Harness (`>=0.3.0-rc.1 <0.4.0`) plugin combining dual-root Markdown memory recall, context/usage analytics, cross-session search, balance alerts, runtime safety guards, and workspace dev server management.

### Release Highlights (`0.2.0-alpha.2`)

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
   - Blocks destructive deletes, plain credential reads and destructive SQL. Dangerous Git actions prompt once per turn by default. The guard log can mute quality reminders. Review memory proposals and undo accepted changes in Memory review. The blueprint matches test results to file versions before manual acceptance.
   - Hooks `tools/post-execute` to append non-blocking, redacted hints on calibrated quoting/heredoc syntax errors or repeated diagnostics (`option`, `package`, `path`).

4. **P4 Workspace Dev Servers (5 `dev_server_*` Tools)**
   - Registers `dev_server_list`, `dev_server_configure`, `dev_server_start`, `dev_server_stop`, and `dev_server_logs` with dependency-ordered startup, cycle detection, ephemeral in-memory `env` injection, loopback-only port/HTTP readiness probes, redacted ring-buffer logs, and process-tree cleanup on dispose.
   - **Strict Write Isolation**: All UI and tool writes/deletes target `<workspace>/.tiangong-dsh/launch.json` exclusively; legacy `<workspace>/.tiangong/launch.json` entries and workspace project scripts (`package.json` / `pyproject.toml` / `manage.py`) are read-only inherited and never mutated.

5. **Native UI Slots & Security Guarantees**
   - **7 Main Panel Tabs**: Usage Insights (with Balance Card), Memory, Search, Dev Servers, Memory Review, Blueprint and Guard Log, paired with the Host Probe diagnostics card.
   - **In-Conversation & Host Slots**: `conversation.input.right` quick memory overlay, `conversation.session.panel.section` session memory list, `sidebar.right.pane.tab`, `conversation.chat.turnTail`, `sidebar.panellist.trailing`, `plugins.detail.actions`, and `settings.section`.
   - Built atop 14 verbatim whitelisted upstream modules (`jlxzl/TianGong` `v0.29.0` `@ a0df6c9`), 7 loopback-restricted RPC channels, `--dsw-alias-*` light/dark theme tokens, `zh-CN`/`en-US` locales, and Bidi-aware credential redaction with zero residue on disable or uninstall.

---

## 许可与致谢 / License & Attribution

- **License**: `GPL-3.0-only`
- **Upstream Attribution**: 原生重写自 [jlxzl/TianGong](https://github.com/jlxzl/TianGong)（基于 GPL-3.0-only 完整保留上游版权与 14 个白名单模块源码，详见 `docs/REUSE.md`）。
