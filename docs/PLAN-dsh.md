# 天工（TianGong）→ DeepSeek Harness 原生重写计划

- 计划版本：v0（2026-12-14）
- 目标宿主：DeepSeek Harness `0.3.0-rc.1`，profile `desktop`
- 参考实现：<https://github.com/jlxzl/TianGong> v0.25.3（Antigravity 2.0 插件，GPL-3.0）
- fork：`erii0811/TianGong`，分支 `dsh`（origin = fork，upstream = jlxzl/TianGong）
- 许可证：GPL-3.0-only（继承上游，已确认接受）
- 状态：**仓库已就位，P0 未开工**

## 0. 前提与边界

1. **是重写，不是移植。** 参考实现的代码与 Antigravity 宿主 API 深度绑定（`plugin.json` + `hooks.json` + Sidecar + CDP + `~/.gemini` 目录约定），在 DSH 里一行都跑不起来。本计划只借用它的产品设计意图，实现全部走 DSH 原生扩展点。
2. **接受 GPL-3.0，复用白名单模块。** 已确认整个 bundle 按 GPL-3.0 开源，因此可以直接复用上游与宿主无关的模块（见 §2.1），不必重写脱敏与密钥扫描。分发时必须附完整源码并保留版权与许可声明。
3. **不追求功能对等。** 天工有 30+ 能力模块，其中约一半是 Antigravity 宿主专属，搬不过来（见 §1）。v1 只做在 DSH 里有日常价值的两块。
4. **一切以运行中的 DSH 为准。** 本计划引用的 Service / Slot / Tool 契约均来自 `cordis_inspect` 实时查询；DSH 升级后需按 `dsh-upgrade-plugin` 流程回归。

## 1. 可移植性判定

| 天工模块 | 判定 | DSH 落点 |
|---|---|---|
| 记忆 `memory_*` + 首轮注入 + 触发提醒 + 收件箱 | ✅ 可移植，价值最高 | `ctx.tools.register` + `ctx.systemPrompt.section()` + `agent.inject()` + 自建存储 |
| 用量洞察（token / 成本 / 热力图 / 跨会话搜索） | ✅ 可移植，数据源换成 DSH 会话日志 | `sessionQuery` + `sessionProjections` + `tokenMeter` + 侧栏面板 |
| 单会话上下文构成 / 上下文税体检 | ✅ 可移植 | `sessionProjections` + 右侧 pane tab / `conversation.chat.turnTail` |
| 事中安全围栏（危险命令拦截） | ✅ 可移植 | `tools/pre-execute` 返回 `ask`（需要问用户，不能用同步 `guard`） |
| `/review` 审查门禁 + 提交前拦截 | ⚠️ 可做，但要重写规则 | skill + `tools/pre-execute` 匹配 `git commit` + `turn/end` 兜底 |
| 开发服务器管理（`launch.json` / 依赖编排 / 就绪探针 / 日志） | ⚠️ 可做但最重 | `subprocess` + 工具 + 面板；进程树管理是主要成本 |
| 配额守卫 / 3P 池 / 冷启动熔断 / 账号隔离 | ❌ 不可移植 | 依赖 Antigravity LS 采样与模型池，DSH 无对应物；最多做「DSH 余额 + token 预算」轻量提醒 |
| 会话三 Tab 胶囊、CDP 面板、Sidecar、Flow 生图、Swarm 蓝图 / relay / pause-resume | ❌ 不做 | 属于宿主 UI 改造或 Antigravity 专属编排，DSH 的对应能力（subagent / workflow / agentTeams）已是另一套形态 |

## 2. 总体架构

一个 bundle，Host 半负责计算与持久化，Client 半只负责渲染。

```
tiangong-dsh/
  package.json          # private, engines.dsh, dsh.client 段, ./client 导出
  cordis.patch.yml      # 1 个 Host row + 1 个 Client row
  index.js              # Host: apply() —— 工具 / prompt section / guard / storage
  client.js             # Client: 槽位注册（面板、设置页、行内条）
  locale/{zh-CN,en-US}.yml
  docs/DETAIL.md        # 插件详情页
  docs/preview.svg
  icon.svg
```

数据流（严格遵守 DSH 的「会话日志是唯一真相」原则）：

```
session events → 自建 sessionProjections key（增量折叠）→ wire.view → Client slot 渲染
                                                      ↘ 磁盘缓存（冷启动只回放尾巴）
```

- Client 不 fold 会话事件、不读 DOM、不 import 任何 DSH Client 包；样式只用 `--dsw-alias-*` token。
- 记忆是派生缓存，不是第二真相源；注入内容必须能由记忆文件本身重建。
- 不向 session 追加自定义 `type` 事件。

### 2.1 复用白名单（实测依赖闭包）

上游 `src/core/` 不依赖任何第三方包（只用 `node:` 内置模块），但内部耦合很深。以下是算出来的传递闭包，决定「取哪一块」：

| 上游入口 | 闭包规模 | 用途 | 取用 |
|---|---|---|---|
| `privacy-redact.mjs` | 1 文件 / 98 KB | 凭据识别与脱敏 | ✅ 全量复用 |
| `secret-scan.mjs` | +8 文件 / 232 KB | 存量扫描、库文件检查 | ✅ 全量复用（P3 才用得上） |
| `memory-files.mjs` + `memory-file-guard.mjs` | 7 文件 / 196 KB | Markdown 记忆的读写与路径守卫 | ✅ 全量复用 |
| `workspace-key.mjs` + `repo-memory-key.mjs` + `error-fingerprint.mjs` + `memory-delivery-format.mjs` | 6 文件 / 187 KB | 工作区哈希、错误分类、记忆送达格式 | ✅ 全量复用 |
| `memory-service.mjs` + `memory-intent.mjs` | **51 文件 / 1.37 MB** | — | ❌ 不取：会把 `antigravity-db`、`evolution-store`、`quota-store`、`protobuf` 拖进来，服务层自写 |
| `reminder-engine.mjs` | 24 文件 / 704 KB | — | ⚠️ 只重写触发匹配逻辑，不取依赖 |
| `antigravity-db` / `session-detail` / `context-ledger` / `quota-*` / `host-*` / `sidecar-*` / `evolution-*` | — | Antigravity 专属 | ❌ 分支内删除 |

合计约 **16 个文件 / 约 700 KB**。这是 fork 的真正价值：脱敏正则族和密钥扫描是最费时、最容易漏的部分，直接拿上游的成熟实现。

复用纪律：
1. 每个取用文件头部保留 GPL-3.0 声明，`docs/REUSE.md` 记录「文件名 → 上游 commit → 取用原因」。
2. 不修改上游文件内容；需要改行为时在外面包一层适配，方便日后 `git rebase upstream/main`。
3. 目录区分：上游原样文件放 `src/upstream/`，我们自己的代码放 `src/dsh/`，一眼能看出边界。

## 3. 阶段计划

工作量为人日粗估，单人，含自测。

### P0 可行性钉死（0.5 人日）

目的：把三个「可能不存在」的能力先验证掉，避免后两阶段建立在错误假设上。

1. **侧栏入口是否开放**：✅ 已确认开放（`keyDomain` 为 open、`sidebar.panellist` 合约明确、已有第三方插件先例），见 `docs/p0-findings.md` F1。
2. **token / 成本数据源**：确认 `sessionProjections` 已有 key 里是否含 usage；没有则用 `tokenMeter.measure()` + 事件折叠自建投影。
3. **持久化形态**：`storageDomain.open(spec)` 的最小可用写法（或 `storageJson`），确认跨会话、跨重启稳定。
4. **运行时兼容**：✅ 已确认 DSH 自带 Node `24.22.3`，`node:sqlite` 直接可用（F2）。

验收：`docs/p0-findings.md` 一页结论，四个问题各有选定方案与备选。

### P1 记忆（3–4 人日）

**1a 工具与存储（1.5d）**
- 5 个工具：`memory_save` / `memory_update` / `memory_forget` / `memory_get` / `memory_search`（`ctx.tools.register`，工具名先查 `Tool.listTools` 防冲突）
- 存储：项目级 `<workspace>/.tiangong-dsh/memory/*.md` + 全局级 `~/.dsh/tiangong/memory/*.md`，带 `MEMORY.md` 索引；一条记忆一个 Markdown 文件
- 写入前查重、检测密钥即拒绝、输出前统一脱敏 —— 直接取用 `src/upstream/privacy-redact.mjs`，不自研正则族

**1b 注入（1d）**
- 新会话首轮：`ctx.systemPrompt.section()` 注入索引（每行「编号｜类型｜标题｜适用条件」，≤ 2000 token，按 feedback → user → lesson → project → reference 排序）
- 触发提醒（v1 只做三类）：报错类别、路径 glob、关键词；走 `agent.inject()`，同一会话同一条只提醒一次

**1c 管理界面（1d）**
- `settings.section` 加「天工记忆」：列表 / 搜索 / 编辑 / 删除 / 置顶
- 可选：`sidebar.panellist.trailing` 显示记忆条数

验收：
- 新会话第一轮请求里能看到记忆索引（日志可查）
- `memory_save` 写入后，新会话 `memory_search` 能命中
- 禁用插件后 prompt 无残留、无后台写入
- 卸载后工作区与 `~/.dsh` 不留下未被清理的文件

风险：注入体积挤占上下文（需硬上限 + 可关）；记忆文件与 Antigravity 侧 `~/.tiangong` 双写冲突（v1 不写它）。

### P2 用量与上下文洞察（3–4 人日）

**2a 单会话（1.5d）**：`sidebar.right.pane.tab` 一个「上下文」页签 —— 已用比例、分类构成条、可用空间、缓存命中（若可得）、预估成本。

**2b 跨会话（1.5d）**：侧栏「天工」面板 —— 1d / 7d / 30d 的 token 与成本、会话排行、活动热力图（SVG）、按模型分布。

**2c 行内（0.5d）**：`conversation.chat.turnTail` 显示本轮 token 与耗时。

验收：
- 数字与 DSH 自身会话统计抽样 3 个会话手工核对一致
- 1000 会话规模下首屏 < 300ms（靠增量投影 + 磁盘缓存）
- 面板在浅色/深色主题、中英文 locale 下都正常

风险：历史会话多时聚合慢；成本口径需要价格表（见 D4）。

### P3 守护（可选，2–3 人日）

- 危险命令围栏：`tools/pre-execute` 命中危险模式时返回 `ask`（不用同步 `guard`，因为需要问用户）
- 提交前审查门禁：`review` skill + `tools/pre-execute` 拦 `git commit` + `turn/end` 兜底

验收：危险命令拦一次、放行码可放行一次；`git commit` 无缝审查放行需显式确认。

### P4 开发服务器（可选，最大，4–6 人日）

- 兼容读取/写入 `.tiangong/launch.json`
- 工具：`dev_server_list` / `start` / `stop` / `logs`（`subprocess` 服务）
- 面板：服务列表、启停、日志浮层
- 主要成本：Windows 进程树清理、端口探测与占用诊断

## 4. 验证清单（每阶段通用）

1. 先在 workspace 里写成 bundle，`plugin_manager` `install_bundle` 安装，读返回的 `application` / `warnings` 判断是否生效
2. 新开一个会话验证工具、注入、面板
3. `cordis_inspect` 复核工具注册与 Config，而不是只看 `list_plugins`
4. 在 `http://127.0.0.1:9863` 页面确认渲染、主题、locale、图标与详情图
5. 卸载/禁用后确认无残留注册、无后台任务

## 5. 待拍板决策

| 编号 | 决策 | 选项 | 建议 |
|---|---|---|---|
| D1 | 记忆数据放哪 | A 只放 DSH 自有目录 / B 只读导入 `~/.tiangong` / C 与 Antigravity 双写共享 | ✅ 已定 **A + 可选 B**，不做双写 |
| D2 | 主面板落点 | A 侧栏独立面板 / B 设置页 / C 右侧 pane tab | ✅ 已定 **A**（F1 证实可行） |
| D3 | v1 范围 | A 记忆 + 用量 / B 只记忆 / C 记忆 + 用量 + P3 | ✅ 已定 **A** |
| D4 | 成本估算 | A 只展示 token / B token + 可配置价格表算成本 | ✅ 已定 **B**，价格表放 Config，默认关闭 |
| D5 | 代码来源 | A 全自写 / B fork + 白名单复用 | ✅ 已定 **B**，接受 GPL-3.0 |

## 6. 明确不做

- 配额守卫、3P 池封锁、冷启动熔断、多账号隔离
- 会话三 Tab 胶囊、CDP/Redux 面板、Sidecar、静默热更新
- Google Flow 生图、Sculta 3D、Swarm 蓝图 / relay / handoff 编排
- 任何形式的「在 DSH 里加载 Antigravity 插件」

## 7. 依赖与版本

- `engines.dsh`: `>=0.3.0-rc.1 <0.4.0`
- 上游复用：见 §2.1；`docs/REUSE.md` 维护文件级来源
- 运行时：Node 需支持 `node:sqlite`（否则 `secret-scan` 退化）
- 依赖的 Host 服务：`tools`、`systemPrompt`、`sessionProjections`、`sessionQuery`、`tokenMeter`、`storageDomain`（可选 `goals`）
- 依赖的 Client 槽位：`sidebar.panellist`、`main`、`sidebar.right.pane.tab`、`settings.section`、`conversation.chat.turnTail`
- DSH 升版后按 `dsh-upgrade-plugin` 回归；Slot 与 Service 契约以升级后 `cordis_inspect` 为准
