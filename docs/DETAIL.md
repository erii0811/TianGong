# 天工（TianGong）· `@erii0811/tiangong-dsh`

面向 **DeepSeek Harness (`>=0.3.0-rc.1 <0.4.0`)** 原生重写的开发增强插件，集成了双根目录 Markdown 记忆与按需召回、单会话上下文构成与跨会话用量洞察/全文检索、账号余额预警、P3 事中安全围栏与命令纠偏，以及写隔离的工作区开发服务器管理。

---

## 中文简介

### 当前版本能力（`0.2.0-alpha.0`）

1. **双根目录 Markdown 记忆与智能召回（10 个工具之 5 个记忆工具）**
   - **双根落盘**：项目级 `<workspace>/.tiangong-dsh/memory/*.md` 与全局级 `~/.dsh/tiangong/memory/*.md`，各自维护 `MEMORY.md` 索引；暴露 5 个工具：`memory_save`、`memory_update`、`memory_forget`、`memory_get`、`memory_search`。
   - **稳定召回与反重复**：首轮经 `systemPrompt.section`（`tiangong:memory-index`）按任务相关度与优先级注入索引（单会话冻结以保护 KV Cache），无项目索引且询问项目约定时提供冷索引边界提示；对话中按报错类别、路径 glob 与关键词按需提醒（支持按记忆版本去重及同轮 `memory_get` 全文抑重）。
   - **只读挂载隔离**：可选只读挂载外部 `~/.tiangong/memory`（默认关闭），仅支持浏览与检索，**严禁**向 `~/.tiangong` 写入、修改或删除任何文件。

2. **用量洞察、全文检索与余额预算预警**
   - **单会话与跨会话洞察**：复用 DSH 原生 `tokenUsage` / `contextPressure` / `contextBreakdown` / `sessionStats` / `modelSelection` 投影与自定义 `tiangongUsage`（v2）投影，全链路同步当前与待切换模型及推理档位（`reasoningEffort` / `reasoningTokens`），提供主面板「用量洞察」（`1d / 7d / 30d / all`、90 天 SVG 热力图、按模型与推理档位分布联动筛选、会话排行、可选本地价格表估算）、右侧栏「上下文」构成页签与对话轮次行内用量微条。
   - **跨会话全文检索**：主面板「会话检索」页签接入 DSH 原生 `sessionQuery`，支持历史与活跃会话关键词检索、游标翻页、详情展开与会话跳转。
   - **账号余额与预算提醒**：接入 `deepseekAccount`（60 秒缓存），在「用量洞察」顶部展示账户余额与预算卡，并在超过用户设定低水位阈值时按「每会话每币种 1 次」温和提醒（余额不可知或未登录时绝不按 0 处理、绝不阻断对话）。

3. **P3 事中安全围栏与非阻断命令纠偏**
   - **安全围栏（`tools/pre-execute`）**：严格遵循 `cancel / deny > ask > allow` 单调收紧合并原则，默认对 4 类高危操作（递归强删、明文读取凭据/私钥、破坏性 SQL、危险 Git 历史改写）及 `git commit` 提交前审查返回 `ask` 确认；仅识别真实用户正文中的 `#allow-danger` / `#skip-review`（O(N) 剥离围栏代码块、行内代码、引用行与引号短语）实现单轮放行。
   - **命令纠偏（`tools/post-execute`）**：对已校准的引号/heredoc 语法错误或连续两次同类诊断失败（`option` / `package` / `path`）非阻断追加脱敏写法建议。

4. **P4 开发服务器管理（5 个开发服务工具）**
   - **5 个工具**：注册 `dev_server_list`、`dev_server_configure`、`dev_server_start`、`dev_server_stop`、`dev_server_logs`，支持拓扑依赖启动与环检测、内存级临时 `env` 透传（绝不落盘）、Loopback 端口/HTTP 就绪探针、脱敏环形日志缓冲与跨平台进程树清理。
   - **严格配置写隔离**：新增、编辑、采纳与删除**仅写入** `<workspace>/.tiangong-dsh/launch.json`；可只读继承 `<workspace>/.tiangong/launch.json` 与只读探测 `package.json` / `pyproject.toml` / `manage.py` 候选，**绝不**写入或删除 `<workspace>/.tiangong/` 内的任何文件。

5. **全量原生 UI 槽位与安全基座**
   - **主面板 4 页签**（`main` + `sidebar.panellist`）：用量洞察（含余额卡）、记忆管理、会话检索、开发服务，底部附 Host 探针连通与脱敏自检卡。
   - **对话内槽位**：输入框右侧记忆速览浮层（`conversation.input.right`）、单会话面板记忆分栏（`conversation.session.panel.section`）、右侧上下文页签（`sidebar.right.pane.tab`）、轮次行内用量条（`conversation.chat.turnTail`）、侧栏行尾角标（`sidebar.panellist.trailing`）、插件详情页按钮（`plugins.detail.actions`）与完整设置页（`settings.section`）。
   - **工程与隐私基线**：零修改复用 14 个上游白名单模块（同步至 `jlxzl/TianGong` `v0.29.0` `a0df6c9`），5 条 Loopback 限制 RPC 通道，全链路 `--dsw-alias-*` 亮暗主题自适应、中英双语切换与 Bidi 切点感知凭据脱敏；禁用或卸载零残留。

---

## English Overview

**TianGong (`@erii0811/tiangong-dsh`)** is a native DeepSeek Harness (`>=0.3.0-rc.1 <0.4.0`) plugin combining dual-root Markdown memory recall, context/usage analytics, cross-session search, balance alerts, runtime safety guards, and workspace dev server management.

### Release Highlights (`0.2.0-alpha.0`)

1. **Dual-Root Markdown Memory & Triggered Recall (5 `memory_*` Tools)**
   - Persists human-readable Markdown memories with `MEMORY.md` indexes in `<workspace>/.tiangong-dsh/memory/` and `~/.dsh/tiangong/memory/`, exposing `memory_save`, `memory_update`, `memory_forget`, `memory_get`, and `memory_search`.
   - Injects a session-frozen first-turn memory index via `systemPrompt.section` (`tiangong:memory-index`, ranked by task relevance and priority to protect KV Cache), adds a cold-index convention lookup notice when appropriate, and triggers contextual reminders (error category, path glob, keyword) with revision-aware deduplication and same-turn `memory_get` suppression.
   - Supports an opt-in **strictly read-only** mount of legacy `~/.tiangong/memory` (off by default; zero writes or deletes ever touch `~/.tiangong`).

2. **Context Breakdown, Usage Insights, Cross-Session Search & Balance Alerts**
   - Builds on native DSH projections (`tokenUsage`, `contextPressure`, `contextBreakdown`, `sessionStats`, `modelSelection`) plus the incremental `tiangongUsage` (v2) projection to sync active/pending models, `reasoningEffort`, and `reasoningTokens` across the right-pane **Context** tab (`sidebar.right.pane.tab`), inline turn metrics (`conversation.chat.turnTail`), and the cross-session **Usage Insights** dashboard (`1d / 7d / 30d / all`, 90-day SVG heatmap, model & reasoning effort breakdowns, session rankings, optional local pricing table).
   - Adds a **Search** tab powered by native DSH `sessionQuery` with cursor pagination and session jumping.
   - Integrates `deepseekAccount` (60s TTL cache) for an Account Balance & Budget card and opt-in once-per-session-per-currency low-balance notices (unavailable balances are never treated as zero or allowed to block chat).

3. **P3 Runtime Safety Guards & Command Retry Hints**
   - Hooks `tools/pre-execute` using monotonic tightening (`cancel / deny > ask > allow`) to prompt via `ask` on 4 high-risk categories (recursive force deletion, plaintext secret/key reads, destructive SQL, dangerous Git history rewrites) and `git commit` pre-commit review, honoring `#allow-danger` / `#skip-review` only in active user prose (stripping fenced/inline code, quotes, and blockquotes).
   - Hooks `tools/post-execute` to append non-blocking, redacted hints on calibrated quoting/heredoc syntax errors or repeated diagnostics (`option`, `package`, `path`).

4. **P4 Workspace Dev Servers (5 `dev_server_*` Tools)**
   - Registers `dev_server_list`, `dev_server_configure`, `dev_server_start`, `dev_server_stop`, and `dev_server_logs` with dependency-ordered startup, cycle detection, ephemeral in-memory `env` injection, loopback-only port/HTTP readiness probes, redacted ring-buffer logs, and process-tree cleanup on dispose.
   - **Strict Write Isolation**: All UI and tool writes/deletes target `<workspace>/.tiangong-dsh/launch.json` exclusively; legacy `<workspace>/.tiangong/launch.json` entries and workspace project scripts (`package.json` / `pyproject.toml` / `manage.py`) are read-only inherited and never mutated.

5. **Native UI Slots & Security Guarantees**
   - **4 Main Panel Tabs**: Usage Insights (with Balance Card), Memory, Search, and Dev Servers, paired with the Host Probe diagnostics card.
   - **In-Conversation & Host Slots**: `conversation.input.right` quick memory overlay, `conversation.session.panel.section` session memory list, `sidebar.right.pane.tab`, `conversation.chat.turnTail`, `sidebar.panellist.trailing`, `plugins.detail.actions`, and `settings.section`.
   - Built atop 14 verbatim whitelisted upstream modules (`jlxzl/TianGong` `v0.29.0` `@ a0df6c9`), 5 loopback-restricted RPC channels, `--dsw-alias-*` light/dark theme tokens, `zh-CN`/`en-US` locales, and Bidi-aware credential redaction with zero residue on disable or uninstall.

---

## 许可与致谢 / License & Attribution

- **License**: `GPL-3.0-only`
- **Upstream Attribution**: 原生重写自 [jlxzl/TianGong](https://github.com/jlxzl/TianGong)（基于 GPL-3.0-only 完整保留上游版权与 14 个白名单模块源码，详见 `docs/REUSE.md`）。
