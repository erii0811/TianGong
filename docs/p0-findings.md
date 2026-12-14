# P0 结论（F1–F4 全部钉死）

- 日期：2026-12-14
- 宿主：DSH `0.3.0-rc.1`，profile `desktop` / `web`
- 依据：`cordis_inspect` 实时查询 + 安装目录包契约与 `~/.dsh/storages/session_projcache` 实证，不靠文档推测

## F1 侧栏独立面板：✅ 可行，不需要降级到设置页

三份证据：

1. `sidebar.panellist` 的 slot 合约原文：**"Each list id addresses the matching main panel; the sidebar owns the button and resolves its label from list metadata."**
   —— 侧栏负责画按钮，`id` 就是面板 id，我们不需要自己控制侧栏。
2. `main` 的 `keyDomain` 是 **"open: any string the owner dispatches (no compile-time key set)"**，接受任意自定义 key。
3. 已有先例：当前 profile 里第三方插件 `@xmanrui/dsh-im` 已占用 `main` 的 `xmanrui-dsh-im` key，并通过 `sidebar.panellist` + `plugins.detail.actions` 打开主面板。

落点确定（面板/槽位统一 ID `tiangong`，包名 `@erii0811/tiangong-dsh`）：

| 位置 | 注册 | 内容 |
|---|---|---|
| `sidebar.panellist` | `id: "tiangong"`，`order: 20` | 侧栏图标 |
| `main` | `key: "tiangong"` | 中央主面板（双页签：用量洞察 / 记忆管理） |
| `sidebar.panellist.trailing` | `id: "tiangong"` | 行尾角标（今日 token / 记忆条数 / 隐藏，可配置） |
| `settings.section` | `id: "tiangong"` | 插件配置与价格表 + 一键打开主面板 |
| `sidebar.right.pane.tab` | `key: "@erii0811/tiangong-dsh:context"` | 单会话上下文构成页签（经 `sidebarRightTabs` 注册） |
| `conversation.chat.turnTail` | `id: "tiangong-turn-tail"` | 每轮 token / 缓存 / 耗时行内条 |

结论：D2 决策落 **A（侧栏独立面板 + 统一双页签）**。

## F2 运行时 `node:sqlite` 与 Client React：✅ 可用

- DSH 桌面端自带运行时：`D:\Programs\DeepSeek Harness\resources\runtime\versions.json` → `node: "24.22.3"`（本地开发 Node `24.15.0`），原生支持 `node:sqlite` 与 `node:zlib`（含 zstd）。
- Client 端为 React 19（外部化 `react` / `react-dom`，产物以 `window.__ModuleLoader__.load({ id, factory })` 包裹）；使用 `React.createElement` 封装可同时兼容 React 18/19。

## F3 token / 成本数据源：✅ 已实证闭环

直接查验 `@deepseek-ai/dsh-token-meter`、`@deepseek-ai/dsh-session-stats`、`@deepseek-ai/dsh-session-projection` 及本机 `~/.dsh/storages/session_projcache/sessions/*.json`，确认 DSH `0.3.0-rc.1` 已原生维护并按会话缓存以下投影：

1. **`tokenUsage`（ver 2）**：`totals: { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }` 与 `last: { turn, step, buckets }`（已正确处理 `llm/retry-started` 替换语义）。
2. **`contextPressure`（ver 6）**：`{ surfaceTokens, contextWindow?, pressureTokens?, sampledSurfaceTokens? }`。
3. **`contextBreakdown`（ver 7）**：`{ systems, surfaceTokens, breakdown: { systemTokens, toolsTokens, messageTokens } }`。
4. **`sessionStats`（ver 1）**：`{ turns, steps, llmMs, toolMs, ttftMs, ttftSteps, decodeMs, decodeTokens }`。
5. **`modelSelection`（ver 3）**、**`title`**、**`titleInput`**、**`turnOutline`**、**`workingDirectory`**、**`sessionListMetadata`**。

**选定方案**：
- 单会话右侧「上下文」页签直接订阅 DSH 内置投影（`useProjection('contextPressure' | 'contextBreakdown' | 'tokenUsage' | 'sessionStats' | 'modelSelection')`），零轮询、零重复计算。
- 注册 1 个轻量自定义投影 **`tiangongUsage`**（`ctx.sessionProjections.register`），采用与 `dsh-token-meter` 相同的 `llm/retry-started` 语义增量折叠每轮明细（供 `conversation.chat.turnTail`）及 `byDay` / `byModel` 分桶（供 1d/7d/30d 与热力图）。
- 跨会话汇总引擎优先读取 `sessionProjectionCache` / `session_projcache/sessions/*.json` + 增量摘要缓存（不解压 `session.v4.jsonl.zstd`），对插件安装前的历史会话直接兜底复用其内置 `tokenUsage` / `sessionStats` / `modelSelection` / `title`，保证 1000 会话首屏 < 300ms。

## F4 持久化形态：✅ 已实证闭环

查验 `@deepseek-ai/dsh-storage-domain` 与 `@deepseek-ai/dsh-storage-json` 源码确认：
- `storageDomain.open(spec)` 通过结构化鸭子类型调用 `schema.parse()` / `schema.safeParse()`（无需依赖外部 `zod` 包），底层 `json` 后端以原子写落盘至 `~/.dsh/storages/`，支持 `single` 与 `per-record` 布局，跨会话跨重启稳定。
- 记忆本体按已确认方案采用**双根目录 Markdown + `MEMORY.md`**：
  - 项目级：`<workspace>/.tiangong-dsh/memory/*.md` + `MEMORY.md`
  - 全局级：`~/.dsh/tiangong/memory/*.md` + `MEMORY.md`
  - 复用 `src/upstream/memory-files.mjs` + `src/upstream/atomic-fs.mjs` + `src/upstream/privacy-redact.mjs`，并在 `src/dsh/memory/paths.mjs` 包一层双根路径与符号链接防逃逸守卫。
- 插件设置、记忆元数据（置顶/禁用/触发器/命中统计）与跨会话用量索引缓存存入 `storageDomain`（单测无宿主时回落原子 JSON 文件）。
- 外部只读源：`~/.tiangong/memory/` 通过设置开关控制（默认关闭），仅读不写。

## 探针实测验证记录

- [x] F1 侧栏独立面板契约确认
- [x] F2 Node 24.22.3 运行时确认
- [x] F3 `sessionProjections` 内置投影与 `tiangongUsage` 扩展方案确认
- [x] F4 双根 Markdown + `storageDomain` 混合持久化方案确认
- [x] M0 最小探针 bundle 在隔离 `dsh web`（`tiangong-dev`）安装、页面渲染与卸载清理实测：
  - `dsh plugin --profile tiangong-dev add` 零兼容告警安装并自动登记至 `dsh.profile.bundles`；
  - 浏览器实测侧栏图标、`main('tiangong')` 双 Tab 占位、`settings.section('tiangong')`（点击「打开天工面板」正确 `close()` 并切换面板）、插件列表与详情页 `docs/DETAIL.md` 均正常，浅/深色与中英文零报错零溢出；
  - 实机 `/api/tiangong-dsh/probe` 返回 `Node v24.22.3`、`13` 上游模块就绪，8/8 DSH Host 核心服务（`connection` / `tools` / `systemPrompt` / `sessionProjections` / `sessionProjectionCache` / `storageDomain` / `sessions` / `agents`）全部可用；`probe.ping` 脱敏实测拦截密钥；非 loopback `Origin` 请求返回 `HTTP 403 forbidden`；
  - `dsh plugin --profile tiangong-dev remove @erii0811/tiangong-dsh` 卸载后 profile 零残留。
