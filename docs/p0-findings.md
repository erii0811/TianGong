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

## M5-P0 宿主钩子与载荷能力实证（2026-12-17）

- **目标宿主**：DeepSeek Harness `0.3.0-rc.1`（CLI 入口 `<DSH_INSTALL_DIR>/resources/runtime/cli/bin/dsh.cmd`，Node `24.22.3`）
- **实证来源**：以 `$env:ELECTRON_RUN_AS_NODE='1'` 只读检查 `<DSH_INSTALL_DIR>/resources/app.asar/dsh/node_modules/@deepseek-ai/*` 源码与预设配置（`dsh-agent`、`dsh-agent-loop`、`dsh-tools`、`dsh-session`、`dsh-session-projection`、`dsh-llm`、`dsh-working-directory`、`dsh-working-directory-context`、`dsh-user-approval`、`dsh-experimental-auto-review`、`dsh-workspace-changes`、`dsh-tool-fs`、`dsh-tool-str-replace-editor`、`dsh-tool-bash`、`dsh-tool-pwsh`、`dsh-tool-bash-persistent`、`dsh-tool-pwsh-persistent`、`dsh-tool-terminal`、`dsh-tool-subagent`、`dsh-tool-subagent-control`、`dsh-tool-workflow`、`dsh-web-app/presets/*.patch.yml`）。

### 1. 回合结束续跑能力：✅ 原生支持 `agent/turn-stopping` + `agent.steer(...)`（启用双出口）

1. **实际 `agent/*`、`turn/*`、`session/*` 事件清单**：
   - `@deepseek-ai/dsh-agent/src/runtime-types.ts`（`Events` 接口扩展）：
     - 仅观测通知：`agent/created`（`serial`）、`agent/disposed`（`emit`）、`agent/status`（`emit`，`'idle' | 'running'`）、`agent/inbox/inserted` / `claimed` / `discarded`（`emit`）、`agent/assistant-stream`（`emit`）、`agent/error`（`emit`）。
     - 拦截/控制钩子：`agent/pre-step`（`waterfall`）、`agent/request`（`waterfall`，`@deprecated`）、`agent/request-error`（`waterfall`）、**`agent/turn-stopping`（`serial`）**。
     - **不存在** `agent/post-step`、`agent/turn-end` 或 `agent/stop` 事件。
   - `@deepseek-ai/dsh-session/src/types.ts` 与 `known-event-types.ts`：`turn/start`、`turn/end`、`step/start`、`step/end` 等属于经 `session/event` 发布的只读持久日志事件，**不可拦截或修改**；插件不得写入自定义会话事件类型。
2. **`agent/turn-stopping` 源码契约与续跑机制**：
   - 签名（`@deepseek-ai/dsh-agent/src/runtime-types.ts`）：
     ```ts
     'agent/turn-stopping'(this: Scoped<Agent>, payload: { agent: Agent; turn: number; signal: AbortSignal }): Promise<void> | void
     ```
   - 执行点（`@deepseek-ai/dsh-agent-loop/src/agent.ts` `ReactLoopAgent.turn()`）：当模型步返回 `turnEnds`（`{ kind: 'completed' }` / `{ kind: 'max-tokens' }`，或工具调用 `exec.concludeTurn()`）且 `this.inbox.nextStep.length === 0` 时：
     1. `await this.dispatch.serial('agent/turn-stopping', { turn, signal })`；
     2. `signal.throwIfAborted()`；
     3. `if (turnEnds && this.inbox.nextStep.length === 0) break`；否则设 `target = 'next-step'`，继续进入同回合下一轮 `preStep -> step`。
   - **续跑入口**：不是通过返回值（如 `continue`/`additionalContexts`），而是由监听器在必要时调用 **`agent.steer(userMessage)`**（内部走 `send(msg, 'next-step', true)` 写入 `agent/inbox/spliced` 并填充 `inbox.nextStep`）。因为 `inbox.nextStep.length > 0`，`ReactLoopAgent.turn()` 会自动在同一 `turn` 内追加下一步，消费该条 `user/message` 后重新请求模型。
3. **关键约束与防死循环要求**：
   - **必须返回 `undefined`（`void`）**：`agent/turn-stopping` 属于 Cordis `@mode serial`，返回非 `undefined` 值会提前中断后续内置监听器（如 `@deepseek-ai/dsh-workspace-changes`）；续跑仅通过 `agent.steer(...)` 表达，监听函数不得返回真值或对象。
   - **同回合二次触发特性**：`agent.steer(...)` 触发的新步仍属于同一个 `turn`，该步无工具调用结束时会再次派发同一 `turn` 的 `agent/turn-stopping`。必须在守卫内落实三重防死循环围栏：
     1. **写入锚点去重**：按 `writeAnchor`（如 `${turn}:${writeSeq}`）去重，每个写入锚点至多触发 1 次 `agent/turn-stopping` 兜底；
     2. **单轮续跑上限**：同一会话同一 `turn` 内至多注入 1 次续跑提醒（`turnStoppingSteerCount <= 1`；若同时命中 `daily-review` 与 `live-verification` 缺口，合并为单条通知）；
     3. **场景硬排除**：当 `signal.aborted`、会话为子代理（`agent.session?.header?.origin === 'subagent'` 或 `(agent.session?.header?.delegationDepth ?? 0) > 0`）、`turn` 内未发生实质源码写入、最后写入后已成功 `git commit`、或本轮因 `max-tokens` / 异常中止收尾时，直接放行不续跑。
   - **合成消息 `source` 红线**：传给 `agent.steer(...)` 的 `UserMessage`（构造结构对齐 `@deepseek-ai/dsh-llm/src/message.ts` `createUserMessage`：`{ id, role: 'user', content: [{ type: 'text', text }], source }`）**严禁**使用 `source: { kind: 'user' }`。`@deepseek-ai/dsh-session/src/validation.ts` (`assertMessageEventShape`) 仅校验 `source.kind` 为非空字符串，而 `dsh-experimental-auto-review`、`dsh-latest-reminder` 与 `dsh-tool-jobs` 会把 `kind: 'user'` 识别为真人输入（授予 `'user-instruction'` 授权或打断 `job_output` 等待）。应使用插件专用来源 `{ kind: 'tiangong-guard', form: 'notice', summary }`，与 `session-input.mjs` 既有过滤条件（忽略 `kind !== 'user'` 或 `form === 'notice'`）完全兼容，严格遵守 M5-D2「绝不伪造用户消息」。

### 2. 工具事件载荷字段、决策结构与内置工具清单

#### 2.1 `tools/pre-execute` 与 `PreToolDecision`（`@deepseek-ai/dsh-tools`）

- **签名**（`src/events.ts`）：
  `'tools/pre-execute'(this: Scoped<ToolsService>, exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision>`（`@mode waterfall`）。
- **入参 `exec: ToolExecution` 真实字段**（`src/contracts.ts`、`src/pipeline.ts` `ToolExecutionPipeline.createExecution`）：
  - `callId: ToolCallId`、`rootCallId: ToolCallId`、`token: symbol`
  - `name: string`（**真实字段为 `exec.name`**，无 `toolName`）
  - `arguments: unknown`（经 `snapshotJsonValue` + `deepFreeze` 冻结的解析参数；若模型输出非法 JSON，由 `src/batch.ts` `parseArguments` 保留为原始 `string`）
  - `agent?: Agent`、`toolStep?: ToolStep`、`definition?: ToolDefinition`、`schema?: ToolSchema`
  - `parent?: ToolCallParent`（`{ token, host }`；仅 PTC `run_code` 内嵌子调用存在，模型直调为 `undefined`）
  - `host?: ToolHostTarget`（`{ id, cwd? }`；本地宿主为 `undefined`，远程执行宿主有值）
  - `signal: AbortSignal`（以及 `ToolRunContext` 的 `deferContext` / `concludeTurn`）
- **`PreToolDecision` 4 种返回变体及宿主处理分支**（`src/contracts.ts`、`src/pipeline.ts` `prepare()`）：
  - `{ kind: 'allow' }`：执行 `this.tools.checkGuards(exec)`（同步 `ctx.tools.guard()`），通过后进入 `dispatch`。
  - `{ kind: 'deny', reason: string, info?: ToolErrorInfo }`：**原生完全支持**。跳过 `ctx.approval` 与 `tools.checkGuards()`，不执行工具体，直接通过 `materializeFinalResult` 构造 `{ isError: true, content: [{ type: 'text', text: 'Error: ' + reason }], error: { message: reason, ...(info ? { info } : {}) } }`，并以 `kind: 'post-result'` **继续流经 `tools/post-execute` 与 `tools/result`**。
  - `{ kind: 'ask', reason?: string, displayReason?: { readonly en: string, readonly [locale: string]: string } }`：调用 `serviceAsk()` -> `ctx.get('approval')?.request(...)`（在当前 open turn 记录 `approval/asked` / `approval/decided`）；若无 `approval` 服务、`exec.agent` 缺失、或用户返回 `'rejected' | 'cancelled' | 'unavailable'`，均**自动降级为 `{ kind: 'deny', info: { name: 'ApprovalError', code } }`**；仅 `'allowed-once'` 转为 `allow` 并继续运行 `checkGuards()`。
  - `{ kind: 'cancel' }`：跳过工具体，直接产成 `ABORTED_BEFORE_DISPATCH` 结果并进入 `tools/post-execute`。
- **对现有 `safety-guard.mjs` 的适配要点**：
  `src/dsh/guards/safety-guard.mjs` 现行逻辑在 `downstreamKind === 'ask'` 时直接透传 `downstream`，若下游插件（如 `dsh-experimental-auto-review`）返回 `ask` 而天工规则应判为 `deny`，会违反 M5-D1 `cancel / deny > ask > allow` 单调收紧原则。Wave 1 改造应仅对 `downstreamKind === 'deny' || downstreamKind === 'cancel'` 直接透传；当 `downstreamKind === 'ask'` 时仍执行天工 `deny` 级评估（含 FS/SEC/SQL、超限 Git 与 `repo-hygiene` block），使 `deny` 稳定覆盖 `ask`。

#### 2.2 `tools/post-execute` 与 `additionalContexts` 合并机制

- **签名**（`src/events.ts`）：
  `'tools/post-execute'(this: Scoped<ToolsService>, exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: () => Promise<PostToolDecision>): Promise<PostToolDecision>`（`@mode waterfall`）。
- **入参 `result: Readonly<ToolExecutionResult>`**（`src/contracts.ts`）：
  - 成功：`{ isError: false, value: JsonValue, content: ContentBlock[], meta?: JsonValue, additionalContexts?: UserMessage[], concludesTurn?: true }`
  - 失败：`{ isError: true, error: { message: string, info?: { name, code, reason? } }, content: ContentBlock[], meta?: JsonValue, additionalContexts?: UserMessage[] }`
- **`PostToolDecision`**：`{ kind: 'accept', content?, additionalContexts? }` | `{ kind: 'accept', value, additionalContexts? }` | `{ kind: 'block', feedback: ContentBlock[], info?, additionalContexts? }`（`accept` 不得同时提供 `content` 与 `value`，失败结果不可替换 `value`）。
- **`additionalContexts` 合并链**（`src/pipeline.ts` `postExecute()` + `src/batch.ts` + `dsh-agent-loop/src/agent.ts`）：
  1. **中间件责任**：`tools/post-execute` 为 `waterfall`，宿主不会自动汇总多个监听器的返回；每个监听器必须先 `const downstream = await next()`，再通过 `{ ...downstream, additionalContexts: [...(downstream.additionalContexts ?? []), msg] }` 保留下游 `kind`、`content`/`value`/`feedback` 与既有 `additionalContexts`（与 `dsh-repeat-tool-reminder` 及现有 `reminders.mjs`、`command-retry.mjs` 一致）。
  2. **管道结算**：`postExecute()` 在 `accept` 时拼接 `[...result.additionalContexts ?? [], ...decision.additionalContexts ?? []]`（若为 `block` 则丢弃工具体 `deferContext` 仅保留 `decision.additionalContexts`）。
  3. **批与轮次入队**：`BatchSettlement.commit()` 按模型调用顺序收集所有调用的 `additionalContexts`；`ReactLoopAgent.step()` 将其逐条 `inbox.splice('next-step', ...)` 入队，即使工具触发 `concludesTurn` 也会在同回合下一步生效。

#### 2.3 `session/event` 清单与内置工具名实证

- **`session/event` 事件类型**（`@deepseek-ai/dsh-session/src/known-event-types.ts`，共 65 类 `KNOWN_SESSION_EVENT_TYPES`）：
  关键事件包括 `turn/start`、`turn/end`、`step/start`、`step/end`、`user/message`、`developer/message`、`system/message`、`assistant/message`、`assistant/attempt`、`tool/call`（`{ turn, step, callId, name, arguments }`，其中 `arguments` 为未解析 JSON 字符串）、`tool/result`（`{ turn, step, message, error?, meta? }`）、`tool/ptc-dispatch-start`、`tool/ptc-dispatch`、`agent/inbox/spliced`、`workspace-root/change`（`{ cwd, host? }`）、`working-directory/change`（已废弃）。
- **内置写文件/文件编辑工具**（`dsh-web-app/presets/standard.patch.yml` / `ptc.patch.yml`、`@deepseek-ai/dsh-tool-fs`、`@deepseek-ai/dsh-tool-str-replace-editor`）：
  - `write`：入参 `{ file_path, content }`；`result.value` 为 `{ path, operation: 'create'|'update', before: string|null, after: string }`；`meta.diffs` 含 hunk。
  - `edit`：入参 `{ file_path, old_string, new_string, replace_all? }`；`result.value` 为 `{ path, before, after }`；`meta.diffs` 含 hunk。
  - `apply_patch`：入参 `{ input }`；`result.value` 为 `{ phase: 'commit', cancelled, operations: [{ kind: 'add'|'update'|'delete'|'move', path, destination?, status, changes?: [{ path, before, after }] }], affectedPaths: string[] }`；`meta.diffs` 含 hunk。
  - `str_replace_editor`（可选插件）：入参 `{ command: 'view'|'create'|'str_replace'|'insert', path, file_text?, insert_line?, new_str?, old_str? }`。**注意：`command === 'view'` 为只读操作，仅 `create` / `str_replace` / `insert` 计入写入**。
  - （伴生只读工具：`read`、`read_image`、`glob`、`grep`，不计入写入；在 `tools/post-execute` 中可直接从 `write`/`edit`/`apply_patch` 的 `result.value`（`before`/`after` 或 `operations[].changes`）计算精确变更行数）。
- **内置命令执行工具**：
  - `bash`（`dsh-tool-bash`：`{ command, description, timeoutMs?, workdir?, run_in_background?, sandbox_permissions?, justification? }`；`minimal` preset 下为 `dsh-tool-bash-persistent`：`{ command }`）；
  - `pwsh`（`dsh-tool-pwsh`：Windows 默认替代 `bash`，入参同 `bash`；`minimal` preset 下为 `dsh-tool-pwsh-persistent`：`{ command }`）；
  - `terminal_open` / `terminal_send` / `terminal_read` / `terminal_signal` / `terminal_close` / `terminal_list`（`dsh-tool-terminal`）；
  - `job_output` / `job_list` / `job_kill`（`dsh-tool-jobs`）；
  - `run_code`（`dsh-tool-registry-ptc`，其内部子调用会携带 `exec.parent` 经同一 `tools/pre-execute` / `tools/post-execute` 管线）。
- **内置子代理调用工具**（`dsh-web-app/presets/*.patch.yml`、`@deepseek-ai/dsh-tool-subagent`、`dsh-tool-subagent-control`、`dsh-tool-workflow`）：
  - `subagent`（`provider: 'spawn'`）与 `subagent_fork`（`provider: 'fork'`）：
    - **实际参数**：`{ description: string (必填), name?: string, prompt: string (必填) }`；仅在配置了 `allowedAgentPresets` 时暴露 `agent_preset`（`standard`/`ptc` 默认配置未启用），仅在 `modelSelection: true` 时暴露 `provider`/`model`/`reasoning_effort`。
    - **重要发现**：DSH `0.3.0-rc.1` 默认预设中**不存在** `task` 工具名，且 `subagent`/`subagent_fork` 参数中**没有 `role` / `type` / `subagent_type` 字段**；`daily-review` 识别审查子代理时须通过工具名（`subagent`、`subagent_fork`、`send_message`、`workflow` 等）结合 `description` + `prompt` + `name`（及可选 `agent_preset` / `meta.name`）语义匹配审查关键词。

### 3. 工作区与会话 ID 解析

1. **`workingDirectory` 服务真实签名与形态**（`@deepseek-ai/dsh-working-directory/src/index.ts`、`@deepseek-ai/dsh-session-projection/src/index.ts`）：
   - `workingDirectory.get(session: Session): string`：
     - **入参必须为 `Session` 实例对象**（内部调用 `workingDirectoryProjectionHandle.stateOf(session)` -> `viewOf(subject)` 检查 `'readonlyView' in subject`）。**传入 `sessionId` 字符串会直接抛出 `TypeError`**（既有 `host/index.mjs` 与 `reminders.mjs` 中 `wdService.get(sid)` 在真实宿主下总是走 `catch` 分支失效；M5 新守卫严禁直接传字符串，须先经 `exec.agent?.session ?? exec.session ?? ctx.get('sessions')?.get(sid) ?? ctx.get('agents')?.get(sid)?.session` 解析 `Session` 对象）。
     - **返回形态**：**同步返回 `string`**（依次取最新 `workspace-root/change.cwd` → `session.header.cwd` → `workingDirectory.defaultDirectory`），并非对象。
   - `workingDirectory.host(session: Session): { id: string; cwd: string } | undefined`：同步返回当前非本地执行宿主与目录；本地执行时为 `undefined`。
   - `workingDirectory.ensure(agent: Agent, signal?: AbortSignal): Promise<string>`：异步校验目录是否存在并可触发恢复；高频热路径优先用零 I/O 的 `get(session)`。
2. **会话 ID 解析**：
   - DSH `ToolExecution` 携带 `exec.agent`（满足 `agent.id === agent.session.id`），推荐优先级：`exec.agent?.id ?? exec.agent?.session?.id ?? exec.session?.id ?? exec.sessionId`。
3. **`tools/pre-execute` / `tools/post-execute` 中获取当前工作区与 `git -C <dir>` 优先级建议**：
   1. **非本地执行宿主短路**：若 `exec.host !== undefined`（或 `workingDirectory.host(session) !== undefined`），说明命令/文件运行在远程执行宿主上，本地 `execFileSync('git', ...)` 无法访问远端仓库，应 Fail-Open 跳过本地 Git 扫描并记录降级线索（不误扫本机默认目录）。
   2. **命令行显式目标目录**：解析命令中 `git -C <dir>`（多个 `-C` 按从左到右叠加语义，兼容 `--work-tree` 及同语句链前置 `cd <dir>` / `Set-Location <dir>` / `Push-Location <dir>`）；若为相对路径，基于下述第 3/4 步得到的基础目录 `path.resolve(baseDir, dir)` 展开。
   3. **工具 `workdir` 参数**：若 `exec.arguments?.workdir`（`bash` / `pwsh`）或 `cwd`（`terminal_open`）为非空字符串，遵循 `dsh-tool-bash` / `dsh-tool-pwsh` 的 `resolveWorkdir` 语义：绝对路径直接使用，相对路径基于第 4 步 `sessionCwd` 解析。
   4. **宿主 `workingDirectory.get(session)`**：传入解析后的 `Session` 对象同步读取（零 I/O）。
   5. **兜底链路**：`session?.header?.cwd` → `exec.cwd` / `exec.workspaceRoot` → `workingDirectory.defaultDirectory` → Host 级 `resolveActiveWorkspaceRoot()`。

### 4. 面向 Wave 0 / Wave 1 的架构落点汇总

- **M5-D2 决策落地（双出口确认）**：原生采用 **`git commit`（`tools/pre-execute`） + `agent/turn-stopping`（`agent.steer` 兜底 1 次）双出口**；同时在 `tools/post-execute` 保留构建/单测完成节点的过程提醒与实机验证分级追踪，并彻底排除子代理会话与伪造 `kind: 'user'` 来源。
- **Wave 0 底座冻结调整（`session-input.mjs`）**：除 `turn/start` / `user/message`（过滤 `kind !== 'user'` 与 `form === 'notice'`）外，需在写入追踪中对 `str_replace_editor` 显式区分 `command === 'view'`（只读不计入写入），并准备 `writeAnchor`、`lastReviewSubagentSeq`（兼容 `subagent` / `subagent_fork` / `send_message` / `workflow`）、`committedAfterWrite`、`turnStoppingSteerCount` 等有界状态。
- **Wave 1 守卫适配要点**：
  - `safety-guard.mjs`：修正 `downstreamKind === 'ask'` 时的早退逻辑，确保 `deny` 级规则（FS/SEC/SQL、超限 Git、`repo-hygiene` block）可单调覆盖下游 `ask`；
  - `repo-hygiene.mjs`：严格按「非本地宿主短路 → `git -C` / `cd` → `exec.arguments.workdir` → `workingDirectory.get(session)` → 兜底」解析仓库目录，仅以 `Session` 对象调用 `workingDirectory.get(session)`；
  - `daily-review.mjs` & `live-verification.mjs`：在 `tools/post-execute` 利用 `write`/`edit`/`apply_patch` 的 `result.value`/`meta.diffs` 精确统计变更文件与行数，并在 `agent/turn-stopping` 注册 `Promise<void>` 监听器（返回 `undefined`、仅在未提交/未验证且未超单轮/单锚点上限时合并 `agent.steer` 提醒 1 次）。
