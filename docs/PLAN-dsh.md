# 天工（TianGong）→ DeepSeek Harness 原生重写计划

- 计划版本：v1.2（2026-12-17 新增 M5 通用 Agent 守卫增强与轻量协议注入规划）
- 目标宿主：DeepSeek Harness `>=0.3.0-rc.1 <0.4.0`（实测 `0.3.0-rc.1`），profile `desktop` / `web`
- 参考实现：<https://github.com/jlxzl/TianGong> `v0.29.0`（`upstream/main@a0df6c9`，Antigravity 2.0 插件，GPL-3.0）
- fork：`erii0811/TianGong`，分支 `dsh`（origin = fork，upstream = jlxzl/TianGong）
- 许可证：GPL-3.0-only（继承上游，已确认接受）
- 当前版本：`0.2.0-alpha.0`
- 状态：**M0 / M1 / M2 / M2.5 / M3 / M4 已全部落地；M5 详细实施计划已冻结（见 [docs/PLAN-m5.md](PLAN-m5.md)）**

## 0. 前提与边界

1. **是重写，不是移植。** 参考实现的代码与 Antigravity 宿主 API 深度绑定（`plugin.json` + `hooks.json` + Sidecar + CDP + `~/.gemini` 目录约定），在 DSH 里一行都跑不起来。本计划只借用它的产品设计意图，实现全部走 DSH 原生扩展点。
2. **接受 GPL-3.0，复用白名单模块。** 已确认整个 bundle 按 GPL-3.0 开源，因此可以直接复用上游与宿主无关的模块（见 §2.1），不必重写脱敏与密钥扫描。分发时必须附完整源码并保留版权与许可声明。
3. **不追求功能对等。** 天工原有 30+ 能力模块，其中 Antigravity 专属能力（配额守卫、3P 模型池、多账号隔离、CDP/Sidecar、Flow 生图、Swarm 编排等）不移植；DSH 分支聚焦高日常价值能力：**双根记忆（M1）、用量洞察与全文检索（M2/M3）、事中安全围栏与命令纠偏（M2.5/M3）、开发服务器管理（M4）**。
4. **一切以运行中的 DSH 为准。** 本计划引用的 Service / Slot / Tool 契约均来自 `cordis_inspect` 与 `docs/p0-findings.md` 实时验证；DSH 升级后需按 `dsh-upgrade-plugin` 流程回归。

## 1. 可移植性判定

| 天工模块 | 判定 | DSH 落点与状态 |
|---|---|---|
| 记忆 `memory_*` + 首轮注入 + 触发提醒 + 会话内速览 | ✅ 已落地（M1 / M2.5 / M3） | `ctx.tools.register`（5 工具）+ `ctx.systemPrompt.section()` + `agent/pre-step` + `tools/post-execute` + 双根 Markdown + 会话内速览浮层/分栏 |
| 用量洞察（token / 成本 / 热力图 / 跨会话检索 / 余额提醒） | ✅ 已落地（M2 / M3） | `sessionProjectionCache` + `tiangongUsage` 投影 + `sessionQuery` + `deepseekAccount` + 主面板/设置/角标 |
| 单会话上下文构成 / 轮次用量为体 | ✅ 已落地（M2） | 原生 `tokenUsage`/`contextPressure`/`contextBreakdown`/`sessionStats` + `sidebar.right.pane.tab` / `conversation.chat.turnTail` |
| 事中安全围栏（危险命令拦截）与命令纠偏 | ✅ 已落地（M2.5 / M3）→ 📋 M5 增强 | `tools/pre-execute`（M5 升级为 FS/凭据/SQL `deny`、危险 Git `ask` 同轮超限降 `deny`，`#allow-danger` 放行）+ `tools/post-execute` 非阻断纠偏 |
| 提交前审查门禁 | ✅ 基础版（M3）→ 📋 M5 升级 | M3 无条件 `git commit` `ask`；M5 升级为按阈值（≥3 实质文件或 ≥60 行）+ 双路径智能判定（优先审查子代理，附自检清单与卫生 `warn` 摘要，`#skip-review`） |
| 提交前仓库卫生与防泄露门禁 | 📋 规划中（M5） | `src/dsh/guards/repo-hygiene.mjs`（凭据/Bidi/JSON BOM/个人路径/规则体积，`block` 返回 `deny`，`#skip-hygiene`；仅只读回退 `.tiangong/hygiene.json`） |
| 实机流程验证兜底提醒 | 📋 规划中（M5） | `src/dsh/guards/live-verification.mjs`（先探查 DSH 续跑钩子，不支持则降级 `tools/post-execute` 一次性提醒 + 协议约束；要求降级披露 4 项高危风险，`#skip-verify`） |
| 守卫拦截审计日志与临时静默 1h | 📋 规划中（M5） | 独立存储域 `tiangong_dsh_guards` + `/api/tiangong-dsh/guards` + 主面板第 5 页签 `GuardAuditTab.js`（静默绝不跳过安全围栏） |
| 轻量常驻行为协议注入 | 📋 规划中（M5） | 独立 `systemPrompt.section`（`tiangong:protocol`，~350–500 token，单会话冻结保 KV Cache），覆盖记忆/开发服务/实机验证/审查与反假完工 |
| 开发服务器管理（写隔离 `launch.json` / 依赖编排 / 就绪探针 / 脱敏日志） | ✅ 已落地（M4） | `src/dsh/dev-servers/*` + 5 个 `dev_server_*` 工具 + `/api/tiangong-dsh/dev-servers` + 主面板第 4 页签 `DevServersTab.js` |
| 配额守卫 / 3P 池 / 冷启动熔断 / 账号隔离 | ❌ 明确不做 | 依赖 Antigravity LS 采样与模型池，DSH 仅提供「`deepseekAccount` 余额卡 + 低水位提醒」轻量能力 |
| 会话三 Tab 胶囊、CDP 面板、Sidecar、Flow 生图、Swarm 蓝图 / 写锁 / relay / pause-resume | ❌ 明确不做 | 属于宿主 UI 改造或 Antigravity 专属重型多代理编排 |

## 2. 总体架构

一个 bundle，Host 半负责计算与持久化，Client 半只负责渲染。

```text
tiangong-dsh/
  package.json          # private/engines.dsh/dsh.client/exports（. / ./client / ./locale/*.json）
  cordis.patch.yml      # 1 个 Host row + 1 个 Client row
  src/upstream/         # 14 个零修改上游核心模块（v0.29.0 @ a0df6c9）
  src/dsh/host/         # Host: 工具(10) / prompt section / guards / dev-servers / storage / RPC(5)
  src/dsh/client/       # Client: 主面板 4 页签 + 右侧上下文 + 输入/会话记忆 + 轮次条 + 设置页
  locale/               # zh-CN.json / en-US.json / zh.json / en.json
  docs/DETAIL.md        # 插件详情页
  docs/preview.svg
  icon.svg
```

数据流（严格遵守 DSH 的「会话日志是唯一真相」原则）：

```text
session events → 自建 tiangongUsage 投影（增量折叠）→ wire.view → Client slot 渲染
                                                       ↘ session_projcache（冷启动不解压 .jsonl.zstd）
```

- Client 不 fold 会话事件、不读 DOM、不 import 任何 DSH Client 包、仅用 React 7 原语与 `React.createElement`；样式 100% 绑定 `--dsw-alias-*` token。
- 记忆独立存放在 `<workspace>/.tiangong-dsh/memory/` 与 `~/.dsh/tiangong/memory/`；开发服务器配置写入独立存放在 `<workspace>/.tiangong-dsh/launch.json`。
- 不向 session 追加自定义 `type` 事件，不写入 `~/.tiangong` 或 `<workspace>/.tiangong/`。

### 2.1 复用白名单（同步至 `upstream/main@a0df6c9` v0.29.0）

上游核心模块零第三方依赖（仅用 `node:` 内置模块）。经 `scripts/sync-upstream.mjs` 实测依赖闭包并同步至上游 `v0.29.0`（commit `a0df6c9e2f495963f27ad99bb4b8b9146ef930fb`），固定为 **14 个零修改模块**（完整 SHA-256 账本见 [docs/REUSE.md](REUSE.md)，可通过 `npm run verify:upstream` 校验）：

| 上游入口 / 传递依赖 | 数量 | 用途 | 状态 |
|---|---|---|---|
| `privacy-redact.mjs` | 1 | 凭据识别（`findCredentials`）与多级脱敏（含 Bidi 切点感知） | ✅ 已同步复用 |
| `memory-files.mjs` + `memory-file-guard.mjs` + `text-file-encoding.mjs` | 3 | Markdown 记忆读写、人工编辑守卫与严格 UTF-8 解码 | ✅ 已同步复用 |
| `atomic-fs.mjs` + `managed-temp.mjs`（v0.28.0 新增） | 2 | 原子写盘（`atomicWriteFileSync`）、文件锁与受管临时文件校验 | ✅ 已同步复用 |
| `tiangong-home.mjs` + `checked-json.mjs` | 2 | `~/.tiangong` 只读路径安全判定与严格 JSON 解析 | ✅ 已同步复用 |
| `workspace-key.mjs` + `repo-memory-key.mjs` + `error-fingerprint.mjs` + `path-glob.mjs` + `evolution-contract.mjs` + `memory-delivery-format.mjs` | 6 | 工作区归一化、错误指纹、glob 匹配、记忆优先级与任务相关度送达格式 | ✅ 已同步复用 |

复用纪律：
1. 每个取用文件头部保留 GPL-3.0 声明，`docs/REUSE.md` 维护精确 SHA-256 账本。
2. 严禁手工修改 `src/upstream/` 文件；所有行为适配在 `src/dsh/` 外包实现。

## 3. 阶段计划与实施状态

### P0 可行性钉死（M0 · ✅ 已落地）

1. **侧栏入口是否开放**：✅ 已确认开放（`sidebar.panellist` + `main` open `keyDomain` + `plugins.detail.actions`），见 `docs/p0-findings.md` F1。
2. **token / 成本数据源**：✅ 实证复用内置 `tokenUsage` / `contextPressure` / `contextBreakdown` / `sessionStats` 投影 + `tiangongUsage` 自定义投影与 `session_projcache`（F3）。
3. **持久化形态**：✅ 确认 `storageDomain.open`（鸭子类型 schema）+ 双根目录 Markdown（F4）。
4. **运行时兼容**：✅ 确认 DSH 自带 Node `24.22.3`，支持 `node:sqlite` 与 React 18/19 兼容渲染（F2）。
5. **M0 底座产物**：Loopback 安全 RPC 载体（`src/dsh/rpc/carrier.mjs`）、`/probe` 通道、构建与包校验脚本均已就位。

### P1 记忆（M1 + M2.5 · ✅ 已落地）

- **工具与存储**：5 个 `memory_*` 工具（`memory_save` / `memory_update` / `memory_forget` / `memory_get` / `memory_search`）；项目级 `<workspace>/.tiangong-dsh/memory/*.md` + 全局级 `~/.dsh/tiangong/memory/*.md`（含 `MEMORY.md`）；`~/.tiangong/memory` 仅可选只读挂载，绝不双写。
- **注入与提醒**：首轮 `ctx.systemPrompt.section()`（`tiangong:memory-index`，≤ 2000 token）按 `taskText` 相关度与优先级排序并单会话冻结保护 KV Cache；无项目索引且询问项目约定时输出冷索引查找边界提示；3 类触发提醒（报错类别、路径 glob、关键词）支持版本指纹去重、同轮 `memory_get` 全文抑重与只读路径过滤；`command-retry.mjs` 在 `tools/post-execute` 提供非阻断语法与重复失败纠偏。
- **管理界面**：主面板「记忆管理」页签（`MemoryTab.js`）、侧栏行尾角标（`SidebarTrailing.js`）与设置页（`SettingsSection.js`）。

### P2 用量与上下文洞察（M2 · ✅ 已落地）

- **单会话**：`sidebar.right.pane.tab`（「上下文」页签 `RightContextTab.js`）订阅原生投影（含 `modelSelection`）与 `tiangongUsage`（v2）展示占用条、分类构成、当前/待切换模型与推理档位（`reasoningEffort`）、推理 Token（`reasoningTokens`）、缓存命中与估算成本。
- **跨会话**：主面板「用量洞察」页签（`UsageTab.js`）与增量聚合引擎（`aggregator.mjs`，不解压 `.jsonl.zstd`），支持 `1d / 7d / 30d / all`、90 天 SVG 热力图、按模型与推理档位分布联动筛选及会话排行。
- **行内**：`conversation.chat.turnTail`（`TurnTailBar.js`）展示每轮 Token、推理档位/思考 Token、缓存与耗时。

### P3 守护与 M3 会话增强（M3 · ✅ 已落地）

- **危险操作围栏与提交审查门禁**：`src/dsh/guards/safety-guard.mjs` 挂载 `tools/pre-execute`，严格单调合并（`cancel / deny > ask > allow`），拦截递归强删、明文读凭据、破坏性 SQL、危险 Git 改写及 `git commit` 审查并返回 `ask`；`src/dsh/guards/escape-hatch.mjs` O(N) 剥离代码块/行内代码/引用后校验 `#allow-danger` / `#skip-review`。
- **跨会话全文检索**：`src/dsh/usage/search.mjs` 接入 `sessionQuery` 并扩展 `/api/tiangong-dsh/usage`（`usage.search`），主面板新增「会话检索」页签（`SearchTab.js`）。
- **余额服务与预算提醒**：`src/dsh/usage/balance.mjs` 接入 `deepseekAccount`（60s TTL 缓存，不可知绝不按 0 计），在「用量洞察」顶部展示余额卡并在 `agent/pre-step` 按「每会话每币种 1 次」注入低余额提醒。
- **会话内记忆交互**：`ComposerMemoryButton.js`（`conversation.input.right` 非阻塞速览浮层）与 `SessionMemorySection.js`（`conversation.session.panel.section`）。

### P4 开发服务器（M4 · ✅ 已落地）

- **配置写隔离修订（关键决策）**：原早期草案曾考虑兼容写入 `.tiangong/launch.json`，现已修订并实施为**严格写隔离**：
  - 写入操作（新增、编辑、采纳、删除）**仅写入** `<workspace>/.tiangong-dsh/launch.json`（`withFileLockSync` + `atomicWriteFileSync`）。
  - 读取时只读合并 `<workspace>/.tiangong/launch.json`（只读继承，标明 `source: 'legacy-tiangong', readOnlySource: true`，拒绝直接删除 `.tiangong/launch.json`，编辑保存时覆写至 `.tiangong-dsh/launch.json`）。
  - 绝不对 `<workspace>/.tiangong/` 或 `~/.tiangong` 执行任何写入、删除或建锁操作。
- **核心引擎与工具**：`src/dsh/dev-servers/`（`config.mjs` / `detector.mjs` / `log-buffer.mjs` / `ports.mjs` / `supervisor.mjs`），注册 5 个工具：`dev_server_list`、`dev_server_configure`、`dev_server_start`、`dev_server_stop`、`dev_server_logs`。
- **RPC 与界面**：`/api/tiangong-dsh/dev-servers` Loopback RPC 与主面板第 4 页签「开发服务」（`DevServersTab.js`），覆盖启停、行内脱敏日志抽屉、新增/编辑、只读来源徽章、行内二次确认删除与只读项目探测一键采纳；Windows `taskkill /T /F` 与 POSIX 进程组清理确保 `dispose()` 零残留。

### P5 通用 Agent 守卫增强与轻量协议注入（M5 · 📋 规划中）

详细契约、波次分工与验收清单见 [docs/PLAN-m5.md](PLAN-m5.md)，核心目标：

- **分级安全围栏与仓库卫生门禁**：FS/凭据/SQL 与提交前仓库卫生 `block` 项（凭据、Bidi、JSON BOM、本机个人路径、规则体积）返回 `deny`；危险 Git 返回 `ask`（同轮超限默认 1 次后降级 `deny`）；项目定制规则仅只读回退 `.tiangong/hygiene.json`，绝不迁移或写 `.tiangong/`。
- **智能日常审查与实机流程验证兜底**：升级 `commitReview` 按阈值（≥3 实质文件或 ≥60 行）与双路径判定触发（附自检清单与卫生 `warn` 摘要）；实机验证与收尾审查先探查 DSH 是否提供原生续跑钩子，不支持则确定性降级为 `tools/post-execute` 一次性提醒 + `git commit` 门禁 + 协议约束（要求降级时披露 4 项高危风险）。
- **轻量协议注入**：注册独立 `systemPrompt.section`（`tiangong:protocol`，约 350–500 token，单会话首轮冻结保 KV Cache），按开关动态裁剪并支持独立关闭。
- **守卫审计与临时静默 1h**：独立 `storageDomain`（`tiangong_dsh_guards`）留存脱敏审计流 + `/api/tiangong-dsh/guards` Loopback RPC + 主面板第 5 页签「守卫审计」（`GuardAuditTab.js`）与设置页细项开关；静默仅跳过质量门禁，**绝不**跳过安全围栏。

## 4. 验证清单（每阶段通用）

1. 执行 `npm run check`（依次完成 `build`、`node --test`、`verify:upstream`、`verify:package`）。
2. 在隔离 profile 下使用 `dsh plugin --profile tiangong-dev add .` 安装 bundle，读返回的 `application` / `warnings` 判断是否生效。
3. 新开一个会话验证工具（`5 memory_*` + `5 dev_server_*`）、首轮注入、围栏 `ask` 门禁与全部 Client 槽位。
4. 在隔离 `dsh web` 页面确认主面板 4 页签、主题（`--dsw-alias-*`）、中英文 locale、图标与详情图渲染。
5. 卸载/禁用后确认无残留注册、无后台子进程或未清理定时任务，且 `~/.tiangong` 与 `<workspace>/.tiangong/` 零改动。

## 5. 架构决策记录

| 编号 | 决策 | 选项 | 结论 |
|---|---|---|---|
| D1 | 记忆数据放哪 | A 只放 DSH 自有目录 / B 只读导入 `~/.tiangong` / C 与 Antigravity 双写共享 | ✅ 已定 **A + 可选 B**，绝不双写 |
| D2 | 主面板落点 | A 侧栏独立面板 / B 设置页 / C 右侧 pane tab | ✅ 已定 **A**（4 页签：用量洞察 / 记忆管理 / 会话检索 / 开发服务） |
| D3 | 版本范围 | A M1+M2 / B 仅记忆 / C 扩展至 P3 安全围栏 + P4 开发服务 | ✅ 已定 **C**（`0.2.0-alpha.0` M0–M4 全部落地） |
| D4 | 成本估算 | A 只展示 token / B token + 可配置价格表算成本 | ✅ 已定 **B**，价格表放设置域，默认关闭 |
| D5 | 代码来源 | A 全自写 / B fork + 白名单复用 | ✅ 已定 **B**（14 模块零修改，接受 GPL-3.0） |
| D6 | P4 `launch.json` 读写边界 | A 直接读写 `.tiangong/launch.json` / B 仅写 `.tiangong-dsh/launch.json` 并只读继承 `.tiangong/launch.json` | ✅ 已定 **B**，严格隔离，绝不改动 `.tiangong/` |
| D7 | M5 能力边界 | A 仅强固现有围栏 / B 通用守卫 + 轻量协议注入 / C 含重型多代理编排（蓝图/写锁/接力） | ✅ 已定 **B**（补齐仓库卫生、智能审查、实机验证、审计/静默 1h 与 `tiangong:protocol`，暂不做重型多代理编排） |
| D8 | M5 `tools/pre-execute` 拦截力度 | A 全 `ask` / B 分级拦截 / C 除危险 Git 首次外全 `deny` | ✅ 已定 **B**（FS/凭据/SQL/卫生 `block` 用 `deny`；危险 Git 与审查用 `ask`，危险 Git 同轮超限降 `deny`） |
| D9 | M5 回合收尾兜底方式 | A 强绑原生续跑钩子 / B 探针优先 + 确定性降级 / C 仅过程提醒 | ✅ 已定 **B**（先探查 DSH 原生续跑支持，不支持则降级为 `post-execute` 一次性提醒 + `git commit` 门禁 + 协议约束） |
| D10 | M5 审计与静默 UI 落点 | A 新增主面板第 5 页签「守卫审计」+ 设置页参数 / B 收口在设置页 / C 仅后端 RPC | ✅ 已定 **A**（独立存储域 `tiangong_dsh_guards` + `GuardAuditTab.js` + `SettingsSection.js` 细项扩展） |

## 6. 明确不做

- 配额守卫、3P 池封锁、冷启动熔断、多账号隔离
- 会话三 Tab 胶囊、CDP/Redux 面板、Sidecar、静默热更新
- Google Flow 生图、Sculta 3D、Swarm 蓝图 / relay / handoff 编排
- 任何形式的「在 DSH 里加载 Antigravity 插件」或向 `~/.tiangong` / `.tiangong/` 写入数据

## 7. 依赖与版本

- `engines.dsh`: `>=0.3.0-rc.1 <0.4.0`
- 上游复用：见 §2.1；`docs/REUSE.md` 维护 14 个模块的文件级来源与 SHA-256
- 运行时：Node `>=22.19`（推荐 24.x，支持 `node:sqlite`）
- 依赖的 Host 服务：`connection`、`tools`、`systemPrompt`、`sessionProjections`、`sessionProjectionCache`、`storageDomain`、`sessions`、`agents`、`sessionQuery`、`deepseekAccount`、`workingDirectory`
- 依赖的 Client 槽位：`sidebar.panellist`、`sidebar.panellist.trailing`、`main`、`plugins.detail.actions`、`settings.section`、`sidebar.right.pane.tab`、`sidebar.right.pane.tab.title`、`conversation.chat.turnTail`、`conversation.input.right`、`conversation.session.panel.section`
- DSH 升版后按 `dsh-upgrade-plugin` 回归；Slot 与 Service 契约以升级后 `cordis_inspect` 为准

## 8. 工程阶段二至四的实施记录

保留以上历史规划和原有 M5 设计。当前实现的阶段划分与原里程碑编号各自独立。用量投影已升至 v3，守卫按风险返回拒绝或确认，记忆评审与工程蓝图已接入。标准预设可完成真实 PowerShell 测试回执验收。具体差距、取舍与复现方法见[继承矩阵](INHERITANCE.md)和[阶段验收](PHASES-2-4.md)。自动编排、完整协作中心与外部扩展未启用。
