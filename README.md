# 天工 DSH（`@erii0811/tiangong-dsh`）

面向 **DeepSeek Harness (`>=0.3.0-rc.1 <0.4.0`)** 原生重写的天工插件包，提供双根目录 Markdown 记忆管理与按需召回、单会话/跨会话用量洞察与全文检索、账号余额与一次性预算提醒、事中安全围栏与非阻断命令纠偏，以及写隔离的工作区开发服务器管理能力。

- **稳定版** `0.3.0`，随包提供 12 项官方技能。[下载手动安装包与校验文件](https://github.com/erii0811/TianGong/releases/tag/dsh-v0.3.0)。
- **发布标准** [普通开源发行与企业受管部署](docs/autonomy/RELEASE.md)分开验收。普通发行保留构建复核、实机与升级回滚，最终由维护者授权。手动安装包不会自动获得更新信任。
- **自动更新** 在同一 DSH 配置中安装一次 [开源更新器 0.2.0](https://github.com/erii0811/TianGong/releases/tag/dsh-updates-v0.2.0)，即可自动检查 GitHub Release、校验附件、空闲切换主包并在失败时回退。默认稳定版，可选 RC。企业受管更新继续要求双签。[安装与恢复](docs/autonomy/UPDATE.md)
- **许可证**：`GPL-3.0-only`（完整文本见 [LICENSE](LICENSE)）
- **上游致谢**：本项目为 [jlxzl/TianGong](https://github.com/jlxzl/TianGong)（Antigravity 插件）面向 DeepSeek Harness 原生扩展点的独立重写分支（`erii0811/TianGong#dsh`），已同步至上游 **`v0.29.0`**（`upstream/main@a0df6c9`），仅零修改复用其与宿主无关的 **14 个**核心模块源码（见 [docs/REUSE.md](docs/REUSE.md)）。

## 里程碑与当前状态

当前工作树已对照 TianGong v2.1.2（`a55a86d`）扩展项目上下文和个人规则。打开「工程」可查看项目清单、审查依据和项目声明的实机入口。在普通消息中写入 `/plan` 可读取看板，`/verify` 可发现验证入口，`/review fast` 可请求快速复核。用量页可按会话起始目录筛选，并在热力图上切换 Token 与活跃会话数。详见[使用方法](docs/DETAIL.md)、[本轮修复与验收](docs/RESOLUTION.md)和[上轮对照](docs/EVOLUTION.md)。

日常工程不需要建立计划。保留原生门禁、工程验收、暂停与接力、记忆复核和项目技能库。跨主会话接力需逐次确认，每个工程限一次。未启用无人值守派工或自动发布。

高风险任务的实机证明绑定候选包和环境，缺少可信签发方时保持待验。真人批准一次低风险本地提交不改变工程验收和发布状态。详见仓库的[任务实机证明](docs/reliability/LIVE-PROOF.md)和[企业受管部署签认](docs/reliability/RELEASE-SIGNING.md)。

此前功能及验证边界见[阶段二至四](docs/PHASES-2-4.md)、[阶段五至七](docs/PHASES-5-7.md)、[继承矩阵](docs/INHERITANCE.md)和[逐项验收依据](docs/ACCEPTANCE-106.md)。矩阵以 v1.10.1 为行为依据。

| 阶段 | 状态 | 内容摘要 |
| --- | --- | --- |
| **M0** | 已落地 | 纯净 DSH Bundle 结构、14 个上游白名单模块零修改复用、Loopback 安全 RPC 载体（`/api/tiangong-dsh/probe`）、Host/Client 探针与构建校验管线 |
| **M1** | 已落地 | 双根目录 Markdown 记忆（`<workspace>/.tiangong-dsh/memory` & `~/.dsh/tiangong/memory`）、5 个 `memory_*` 工具、首轮 `systemPrompt.section` 冻结索引、报错/路径/关键词触发提醒、可选只读挂载 `~/.tiangong/memory` 与「记忆管理」页签 |
| **M2** | 已落地 | 复用 DSH 原生 `tokenUsage` / `contextPressure` / `contextBreakdown` / `sessionStats` 与自建 `tiangongUsage` 增量投影，交付主面板「用量洞察」（`1d/7d/30d/all`、90 天 SVG 热力图、模型分布、跨会话排行、可选本地价格表估算）、右侧「上下文」页签与对话轮次行内用量条 |
| **M2.5** | 已落地 | 对齐上游 v0.27–v0.29 语义：首轮 `taskText` 相关度排序（单会话冻结防破 KV Cache）、冷索引约定查找边界提示、按记忆版本去重与同轮 `memory_get` 全文抑重、只读路径过滤、Bidi 隐蔽字符切点凭据脱敏、O(N) 放行标记解析、非阻断命令语法与重复失败纠偏（含后台终态头剥离与定时唤醒非终态过滤），以及全链路 `modelSelection` / `reasoningEffort` / `reasoningTokens` 同步 |
| **M3** | 已落地 | P3 事中安全围栏与 `git commit` 审查门禁（`tools/pre-execute` 分级拒绝或请求确认，`#allow-danger` 和 `#skip-review` 均不授予权限）、接入 `sessionQuery` 的「会话检索」页签、接入 `deepseekAccount` 的「账户余额与预算」卡与一次性低余额提醒、输入框右侧记忆速览浮层及会话内记忆分栏 |
| **M4** | 已落地 | P4 开发服务器管理：5 个 `dev_server_*` 工具、`/api/tiangong-dsh/dev-servers` Loopback RPC、进程树生命周期管理、脱敏环形日志缓冲、Loopback 就绪探针、只读项目脚本探测、主面板第 4 页签「开发服务」，以及仅写 `.tiangong-dsh/launch.json` 的严格写入隔离 |
| **M5 扩展** | 已接入 | 工程约定、分级安全围栏、仓库卫生检查、按改动量触发的审查与验证提醒、审计筛选与静默 |
| **记忆评审与工作台** | 已接入 | 纠错与经验提案、审批与撤销、可选 Markdown 看板、测试回执、DSH 原生团队派单与交付验收 |
| **原生协作与资源** | 已接入 | 按需检查本地引用和宿主资源，支持暂停、恢复、接管及确认关闭。默认辅助模式，未证明的收益不触发自动选派 |

## 核心功能概览

### 1. 主面板 7 页签与原生界面槽位

「记忆管理」「开发服务」「记忆评审」「工作台」共用工作区选择器。可选范围来自 DSH 当前可见的工作区，包含没有活跃会话的项目。初次加载仅有一个项目时自动选中。多项目时请先核对项目名称与路径，缺少项目可在 DSH 侧栏「添加工作区」。

新建记忆可直接在「存储范围」选项目或全局。未选项目时，列表仅显示全局范围。切换列表不会改变已打开草稿的存储位置。项目移除或目录失效时请重新选择，已有记忆不能通过编辑迁移。会话速览和分栏跟随各自的会话工作区。Git 工作树继续使用原有的主仓记忆归属规则。

- **主面板 7 页签**（左侧栏「天工」入口，`main` 槽位 `tiangong`）：
  1. **用量洞察**：顶部集成「账户余额与预算」卡（接入 `deepseekAccount`，60 秒缓存，余额不可知绝不按 0 计或阻断对话），支持 `1d / 7d / 30d / all` 跨会话汇总、90 天活动热力图、按模型与推理档位（`reasoningEffort` / `reasoningTokens`）分布筛选及会话排行跳转。
  2. **记忆管理**：项目级与全局级 Markdown 记忆的检索、筛选、新建、编辑、置顶、启用/停用与行内二次确认删除；可选只读挂载 `~/.tiangong/memory`。
  3. **会话检索**：基于 DSH 原生 `sessionQuery` 对历史与活跃会话执行全文检索与不透明游标翻页，支持展开详情与一键打开会话。
  4. **开发服务**：管理当前工作区开发服务（启停、查看/刷新行内脱敏日志、新增/编辑、非只读条目行内二次确认删除）并展示只读自动探测候选（一键采纳写入 `.tiangong-dsh/launch.json`）。
  5. **记忆评审**可核对复发和采纳记录，提交经验或纠错建议，审批和撤销变更。项目技能库支持来源版本、三方合并、按主会话启用与回滚。
  6. **工作台**默认不建任务。按需编辑 `.tiangong-dsh/task-board.md`，或从旧任务预览选择要恢复的待办。勾选只更新进度。要核验交付，请暂存变更，展开「验收与取证」，核对测试命令并确认。Host 根据当前 Git 暂存区确定候选，面板不会自动执行命令。随后在同一工作区通过 DSH 运行声明的前台测试并刷新。详见 [P2 验证与恢复](docs/autonomy/P2.md)。
     - 在同一工作区的本地根会话中开启 DSH 团队，展开「原生协作」。先保存模式、并发和预算，再核对模型、角色与文件范围并确认派发。默认审查角色只读，实施角色可以编辑已分配的现有文件。
     - 任务交回后重新运行声明的前台测试，核对本地回执，再单独核对独立审查和交付证据。原生任务关闭不等于工程通过。暂停项可在原根重派。工程暂停并排空后，可确认交给受限新主会话。接管后旧根无法通过插件工具管线写入。重启时选择“核对并重连后继”，再继续派工。收工保留待验工作和未知终态。
  7. **守卫审计**可筛选最近 200 条决策，并将质量提醒静默一小时。静默保留安全拒绝、提交卫生检查和独立审查要求。
- **会话内记忆交互与上下文洞察槽位**：
  - `conversation.input.right`：输入框右侧「记忆」速览按钮与非阻塞浮层（Esc/外部点击关闭、焦点归还）。
  - `conversation.session.panel.section`：单会话面板「天工记忆」分栏（支持快速筛选与展开正文/触发器）。
  - `sidebar.right.pane.tab`：单会话右侧「上下文」实时占用、构成条、模型与推理档位（含待切换提示与推理 Token）、缓存命中与估算成本页签。
  - `conversation.chat.turnTail`：每轮回复末尾展示 Token、推理档位/思考 Token、缓存命中、耗时与可选估算成本微条。
  - `sidebar.panellist.trailing` / `plugins.detail.actions` / `settings.section`：侧栏行尾静默角标、插件详情页快捷打开按钮与完整配置页（含记忆、界面角标、事中安全围栏开关、余额低水位阈值与可编辑模型价格表）。

### 2. P3 事中安全围栏与命令纠偏
- **安全围栏**默认拒绝高危递归删除、明文凭据读取与破坏性 SQL。危险 Git 操作默认每轮询问一次，超过上限拒绝。提交前核对实际候选，范围不明或达到阈值且缺少有效独立审查时拒绝。低风险提交例外需在原根明确申请，并取得宿主针对本次工具调用的单次批准。例外不授予验收或发布权限。
- **非阻断命令纠偏（`tools/post-execute`）**：遇到已校准的引号/heredoc 等语法错误或连续两次同类诊断失败（`option` / `package` / `path`）时，追加脱敏建议消息，绝不拦截命令。

### 3. P4 开发服务器与严格写隔离边界
- **只读继承、隔离写入**：
  - 开发服务器配置写入（新增、编辑、采纳、删除）**仅允许**写入 `<workspace>/.tiangong-dsh/launch.json`，**只读继承** `<workspace>/.tiangong/launch.json`（只读来源条目显式标记继承徽章、隐藏删除按钮，编辑保存时覆写到 `.tiangong-dsh/launch.json`，绝不改动 `.tiangong/` 原文件）。
  - 外部记忆源 `~/.tiangong/memory` 即使开启挂载也仅限**只读**浏览与检索，**绝不**向 `~/.tiangong` 或 `<workspace>/.tiangong/` 写入、修改或删除任何文件。
- **安全与零残留**：配置与日志全量经过 `src/upstream/privacy-redact.mjs`（含 Bidi 隐蔽字符切点感知）检测拒止与脱敏；临时 `env` 仅在进程内存传递、绝不落盘；`readyUrl` 就绪探针仅限 loopback 地址；卸载或禁用插件时清理全部由天工启动的子进程树、路由、工具与状态缓存。

> **明确边界**：本仓库**不移植** Antigravity 专属能力（配额守卫、3P 模型池、多账号隔离、CDP/Sidecar、Swarm 编排/接力、Google Flow 生图等），也不向 `~/.tiangong` 或 `<workspace>/.tiangong/` 写入任何数据。

## 目录结构

```text
.
├── package.json              # DSH bundle 清单与导出声明（. / ./client / ./locale/*.json）
├── cordis.patch.yml          # Cordis bundle 激活补丁
├── icon.svg                  # 插件图标（基于 assets/logo.svg 延伸设计）
├── locale/
│   ├── zh-CN.json            # 简体中文词典（与 en-US 键集合严格对齐）
│   ├── en-US.json            # 英文词典
│   ├── zh.json               # DSH 插件市场中文元信息
│   └── en.json               # DSH 插件市场英文元信息
├── docs/
│   ├── DETAIL.md             # DSH 插件详情页中英说明
│   ├── preview.svg           # 适配浅/深色模式的预览矢量图
│   ├── REUSE.md              # 14 个上游白名单模块 SHA-256 复用登记表
│   ├── PLAN-dsh.md           # 原生重写整体架构与阶段规划
│   └── p0-findings.md        # DSH 0.3.0-rc.1 实时契约验证结论
├── scripts/
│   ├── build.mjs             # esbuild 构建 Host (lib/index.js) 与 Client (lib/client.js)
│   ├── verify-package.mjs    # 包清单、必需文件、Client 外壳、安全边界与字典对齐校验
│   └── sync-upstream.mjs     # 上游白名单模块同步与 SHA-256 校验（--check）
├── src/
│   ├── upstream/             # 14 个零修改上游核心模块（v0.29.0 @ a0df6c9，GPL-3.0-only）
│   └── dsh/
│       ├── shared/           # Host/Client 共享常量与轻量 Schema 工具
│       ├── config/           # storageDomain 配置与元数据持久化仓库（含原子 JSON 回退）
│       ├── memory/           # 双根 Markdown 记忆、5 工具、首轮冻结索引与情境提醒
│       ├── usage/            # tiangongUsage 投影、增量聚合、价格估算、sessionQuery 检索与余额提醒
│       ├── guards/           # 会话输入追踪、放行标记解析、命令纠偏与 P3 安全围栏
│       ├── dev-servers/      # P4 开发服务器配置隔离、项目探测、端口探针、脱敏日志与进程树监督
│       ├── rpc/              # Loopback 安全 RPC 载体与 5 通道处理器（probe/memory/settings/usage/dev-servers）
│       ├── host/             # DSH Host Cordis 插件入口
│       └── client/           # DSH Client 入口、i18n、样式（--dsw-alias-*）与面板/槽位组件
└── test/                     # Node 内置 node:test 自动化测试
```

## 构建、校验与测试

要求 Node.js `>=22.19`（推荐与 DSH 一致的 Node 24.x）。

```bash
# 1. 安装构建依赖（esbuild）
npm install

# 2. 构建 Host 与 Client 产物（输出到 lib/index.js 与 lib/client.js）
npm run build

# 3. 运行自动化单测
npm test

# 4. 校验 src/upstream/（14 模块）与 docs/REUSE.md SHA-256 一致性
npm run verify:upstream

# 5. 校验包结构、Client 加载器外壳、无 innerHTML/明文凭据与多语言字典对齐
npm run verify:package

# 或一步执行全套检查
npm run check
```

## 在隔离 DSH 环境中试装验证

建议始终使用独立的 `dsh` profile 进行本地验证，避免污染日常 `desktop` profile：

```bash
dsh plugin --profile tiangong-dev add .
```

启动隔离 `dsh web` 后，可在左侧栏「天工」图标进入主面板查看用量洞察（含余额卡）、记忆管理、会话检索、开发服务、记忆评审、工作台、守卫审计及 Host 探针自检状态。

## 版权与致谢

- Copyright (C) `jlxzl/TianGong` contributors & `erii0811`
- 本项目遵循 **GNU General Public License v3.0 only (`GPL-3.0-only`)** 开源分发。完整源码（含 `src/upstream/` 白名单模块）与许可文本均随包附带；基于本代码库修改或再分发时须继续遵循 GPL-3.0 条款并保留上游版权与出处声明。
