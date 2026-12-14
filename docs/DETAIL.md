# 天工（TianGong）· `@erii0811/tiangong-dsh`

面向 **DeepSeek Harness (`>=0.3.0-rc.1 <0.4.0`)** 原生重写的双根记忆与上下文用量洞察插件。

---

## 中文简介

### 核心能力规划（v1）

1. **双根目录 Markdown 记忆与触发注入（M1）**
   - **双根落盘**：项目级 `<workspace>/.tiangong-dsh/memory/*.md` 与全局级 `~/.dsh/tiangong/memory/*.md`，各自维护 `MEMORY.md` 索引。
   - **安全写入**：内置重复检测、明文凭据拒绝（复用上游 `privacy-redact`）与路径逃逸防护；可选只读挂载外部 `~/.tiangong/memory`（默认关闭，永不写回）。
   - **稳定召回**：首轮经 `systemPrompt.section` 注入按优先级排序的记忆索引（单会话冻结以保护 KV Cache），对话中按报错指纹、路径 glob 与关键词按需提醒（同会话每条最多提醒 1 次）。

2. **单会话上下文与跨会话用量洞察（M2）**
   - **零重复计算**：复用 DSH 内置 `tokenUsage`、`contextPressure`、`contextBreakdown`、`sessionStats` 投影，并扩展轻量 `tiangongUsage` 投影记录轮次、按日与按模型分桶。
   - **全视图覆盖**：提供主面板「用量洞察」（`1d / 7d / 30d` 汇总、SVG 活动热力图、模型分布、会话排行）、右侧栏「上下文」构成页签与对话轮次行内统计条；可选开启用户自定义模型参考价格表。

### 当前版本状态（`0.1.0-alpha.0` · M0 底座）

- 已完成 DSH Cordis Host / Client 插件架构、13 个上游白名单核心模块零修改复用、Loopback 安全 RPC 载体（`/api/tiangong-dsh/probe`）与自检探针界面。
- 支持主题自适应（绑定 `--dsw-alias-*` 变量）与中英双语切换，卸载或禁用后不留残留注册与后台任务。

---

## English Overview

**TianGong (`@erii0811/tiangong-dsh`)** is a native DeepSeek Harness (`>=0.3.0-rc.1 <0.4.0`) plugin for persistent developer memory and transparent context/usage analytics.

### Planned v1 Capabilities

1. **Dual-Root Markdown Memory & Triggered Recall (M1)**
   - Stores human-readable Markdown memories with `MEMORY.md` indexes in both project scope (`<workspace>/.tiangong-dsh/memory/`) and global scope (`~/.dsh/tiangong/memory/`).
   - Enforces deduplication, credential rejection, and output redaction on every memory operation, plus an opt-in read-only mount for legacy `~/.tiangong/memory`.
   - Injects a session-frozen first-turn memory index via `systemPrompt.section` and surfaces error/path/keyword reminders at most once per memory per session.

2. **Context Breakdown & Cross-Session Usage Insights (M2)**
   - Builds on native DSH projections (`tokenUsage`, `contextPressure`, `contextBreakdown`, `sessionStats`) and adds a lightweight `tiangongUsage` projection.
   - Delivers a right-pane Context tab, a cross-session Usage Insights dashboard (`1d / 7d / 30d`, SVG activity heatmap, model split, session rankings), inline turn metrics, and an opt-in reference pricing table.

### Current Release Status (`0.1.0-alpha.0` · M0 Probe)

- Ships the DSH Cordis Host/Client foundation, 13 verbatim whitelisted upstream utility modules, loopback-restricted `/api/tiangong-dsh/probe` RPC, and an interactive Host Probe panel.
- Adapts cleanly to DSH light/dark themes (`--dsw-alias-*`) and Chinese/English locales, with complete cleanup on disable or uninstall.

---

## 许可与致谢 / License & Attribution

- **License**: `GPL-3.0-only`
- **Upstream Attribution**: 原生重写自 [jlxzl/TianGong](https://github.com/jlxzl/TianGong)（基于 GPL-3.0-only 完整保留上游版权与白名单模块源码，详见 `docs/REUSE.md`）。
