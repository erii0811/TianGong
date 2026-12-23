# 天工 DSH M5 实施计划：通用 Agent 守卫增强与轻量协议注入

- **计划版本**：v1.0（2026-12-17）
- **所属分支**：`erii0811/TianGong#dsh`（包名 `@erii0811/tiangong-dsh`）
- **上游参考**：`jlxzl/TianGong` `v0.29.0`（`upstream/main@a0df6c9`）
- **目标宿主**：DeepSeek Harness `>=0.3.0-rc.1 <0.4.0`（profile `desktop` / `web`）
- **状态**：📋 已对齐需求与设计边界，待按波次实施（前置 M0–M4 已全部落地）
- **关联总纲**：[docs/PLAN-dsh.md](PLAN-dsh.md)、[docs/REUSE.md](REUSE.md)、[docs/review-checklist.md](review-checklist.md)

---

## 1. 背景与范围边界

截至 `0.2.0-alpha.0`（M0–M4），天工 DSH 已具备基础事中安全围栏（4 类危险操作统一 `ask`）、极简 `git commit` 确认（无条件 `ask`）与非阻断命令纠偏；但与上游 `v0.29.0` 相比，在**通用 Agent 质量守卫、拦截可观测性及轻量行为协议引导**上仍有明显缺口。

### 本阶段纳入（In Scope）

1. **分级事中安全围栏升级**：沿用现有 4 类高危检测，将 FS 递归强删、明文读凭据、破坏性 SQL 升级为 `deny`（`#allow-danger` 单轮放行）；危险 Git 保持 `ask` 且新增同轮确认超限降级 `deny`（默认上限 1 次）。
2. **提交前仓库卫生与防泄露门禁（`repo-hygiene`）**：`git commit` 前对 staged/变更文件执行确定性静态扫描（凭据、Unicode Bidi 伪装、JSON BOM、本机个人绝对路径、规则文件体积超上限、可选项目自定义规则），`block` 级缺陷返回 `deny`（`#skip-hygiene` 单轮放行），`warn` 级线索并轨附带到审查提醒。
3. **智能日常代码审查门禁（升级 `commitReview`）**：追踪本轮实质业务源码改动（自动排除文档/图片/锁文件/纯测试小改），达阈值（默认 `>= 3` 文件或 `>= 60` 行，可配置）才触发；采用**双路径智能判定**（优先认最后写入后的审查类子代理调用；无子代理时在 `git commit` 弹 `ask` 并附带项目自检清单路径与仓库卫生 `warn` 摘要，按写入锚点去重防死循环，小改免打扰，支持 `#skip-review`）。
4. **实机流程验证兜底提醒（`live-verification`）**：追踪本轮实质源码写入后是否执行过真实入口实测（区分纯构建/单测、临时次级验证脚手架与真实入口验证），未见真实入口验证时提醒补跑或按 4 项模板披露降级风险（支持 `#skip-verify`）。
5. **守卫拦截审计日志 + 临时静默 1h**：全守卫结构化留痕（脱敏存储于独立 `storageDomain` 有界环形表，默认上限 200 条）；支持开启/解除「临时静默 1h」（仅跳过质量类门禁：日常审查、仓库卫生、实机验证，**绝不**跳过事中安全围栏，且静默期内照常记 `silent_skip` 审计日志）。
6. **轻量常驻协议注入（`tiangong:protocol`）**：新增独立 `systemPrompt.section`（约 350–500 token，单会话首轮冻结保 KV Cache），覆盖即时记忆协议、本地开发服务器协同、实机验证与降级 4 项风险披露、日常审查与反假完工红线，按已启用模块动态裁剪并支持设置页独立开关。
7. **主面板第 5 页签「守卫审计」与设置页扩展**：新增 `GuardAuditTab.js`（静默 1h 倒计时/开关、按规则与动作筛选审计流、刷新/清空）；在 `SettingsSection.js` 扩展守卫细项开关、审查阈值、危险 Git 上限、个人路径策略与协议注入开关。

### 明确排除（Out of Scope）

- 重型多代理编排体系：依赖驱动工程蓝图 v2、主规划零业务代码写锁、局部快照/下游失效、阶段自动接力（`relay`）与 `/pause` `/resume` `/handoff`
- Antigravity 专属机制：配额守卫、3P 模型池、冷启动熔断、多账号隔离、CDP/Sidecar、Google Flow 生图、Sculta 3D
- 延后评估项（本阶段不做）：前端静态质量审计（`ui-static-audit`）、T3 经验升格型命令守卫（`command-guard` / `#allow-guard-*`）

---

## 2. 已确认的核心架构决策

| 编号 | 决策主题 | 确认方案 |
|---|---|---|
| **M5-D1** | `tools/pre-execute` 拦截力度 | **分级策略**：FS 强删 / 明文读凭据 / 破坏性 SQL 及仓库卫生 `block` 项返回 `deny`；危险 Git 与智能提交审查返回 `ask`（危险 Git 同轮超过上限默认 1 次后降级 `deny`）；严格保持 `cancel / deny > ask > allow` 单调收紧 |
| **M5-D2** | 「改完不 commit 直接收尾」兜底机制 | **探针优先 + 确定性降级**：Wave 0 实机探查 DSH `0.3.0-rc.1` 是否提供可续跑的回合结束钩子（如 `agent/post-step` / `agent/turn-end`）；若原生支持则按写入锚点去重兜底 1 次（带三重防死循环保护），若不支持则自动降级为 `tools/post-execute` 一次性过程提醒 + `git commit` 门禁 + `tiangong:protocol` 软约束（绝不伪造用户消息强推回合） |
| **M5-D3** | 日常代码审查放行口径 | **双路径智能判定**：优先认最后一次实质写入后的审查类子代理调用；无子代理场景在 `git commit` 弹 `ask` 附自检清单与卫生 `warn` 摘要，同一写入锚点达确认/拦截上限后自动放行；小改（`< 3` 文件且 `< 60` 行）免打扰 |
| **M5-D4** | 轻量协议注入与 KV Cache | 独立 `systemPrompt.section`：`tiangong:protocol`（order `1150`，位于 `tiangong:memory-index` 之前，`interpolate: false`），单会话首轮冻结防破前缀缓存，支持按开关动态裁剪与独立关闭 |
| **M5-D5** | 上游代码复用与写隔离边界 | 不直接引入上游 `src/core/repo-hygiene-audit.mjs`（含 `.tiangong/` 自动迁移逻辑），改为在 `src/dsh/guards/` 原生实现，仅复用现有 `src/upstream/` 白名单（14 模块不变）的 `privacy-redact.mjs` 与 `path-glob.mjs`；项目规则与自检清单读取按 `.tiangong-dsh/`（或 `docs/review-checklist.md`）→ 只读回退 `.tiangong/`，**严禁**向 `.tiangong/` 或 `~/.tiangong` 执行任何写入、建锁或迁移 |
| **M5-D6** | 审计与静默持久化隔离 | 审计日志与静默状态独立挂载于专用 `storageDomain`（`tiangong_dsh_guards`，version 1，layout `single`），不升级现有 `tiangong_dsh` 存储域版本号，确保既有 `memoryMeta` / `usageSummary` / `settings` 零迁移风险 |

---

## 3. 前置探针：M5-P0 宿主钩子能力钉死

在编写「不 commit 直接收尾」兜底模块前，先在隔离 DSH profile（`tiangong-dev`）通过只读探针 / `cordis_inspect` 验证以下 3 个宿主事实（结果记录至 [docs/p0-findings.md](p0-findings.md) 增补小节）：

1. **回合结束续跑能力**：检查 DSH `0.3.0-rc.1` 是否暴露 `agent/post-step`、`agent/turn-end` 或 `agent/stop` 拦截事件，以及返回值是否支持触发额外一轮（`continue` / `additionalContexts`）。
   - **支持** → `live-verification` 与 `daily-review` 启用「双出口（`git commit` + 回合结束兜底 1 次）」。
   - **不支持** → 确定性走降级路径：在 `tools/post-execute`（写入达阈值或构建/单测完成节点）注入每写入锚点最多 1 次的非阻断 `additionalContexts` 提醒 + `git commit` 门禁 + `tiangong:protocol` 约束。
2. **工具事件载荷字段**：核实 `tools/pre-execute`、`tools/post-execute` 与 `session/event` 中工具名称、参数（文件路径、diff 行数估算字段、子代理调用名称如 `task`/`subagent`）及 `deny` 决策对象结构（`{ kind: 'deny', reason }`）。
3. **工作区与会话 ID 解析**：确认 `git commit` 场景下 `workingDirectory.get(session)` 与命令内 `git -C <dir>` 的优先级与真实路径返回形态。

---

## 4. Wave 0 冻结契约设计

### 4.1 共享常量与配置 Schema（`src/dsh/shared/constants.mjs` & `src/dsh/config/store.mjs`）

- **新增 RPC 通道与方法**：
  - `RPC_CHANNELS.guards = '/guards'`（挂载路径 `/api/tiangong-dsh/guards`，经 `src/dsh/rpc/carrier.mjs` 强制 loopback 校验）
  - `GUARD_RPC_METHODS`:
    - `guards.auditList`（参数：`{ limit?, rule?, action?, hook?, query? }`）
    - `guards.auditClear`（清空全部审计记录）
    - `guards.silenceStatus`（返回 `{ active, untilMs, remainingMs }`）
    - `guards.silenceSet`（参数：`{ durationMs }`，默认 `3600_000` 即 1h，上限 `86_400_000`，传 `0` 或 `clear: true` 立即解除）
- **新增 Prompt 段落与独立存储域常量**：
  - `PROTOCOL_PROMPT_SECTION_NAME = 'tiangong:protocol'`，`PROTOCOL_PROMPT_SECTION_ORDER = 1150`
  - `GUARD_STORAGE_DOMAIN_NAME = 'tiangong_dsh_guards'`，`GUARD_STORAGE_DOMAIN_VERSION = 1`
  - `GUARD_LIMITS = { maxAuditEntries: 200, defaultSilenceMs: 3600_000, maxSilenceMs: 86_400_000, maxTargetChars: 160, maxReasonChars: 400, defaultMaxGitAskPerTurn: 1, defaultMinReviewFiles: 3, defaultMinReviewLines: 60 }`
- **扩展 `settings.guards`（向后兼容旧配置自动补默认值）**：

```js
guards: {
  // 既有字段（保持兼容）
  commandRetryEnabled: true,
  dangerousCommandEnabled: true,
  commitReviewEnabled: true,
  // M5 新增字段
  dangerousGitMaxAskPerTurn: 1,          // 0..3，同轮危险 Git ask 达上限后降级 deny
  repoHygieneEnabled: true,              // 提交前仓库卫生与防泄露门禁
  repoHygienePersonalPaths: 'remote_only', // 'remote_only' | 'always' | 'warn_only'
  commitReviewMinFiles: 3,               // 1..20，触发智能审查的最少实质源码文件数
  commitReviewMinLines: 60,              // 10..2000，触发智能审查的最少估算变动行数
  liveVerificationEnabled: true,         // 实机流程验证兜底提醒
  protocolInjectEnabled: true,           // 独立 systemPrompt 段 tiangong:protocol 开关
}
```

### 4.2 审计记录与临时静默模型（`src/dsh/guards/audit-store.mjs`）

- 独立封装 `createGuardAuditStore(ctx, { dshHome, fallbackFilePath, memoryOnly, logger })`，优先打开 `ctx.storageDomain.open(GUARD_STORAGE_SPEC)`，无宿主时回退原子 JSON（`~/.dsh/tiangong/guards-audit.json`）或纯内存模式。
- **审计条目结构**（写入前全部字段经 `redactTextForOutput` 脱敏，保留 Bidi 切点感知）：
  ```js
  {
    id: string,          // uuid
    ts: number,          // epoch ms
    hook: 'pre-execute' | 'post-execute' | 'pre-step' | 'turn-end',
    rule: string,        // 如 safety_fence_fs / safety_fence_secret / safety_fence_sql / safety_fence_git / repo_hygiene_commit / daily_review_commit / daily_review_stop / live_verification / command_retry
    action: 'deny' | 'ask' | 'allow' | 'remind' | 'silent_skip',
    sessionId: string,   // 可选短会话标识（不含路径/凭据）
    target: string,      // 脱敏截断目标/命令摘要（<= 160 字）
    reason: string,      // 脱敏截断原因说明（<= 400 字）
  }
  ```
- **环形上限与性能**：单表保留最近 `200` 条（按时间倒序展示，超出裁剪最旧记录），写失败全链路 Fail-Open 不阻断主流程。
- **临时静默 1h 语义**：
  - 持久化 `silentUntilMs`（重启 DSH 仍准确遵守剩余时间，过期自动失效）。
  - **不可静默红线**：`safety_fence_fs`、`safety_fence_secret`、`safety_fence_sql`、`safety_fence_git` 四类安全围栏永远不受静默影响。
  - **可静默质量门禁**：`repo_hygiene_commit`、`daily_review_*`、`live_verification`；静默期间执行轻量探测，若原本会拦截/提醒则写入 1 条 `action: 'silent_skip'` 审计记录并直接放行。

---

## 5. 核心模块详细设计

### 5.1 逃生口与轮次轨迹增强（`src/dsh/guards/escape-hatch.mjs` & `session-input.mjs`）

- `escape-hatch.mjs`：保持 O(N) 代码块/行内代码/引用/引号剥离，统一支持 4 个放行标记：`#allow-danger`、`#skip-review`、`#skip-hygiene`、`#skip-verify`。
- `session-input.mjs`（升级为本轮行动轨迹追踪器，有界 LRU 上限 500 会话）：
  - 在 `turn/start` 或新用户消息到来时自动重置本轮轨迹；
  - 追踪 `substantiveWrites`（按归一化相对路径去重，记录 `fileSet`、估算 `changedLines`、单调递增 `writeSeq` 及最后写入锚点 `writeAnchor`）；自动过滤文档（`.md`/`.txt`/`.svg`/图片）、锁文件（`package-lock.json` 等）、纯测试文件（可配置是否计入审查，默认按上游规则过滤纯测试文件于实机验证之外，审查门禁仅统计实质业务源码）；
  - 追踪 `lastReviewSubagentSeq`（识别审查类子代理调用，排除普通只读探索与浏览器/生图工具）；
  - 追踪 `verificationState`（在 `writeSeq` 之后观测到的命令验证级别：`none` / `build_or_unit` / `secondary` / `live` 及样本摘要）；
  - 追踪本轮 `gitAskCount`（用于危险 Git 同轮 `ask` 超限降级 `deny`）以及各质量门禁按 `writeAnchor` 的已提醒集合（防死循环）。

### 5.2 分级事中安全围栏升级（`src/dsh/guards/safety-guard.mjs`）

- **4 类检测保持并加固**：
  - `recursive_delete`（FS 强删）、`secret_read`（明文读凭据/私钥）、`destructive_sql`（破坏性 SQL）→ 默认返回 `{ kind: 'deny', reason }`（附 `#allow-danger` 单轮放行说明）。
  - `dangerous_git`（危险 Git 历史改写）→ 检查本轮 `gitAskCount` 与 `guards.dangerousGitMaxAskPerTurn`（默认 `1`）：未超限时计数 `+1` 返回 `{ kind: 'ask', reason }`；达到或超过上限时降级返回 `{ kind: 'deny', reason }`（附 `#allow-danger` 放行说明）。
  - 命中 `#allow-danger` 时记录 `action: 'allow'` 审计日志并放行。
- **钩子编排顺序（`tools/pre-execute` 单调收紧 `cancel / deny > ask > allow`）**：
  1. 若下游已返回 `cancel` 或 `deny`，直接透传不放宽；
  2. 执行事中安全围栏（不受临时静默影响）→ 命中 `deny` 立即记审计并返回；命中 `ask` 保留待合并；
  3. 仅对真实 `git commit` 命令（<0.1ms 快速短路，排除 `--help`/`--dry-run` 等）：
     - 先跑**仓库卫生门禁**（静默期记 `silent_skip` 跳过；未静默且存在 `block` 级缺陷且无 `#skip-hygiene` → 记审计并返回 `deny`）；
     - 再跑**智能日常代码审查门禁**（静默期记 `silent_skip` 跳过；达阈值且无独立审查且无 `#skip-review` 且该 `writeAnchor` 未超确认上限 → 记审计并返回 `ask`，附自检清单路径与仓库卫生 `warn` 摘要）。

### 5.3 提交前仓库卫生与防泄露引擎（新增 `src/dsh/guards/repo-hygiene.mjs`）

- 严格遵守 DSH 写隔离边界（绝不迁移或写入 `.tiangong/`），复用 `src/upstream/privacy-redact.mjs`（`findCredentials`、`BIDI_CONTROL_RE`、`WIN_USER_PATH_RE`、`POSIX_USER_PATH_RE`、`SECRET_PLACEHOLDER_RE`）与 `src/upstream/path-glob.mjs`。
- **目标文件收集**：通过 `execFileSync('git', ...)`（5s 超时、`shell: false`、兼容 `git -C <dir>`）优先读取 staged 变更列表；无 staged 时回退 `git diff` + untracked，排除 `.git`/`node_modules`/`dist`/二进制文件及 >1MB 文件。
- **确定性扫描规则**：
  - `block` 级（阻断提交）：明文凭据（排除占位符）、Unicode Bidi 隐蔽控制字符、JSON UTF-8 BOM、规则文件（`AGENTS.md`/`CLAUDE.md`/`GEMINI.md`/`rules/*.md`）体积超硬上限（默认 24 KB）、本机个人绝对路径（按 `repoHygienePersonalPaths` 策略：`remote_only` 时有 git remote 为 `block`，`always` 恒为 `block`，`warn_only` 降为 `warn`；自动豁免测试夹具）。
  - `warn` 级（并轨附带至审查提醒，不单独阻断）：规则文件超预警阈值（16 KB）、规则/文档断链、项目自定义 `warn` 规则。
- **项目级定制规则只读加载**：优先读 `<workspace>/.tiangong-dsh/hygiene.json`，不存在时只读回退 `<workspace>/.tiangong/hygiene.json`（支持 `ignore`、`noEmoji`、`personalPaths`、`customRules` 安全校验，全程 Fail-Open）。
- **防死锁**：同一 `session + workspace + blockFindingsHash` 在被拦截 1 次后记录审计，修复重暂存即刷新指纹，支持 `#skip-hygiene` 单轮放行。

### 5.4 智能日常代码审查与实机流程验证（新增 `src/dsh/guards/daily-review.mjs` & `src/dsh/guards/live-verification.mjs`）

- **`daily-review.mjs`**：
  - 汇总 `sessionInputTracker` 的本轮实质源码写入（文件数、估算变动行数、`writeAnchor`）与最近审查子代理调用；
  - 低于阈值（默认 `< 3` 文件且 `< 60` 行）直接静默放行；
  - 达阈值且最后写入后已有审查类子代理调用 → 放行；
  - 否则在 `git commit` 出口返回 `ask`（同一 `writeAnchor` 最多提醒 2 次防卡死），文案包含：① 改动规模摘要；② 项目自检清单路径（依次探测 `docs/review-checklist.md` → `.tiangong-dsh/review-checklist.md` → 只读 `.tiangong/review-checklist.md`）；③ 仓库卫生 `warn` 摘要（如有）；④ `#skip-review` 逃生口提示。
  - 若 M5-P0 探针确认 DSH 支持回合结束续跑钩子，复用同一分析器在「改完不 commit 直接收尾」时兜底提醒 1 次；否则在 `tools/post-execute` 写入首次跨过阈值时注入 1 条一次性非阻断提醒。
- **`live-verification.mjs`**：
  - 在 `tools/post-execute` 对命令工具终态成功输出做四档轻量分类（复用 `command-retry.mjs` 的终态/非终态分类，杜绝后台启动/取消/定时唤醒误判通过）：
    - `ignore`（只读查询、`git status`/`diff` 等）
    - `build_or_unit`（`npm test`、`npm run build`、`tsc`、`vitest`、`pytest`、`cargo test` 等）
    - `secondary`（临时/scratch 目录脚手架脚本）
    - `live`（真实服务/接口/CLI/E2E、`dev_server_start`+健康探针、浏览器实机验证等）
  - 触发时机：
    - 若 DSH 支持回合结束续跑：修改实质源码且最后写入后未见 `live` 时兜底 1 次（按 `writeAnchor` 去重），未跑任何验证 / 仅跑构建单测 / 仅跑次级替身分别给出精准提示，并附「降级验证与 4 项高危风险披露」模板（① 实际验证层级与替身范围；② 未执行路径清单；③ 最可能编译通过但真跑报错点；④ 解锁真机实测前置条件）。
    - 若 DSH 不支持续跑：在 `tools/post-execute` 观测到源码写入后首次 `build_or_unit` 或 `secondary` 通过时注入 1 条一次性非阻断提醒（按 `writeAnchor` 去重，静默期记 `silent_skip` 跳过，支持 `#skip-verify`），并在 `git commit` 审查摘要中附带「尚未见实机入口验证」线索。

### 5.5 轻量常驻协议注入（新增 `src/dsh/guards/protocol-injection.mjs`）

- 向 `ctx.systemPrompt.section` 注册独立段落：
  - `name: 'tiangong:protocol'`，`order: 1150`，`interpolate: false`；
  - 采用与 [src/dsh/memory/injection.mjs](../src/dsh/memory/injection.mjs) 一致的 `WeakMap<session> + 有界 LRU Map<sessionId>` 单会话首轮冻结策略，零破坏前缀 KV Cache。
- **动态裁剪结构**（全部文本严格控制在 ~350–500 token 内，100% 面向 DSH 原生能力，绝不出现 Antigravity / Swarm / 3P / Flow / Sculta 字样）：
  1. **总纲与反假完工红线**（常驻）：遇缺环境、缺凭证或契约不明时禁止静默 Mock / 写死假数据 / 吞异常报完工，须如实回报缺口。
  2. **即时记忆协议**（`memory.enabled !== false` 时拼入）：优先经 `memory_*` 工具读写（先 `memory_search` 查重，写清 `why`/`howToApply`，不记凭据与单会话临时事）。
  3. **开发服务器协同**（常驻）：常规长期开发服务优先用 `dev_server_*` 托管，一次性隔离验收进程收尾必清理。
  4. **实机验证与降级披露**（`guards.liveVerificationEnabled !== false` 时拼入）：构建/单测通过 ≠ 真实流程生效；环境受限时必须单列「降级验证与高危风险说明」（4 项清单）；单次跳过 `#skip-verify`。
  5. **审查、卫生与围栏逃生口**（任一守卫开启时拼入）：大改动提交前核对 `git diff` 与自检清单；仅真实用户正文中的 `#allow-danger` / `#skip-review` / `#skip-hygiene` / `#skip-verify` 可单轮放行。
- 当 `guards.protocolInjectEnabled === false` 时返回空串 `''`。

### 5.6 Client UI、RPC 与双语字典

- **新增 RPC 模块**：`src/dsh/rpc/guards-rpc.mjs`，在 `src/dsh/host/index.mjs` 注册并纳入逆序 `dispose()` 清理链。
- **新增主面板第 5 页签**：`src/dsh/client/panels/GuardAuditTab.js`（接入 `src/dsh/client/index.js`，仅使用 React 7 原语与 `React.createElement`，样式全走 `--dsw-alias-*` 与 `.tg-dsh-` 前缀，数字采用 `tabular-nums`）：
  - 顶部状态栏：「临时静默 1h」切换按钮 + 倒计时徽章（静默中展示剩余分钟与「立即解除」按钮，并醒目标注「安全围栏始终生效」）；
  - 统计与筛选条：按动作（全部 / `deny` / `ask` / `allow` / `remind` / `silent_skip`）与规则分类筛选 + 关键词搜索 + 刷新 / 行内二次确认清空；
  - 审计事件流列表：时间、动作语义胶囊、规则名、脱敏目标摘要、展开查看完整原因。
- **设置页扩展（`src/dsh/client/panels/SettingsSection.js`）**：
  - 补全守卫区开关与参数：仓库卫生开关、个人路径策略下拉、智能审查文件数/行数阈值、危险 Git 同轮确认上限、实机流程验证开关、轻量协议注入开关，并增加「打开守卫审计」快捷跳转。
- **多语言同步**：同步补全 `locale/zh-CN.json`、`locale/en-US.json` 与 `src/dsh/client/i18n.js` 全部新增键，确保 `verify:package` 键集合 100% 严格对齐。

---

## 6. 分波次实施路线（文件所有权与依赖）

| 波次 | 目标 | 涉及文件 | 依赖与验证门禁 |
|---|---|---|---|
| **Wave 0** | P0 钩子探针验证 + 冻结契约底座 | `docs/p0-findings.md`、`src/dsh/shared/constants.mjs`、`src/dsh/config/store.mjs`、`src/dsh/guards/escape-hatch.mjs`、`src/dsh/guards/session-input.mjs`、`src/dsh/guards/audit-store.mjs` | 确认 DSH 续跑钩子有无；`constants`/`store`/`audit-store` 契约冻结，既有单测全绿 |
| **Wave 1** | 核心守卫引擎与协议注入（可按模块并行） | `src/dsh/guards/safety-guard.mjs`、`src/dsh/guards/repo-hygiene.mjs`、`src/dsh/guards/daily-review.mjs`、`src/dsh/guards/live-verification.mjs`、`src/dsh/guards/protocol-injection.mjs`、`src/dsh/guards/command-retry.mjs`（补审计回调） | 依赖 Wave 0；新增 `test/m5-repo-hygiene.test.mjs`、`test/m5-daily-review-verify.test.mjs`、`test/m5-protocol-audit.test.mjs` |
| **Wave 2** | Host 接线、`/guards` RPC 与 Client 5 页签/设置页 | `src/dsh/rpc/guards-rpc.mjs`、`src/dsh/host/index.mjs`、`src/dsh/client/panels/GuardAuditTab.js`、`src/dsh/client/panels/SettingsSection.js`、`src/dsh/client/index.js`、`src/dsh/client/styles.js`、`src/dsh/client/i18n.js`、`locale/zh-CN.json`、`locale/en-US.json` | 依赖 Wave 1；新增 `test/m5-guards-rpc.test.mjs`、`test/m5-client-guard-audit.test.mjs` |
| **Wave 3** | 全量验收、独立审查、实机联调与文档收口 | `README.md`、`docs/DETAIL.md`、`docs/PLAN-dsh.md`、`docs/review-checklist.md` | `npm run check` 全绿 + 对抗盲审清零 + 隔离 `dsh` profile（`tiangong-dev`）全链路实机验证 |

---

## 7. 安全、隐私与生命周期红线

1. **严格写隔离**：任何新模块禁止向 `~/.tiangong` 或 `<workspace>/.tiangong/` 写入、创建目录、建锁或删除文件（`.tiangong/hygiene.json` 与 `.tiangong/review-checklist.md` 仅允许只读回退）。
2. **脱敏顺序红线**：审计记录、拦截提示、`repo-hygiene` 片段、RPC 返回值全部直接将原始文本送入 `redactTextForOutput`（绝不先剥 Bidi/控制符再脱敏）。
3. **Hook Fail-Open 与单调收紧**：`tools/pre-execute` 严格保持 `cancel / deny > ask > allow`；任何异常外层 `try/catch` Fail-Open；`tools/post-execute` 与 `agent/pre-step` 先确保调用 `next()`。
4. **卸载零残留**：`auditStore.dispose()`、`protocolPrompt.dispose()`、`guardsRpc` 路由及所有新增事件监听全部纳入 `installDefaultMemoryRuntime` 逆序清理链，初始化失败回滚首行置 `disposed = true`。
5. **Client 纯净约束**：`lib/client.js` 顶层仍仅 `require('react')`，禁止 `innerHTML` 与硬编码 hex/rgb/hsl 色值。

---

## 8. 测试与实机验收清单

1. **自动化单测与包校验**：运行 `npm run check`（`build` + `node --test` + `verify:upstream` + `verify:package`），重点覆盖：
   - FS/SEC/SQL 返回 `deny`、`#allow-danger` 单轮放行与代码块假标记拒绝；
   - 危险 Git 首次 `ask`、同轮第 2 次降级 `deny`、切轮清零；
   - `repo-hygiene` 凭据/Bidi/JSON BOM/个人路径（`remote_only`/`always`/`warn_only`）/规则超长阻断与 `#skip-hygiene` 放行，且零修改 `.tiangong/`；
   - `daily-review` 阈值边界（2 文件/50 行放行 vs 3 文件或 60 行触发）、审查子代理放行、写入锚点防死循环、附自检清单与卫生 `warn` 摘要；
   - `live-verification` 四档命令分类、降级 4 项风险文案、静默期 `silent_skip` 与 `#skip-verify`；
   - 临时静默 1h 跳过质量门禁但**绝不跳过**4 类安全围栏，且审计日志完整记录；
   - `tiangong:protocol` token 预算（≤ 550 token）、按设置动态裁剪、单会话首轮冻结与开关关闭返回空串；
   - `GuardAuditTab` 筛选/静默倒计时/清空二次确认与 `SettingsSection` 新配置读写。
2. **隔离 DSH Profile 实机验收（`tiangong-dev`）**：
   - `dsh plugin --profile tiangong-dev add .` 零告警安装；
   - 在隔离 `dsh web` 验证主面板第 5 页签「守卫审计」与设置页新配置在浅/深色及中/英切换下无报错、无溢出；
   - 新开测试会话实测：① 注入 `tiangong:protocol`；② `rm -rf` 触发 `deny`、危险 `git reset --hard` 触发 `ask`→`deny`；③ 带模拟测试问题文件执行 `git commit` 触发卫生/审查门禁并在「守卫审计」页签实时可见；④ 开启「临时静默 1h」验证质量门禁记 `silent_skip` 放行而安全围栏仍硬拦；
   - 卸载后确认无残留路由、无悬空监听，且 `~/.tiangong` 与 `<workspace>/.tiangong/` 零改动。
