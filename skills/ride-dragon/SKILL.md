---
name: ride-dragon
description: >-
  通过天工确定性零依赖 CLI（catdragon）与本机官方 Codex CLI 协同完成代码攻坚、独立盲审与安全回滚：
  适用跨模型交叉验证、大中型编码切片、patch-only 只读兜底与两阶段回滚闭环。
---

# 猫猫骑龙协同协议（/ride-dragon）

本技能指导 Antigravity 主控会话（猫猫）通过天工确定性 CLI（`node dist/catdragon-cli.mjs`）调度本机 Codex CLI（龙娘）完成沙箱内代码攻坚与审改闭环。

## 1. 硬性安全与缓存边界

1. **绝不触碰凭据**：严禁读取、解析或传输 `~/.codex/auth.json`、`OPENAI_API_KEY` 或任何登录 Cookie。
2. **保护 Prompt Cache**：严禁将 `round-*-events.jsonl` 完整日志读入或灌回主会话；仅消费 `<= 1.5 KB` 的紧凑 `ExecutionReceipt`、`audit` 差异摘要与局部 `git diff`。
3. **写范围独占**：龙娘处于 `RUNNING` 状态期间，主会话不得并发修改同一 `writeScopes` 内的文件。
4. **退出码契约**：`0`=成功 | `1`=运行失败 | `2`=参数或契约越权（拒绝放宽 `effectivePolicy`）| `3`=告警完成（越界/部分完成/部分回滚）| `4`=需人工决策（未启用/未信任/未登录/锁冲突/二次编辑冲突/低配额/达轮次上限，禁盲目重试）。

### 状态与诊断

「守护与能力 › 生效能力与配表」只读汇总本机所有工作区。近期表格最多 20 行，未审结数按全部记录计算。显示“至少”或“未知”时先刷新并用 `status --run <id>` 核实，不能据此放行当前会话。导出诊断后仅分享人工复核过的统计，保留原始回执、契约和补丁在本地。切换发行渠道前，停止派工并处理所有未审结任务、清理待办和蓝图预留。

## 2. 标准协同 SOP

### 第一步：环境自检与工作区显式信任

1. 运行自检确认 Node / Git / Codex 与登录状态就绪：
   ```powershell
   node dist/catdragon-cli.mjs doctor --workspace "<workspace>" --json
   ```
2. 首次在该工作区派单前，必须先向用户说明将把 `TaskContract` 与代码上下文送入本机 Codex CLI 沙箱，**获得用户明确同意后再执行信任授权**：
   ```powershell
   node dist/catdragon-cli.mjs trust --workspace "<workspace>" --json
   ```
   如需撤销信任，追加 `--revoke`。

### 第二步：冻结 `TaskContract` 并异步 `dispatch`

1. 构造合法 `TaskContract` JSON（`contractVersion: 1`），明确：
   - `conversationId`（务必传入当前会话 ID 以启用精准会话隔离门禁）；
   - `workspace`、`goal`、`writeScopes`（禁绝对路径、`..`、符号链接穿越与 `.git/**`/`.tiangong/**`/`.agents/**`/`.codex/**`/`.gemini/**`）；
   - `contextFiles`（自动拒绝命中 `denyReadGlobs` 的密钥文件，仅 `.env.example` 等样例后缀豁免）；
   - `verifyCommands`、`workspaceMode`（`in-place` / `patch-only` / `worktree`）、`sandbox`（`workspace-write` / `read-only`）、`timeoutSec`、`maxRounds`。
2. 传入 `--contract <file|->` 异步启动（`run_command` 建议后台等待唤醒，勿轮询）：
   ```powershell
   node dist/catdragon-cli.mjs dispatch --contract "<contract.json>" --conversation-id "<cid>" --json
   ```
   注：`TaskContract` 若比全局或仓库 `.tiangong/policy.json` 更宽松将直接返回退出码 `2`；天工处于低配额软冻结或强收尾时返回退出码 `4`。

### 第三步：核验紧凑回执、`diff` 与 Q4 阈值独立审查

1. 仅读取 `dispatch` 返回的紧凑回执与 `catdragon audit --run <id> --hygiene --json`、`git diff` 核实改动，**严禁读入完整 JSONL**。
2. 若命中 `SCOPE_VIOLATION`：
   - 单轮回滚后重开干净上下文：`catdragon rollback --run <id> --round <n> --json` -> `catdragon resume --run <id> --verdict <revise.json> --fresh --json`；
   - 连续 2 次越界（`>= 2`）返回退出码 `4`，必须转 `escalate` 或全量 `rollback` 由用户裁决。
3. **Q4 审查门槛**（对齐天工 `dailyReview.minSubstantiveFiles` / `minChangedLines`，默认 `3` 实质文件 / `60` 行）：
   - **低于阈值**：由主会话逐文件核对 `diff` 与验证证据，在 `ReviewVerdict` 的 `coverage` 逐一标明 `inspected` / `inapplicable` 并填齐 `verified`。
   - **达到阈值**：必须按 `skills/review/SKILL.md` 派出独立只读盲审子代理，并在 `ReviewVerdict` 中填写非空 `reviewerRef` 与完整 `coverage` 才允许 `approve`。

### 第四步：打回修复、审批结案、回滚或升级

- **打回返修（`resume`）**：`ReviewVerdict` 须含 `decision: "revise"` 与 4 要素客观缺陷（`severity` / `file` / `line` / `trigger` / `impact` / `requiredFix`）；第 1 次打回默认沿用原 `threadId`，第 2 次、同根因未收敛或越界回滚后自动 `--fresh`（亦可显式传 `--fresh`）：
  ```powershell
  node dist/catdragon-cli.mjs resume --run <id> --verdict "<verdict.json>" --json
  ```
- **审批结案（`approve`）**：
  ```powershell
  node dist/catdragon-cli.mjs approve --run <id> --verdict "<approve.json>" --json
  ```
- **两阶段原子回滚（`rollback`）**：预检阶段若发现人工二次修改，零改动中止并返回退出码 `4`（仅在用户明确确认覆盖后才可加 `--force`）：
  ```powershell
  node dist/catdragon-cli.mjs rollback --run <id> [--round <n>] [--force] --json
  ```
- **转人工升级（`escalate`）与中止（`cancel`）**：
  ```powershell
  node dist/catdragon-cli.mjs escalate --run <id> --reason "<原因>" --json
  node dist/catdragon-cli.mjs cancel --run <id> --json
  ```

## 3. `patch-only` 只读兜底与 `apply --verify`

当 Windows 沙箱不可用或仓库策略要求只读出补丁时，使用 `workspaceMode: "patch-only"`（强制 `read-only`）：

1. `dispatch` 校验补丁路径并停在 `PATCH_READY`（不改写工作区）。
2. 执行应用并按 `verifyCommands` 验证（`apply` 前会自动现采最新基线快照）：
   ```powershell
   node dist/catdragon-cli.mjs apply --run <id> --verify --json
   ```
3. 核验 `patchVerified` 与独立审查后执行 `approve`。

## 4. Git 隔离执行与审后写回

在设置中选择 `worktree` 或在契约里填写 `workspaceMode: "worktree"`。把 `workspace` 指向受信任的源仓根目录，使用已授权的可写沙箱。先提交任务所需输入，保持写范围干净。执行目录只检出 HEAD，与源仓共享 Git 历史和部分元数据，不提供系统级保密。范围外未提交改动、忽略文件和本机依赖不会复制。缺依赖时报告缺口，不从源仓补拷。

1. 冻结至少一条可信、可在两个目录执行的 `verifyCommands`，逐条核验实际命令和退出码。写回后命令将在源仓以本机权限运行，禁止把未经审查的脚本或外部文本直接用作验证命令。
2. `resume` 和 `resume --fresh` 均复用隔离目录。运行 `catdragon audit --run <id> --hygiene --json`，核对运行产物目录中的 `patchFile` 与 `patchSha256`。逐文件审查全部有效轮次相对固定基准的净差异，包含新增和删除。只支持普通文本，暂存内容必须和文件一致。审查发现问题先返修并重新审计。
3. 通过审查后将审计返回的 `runId`、`round`、`candidateDigest` 原样填入 `ReviewVerdict`，按 Q4 补齐 `coverage` 与独立审查凭据。执行 `catdragon apply --run <id> --verdict <review.json> --verify`。源仓保留未暂存结果。验证失败保持 `APPLIED`，修复环境后可用同一命令重验，不重复落盘。需要改代码时先整单回滚。
4. 主目录验证通过后执行 `catdragon approve --run <id> --verdict <review.json>`。确认放弃或整单撤销时执行 `catdragon rollback --run <id>`。写回后禁止单轮撤销或强制覆盖。发生冲突或中断时保留现场，按 `writeback.json` 与 `partialFiles` 核对人工修改，不盲目重试。
5. 若 `status --run <id>` 显示清理待处理，先核对未知改动或占用，再运行 `catdragon audit --run <id> --cleanup`。转人工的现场须另行处置，禁止强删。

## 5. Q5 会话清理与门禁联动

- **Q5 Codex 线程留存**：运行期间保留 `thread_id` 支持 `resume`；设置项 `autoDeleteThreadOnClose`（默认 `false`，仓库策略硬拒绝）开启时，`approve` 与 `rollback` 结案会自动执行 best-effort `codex delete --force <uuid>`（失败仅记告警不阻断结案）。
- **双出口未审结门禁**：当前会话存在 `IN_REVIEW / APPLIED / PATCH_READY / SCOPE_VIOLATION / SCOPE_REVERTED / FAILED` 回合时，`Stop`（独立于 `quotaGuard.enabled`）与 `PreToolUse(git commit)` 均会拦截；若用户确需单次跳过未审结拦截，可在消息中附带 `#skip-dragon-guard`（仅跳过门禁提示并记审计事件，绝不跳过沙箱、脱敏或越界审计）。
- **工程写锁**　主规划写锁生效时，只能使用蓝图原生派工或下述外部实施切片。`syncBlueprint`、会话 ID、切片 ID 和跳过标签均不能单独授予写权。查询和收尾命令仍按各自条件执行。

## 6. 交回工程蓝图

1. 仅在已信任的 Git 工程中启用全局「联动工程蓝图」。v3 工程计划中须为实施切片明确指定 `"executor": "catdragon"`，保留计划负责人，声明输入、写范围、资源和验证命令，先走蓝图审批。冻结、复核、终审和签认继续由原角色承担。
2. 当前根会话用 `node dist/blueprint-cli.mjs reserve-dragon --workspace "<dir>" --conversation "<cid>" --slice "<id>" --json` 预留。重复请求沿用同一 `attemptId`。契约设置 `sliceId`、`workspaceMode=worktree`、`sandbox=workspace-write`，令 `goal` 等于切片标题，写范围与输入逐项一致，`verifyCommands` 只含获批的 `verifyCmd`。`constraints` 和 `acceptanceCriteria` 留空。模型须符合本机策略。
3. 主规划在工程根目录分别直接执行以下命令，保留宿主的完整命令与 JSON 回执。使用插件实际路径。先按第 4 节审查候选并生成裁决，应用后核对主目录验证，再批准交回。不要通过脚本包装、串接命令或补写输出。

   ```text
   node dist/catdragon-cli.mjs dispatch --attempt "<attemptId>" --contract "<contract.json>" --conversation-id "<cid>" --json
   node dist/catdragon-cli.mjs apply --run "<runId>" --verify --verdict "<verdict.json>" --json
   node dist/catdragon-cli.mjs approve --run "<runId>" --verdict "<verdict.json>" --json
   ```

4. `approve` 仅交回到 `in_review`。核对 `deliveryRef`，按蓝图要求独立审查当前快照、由主规划重新执行验证，再签收和落地。不能用 `confirm --identity`、作者自测或 `reviewerRef` 替代。
5. 未绑定的预留可用 `blueprint-cli.mjs abort-dragon --workspace "<dir>" --conversation "<cid>" --attempt "<attemptId>" --json` 撤销。已绑定时按原 run 查询，未写回且确认停止后用整单 `rollback` 收尾。交回中断时先核对文件和验证日志，再用同一裁决重试 `approve`。已写回的撤销须重新授权并核对还原结果。换根、失权、部分恢复或凭据不全时保留现场，禁止重派或手动释放资源。

## M3 分工与跨轮交接

在受信仓启用角色切换。自动唤醒须额外启用“按需注入”。明确的分工句交给 CLI 解析，只传分工和换人条件，禁止拼接用户原文作为 shell 命令。使用安全参数传值。含限制、疑问、歧义或与契约冲突时停止派工，保留原授权边界。先核对 Doctor 的 `dispatchReady` 与 `dispatchReason`，外部复核另需启用采信。授权只覆盖原目标、输入、写范围与验证命令。项目策略不得扩大权限。旧任务按原契约收尾。

例如用户说“猫猫先攻坚，龙娘负责审核。如果猫猫修了两轮还没解决，就交给龙娘继续攻坚，最后双方重新独立审查”。先用 `intent --instruction "<分工句>" --json` 预览。新任务在 `dispatch` 加同一 `--instruction`，已有任务在 `roles` 加本次变更句和当前版本，日常仅指定复核用 `review --instruction`。不要擅自加入授权或忽略限定词。`doctor --executor gemini --reviewer dual` 可在派工前单独预检。若有 `reviewWarning` 先说明未满足的条件。

计数只取当前执行者已交回且通过版本校验的返修裁决。规则 `{"from":"gemini","to":"gpt","after":2,"sameIssue":false}` 使第二次返修时第三轮自动交给龙娘。`after` 为 1 至 4，必须留有接手轮次。指定同一问题时，以文件、行号、规范化触发描述逐项连续计数。明确改派取代旧条件。通过就结束，失败重试不重复计数。配额或下一模型暂不可用时保留上一轮并重试同一裁决。

1. 使用 `worktree` 和已批准的 `workspace-write`，明确根会话、非空 `verifyCommands`。契约用 `executor` 选 `gemini`（猫猫）或 `gpt`（龙娘），用 `reviewer` 独立选 `auto`、`gemini`、`gpt` 或 `dual`。只指定一项时另一项沿用设置。自动审核由另一方承担。指定角色不代表同意外发。禁止在原地混有人工改动时交接。
2. 两方都只产出统一差异，核心独占写锁并在受管目录重放、验证。龙娘使用新只读会话。猫猫派工返回 `SNAPSHOTTED` 和 `challenge` 后，主规划使用回执中的模型新建只读工程师（`TypeName=research`、`Role=M3 Engineer`），原样传 `delegationPrompt`。它指向按挑战串冻结的 `round-N-handoff.json`，内含已授权任务、累计补丁、验证摘要和返修要求。只给工程师这份材料，不将它转交独立复核者。模型配置见 `plannedModel`，只有宿主可证明时才显示 `actualModel`。工程师不得写盘、运行命令或转派。只向根会话发一条 `send_message`，首行照抄标记，第二行起为相对于当前成果的统一差异。等待其空闲再执行交回。
3. 主规划查询 `status --run` 核对 `currentRound` 和 `roleRevision`。切换命令仅登记下一轮攻坚人或调整本轮复核方。原要求双审时不得降级。重送使用相同版本。若已通过，直接按原流程验收，不开新轮。需要返修时，把最新 `audit` 的 `runId`、`round`、`candidateDigest` 连同四要素问题放入 `revise` 裁决，再用 `resume`。同一工作树保留全部已核实成果。

```sh
node dist/catdragon-cli.mjs roles --workspace "<dir>" --conversation-id "<cid>" --run "<id>" --round 1 --version 0 --executor gpt --json
node dist/catdragon-cli.mjs handoff --workspace "<dir>" --conversation-id "<cid>" --run "<id>" --round 1 --member "<gemini-member>" --json
```

4. 每轮重新审计，按 `skills/review/SKILL.md` 独立复核累计净差异。任一方交回后，在根会话再次执行 `audit --run <id> --json` 刷新两方状态。核对 `nextAction`。需要审核时分别原样使用 `reviewContract` 与 `geminiPrompt`，不得互传意见。`openIssues` 对同文件、行号、内容的意见合并并保留来源。逐项复现，按四要素写返修要求，分歧未决则阻断，无法复现或达到上限时升级裁决，禁止删除或覆盖反对报告。改版后原反对方还需独立确认，另换审核人不会移除这项要求。只有所需双方各自完整通过同版才可申请写回。一次 `apply --verify` 后重验不重复落盘。失去信任、无法确认停写、版本漂移或接手中断时，停止新派工并保留工作树、凭据及写回日志，不改用原地模式。
5. 蓝图交回后才发现问题，核对根、轮次和批准范围后运行 `reopen --workspace "<dir>" --conversation-id "<cid>" --run "<id>" --round <n> --json`。它将撤回交付并使相关旧证据失效，保留历史，按原基线恢复候选。必须先 `resume` 新一轮，再重新审查，不得直接重复写回。遇人工改动或不可验证的中断时停下核对。
6. 开启自动清理时，仅允许清理末轮已确认交回的 Codex 线程。猫猫成员和交接未决的线程不交给 Codex 清理。回退前关闭新派工，逐项核实未结任务、写回及蓝图预留，保留状态查询和受控收尾。待这些事项全部结清后，才能走正式渠道切回兼容版本。
