---
name: ride-dragon
description: >-
  通过龙骑士（Dragon Rider）确定性零依赖 CLI（catdragon）与本机官方 Codex CLI 协同完成 M3 跨模型双核攻坚、
  双向角色交接、独立盲审与两阶段原子回滚：适用于大中型编码切片、Git Worktree 隔离交付、patch-only 只读兜底与双审闭环。
---

# 龙骑士 M3 协同协议（/ride-dragon）

先检查 CLI 的 `mode --json`。返回 `passive` 时停止新派工，尊重宿主和用户的开关。原生 `/swarm` 成员不获得外部 Codex 执行授权。

本技能指导 Antigravity 主控会话（猫猫 / Gemini）通过龙骑士确定性 CLI（`node "<PLUGIN_ROOT>/dist/catdragon-cli.mjs"`，默认插件路径 `~/.gemini/config/plugins/dragon-rider`）调度本机官方 Codex CLI（龙娘 / GPT）完成跨模型双向攻坚、独立双审与安全回滚。

## 1. 硬性安全与缓存边界

1. **绝不触碰凭据**：严禁读取、解析或传输 `~/.codex/auth.json`、`OPENAI_API_KEY` 或任何登录 Cookie。
2. **保护 Prompt Cache**：严禁将 `round-*-events.jsonl` 完整日志读入或灌回主会话；仅消费 `<= 1.5 KB` 的紧凑 `ExecutionReceipt`、`audit` 差异摘要与局部 `git diff`。
3. **写范围独占与数据隔离**：龙娘处于 `RUNNING` 状态期间，主会话不得并发修改同一 `writeScopes` 内的文件；插件独立运行态落盘在 `~/.gemini/antigravity/plugin_data/dragon-rider/`，项目级单调收紧策略使用 `.dragon-rider/policy.json`（只读兼容 `.tiangong/policy.json`，绝不写入 `.tiangong/`）。
4. **退出码契约**：`0`=成功 | `1`=运行失败 | `2`=参数或契约越权（拒绝放宽 `effectivePolicy`）| `3`=告警完成（越界/部分完成/部分回滚）| `4`=需人工决策（未启用/未信任/未登录/锁冲突/二次编辑冲突/达轮次上限，禁盲目重试）。

## 2. 标准协同 SOP

### 第一步：环境自检与工作区显式信任

1. 运行自检确认 Node / Git / Codex 与登录状态就绪：
   ```powershell
   node "<PLUGIN_ROOT>/dist/catdragon-cli.mjs" doctor --workspace "<workspace>" --json
   ```
2. 首次在该工作区派单前，必须先向用户说明将把 `TaskContract` 与代码上下文送入本机 Codex CLI 沙箱，**获得用户明确同意后再执行信任授权**（亦可在左侧栏「龙骑士 › 策略与工作区」中可视化管理）：
   ```powershell
   node "<PLUGIN_ROOT>/dist/catdragon-cli.mjs" trust --workspace "<workspace>" --json
   ```
   如需撤销信任，追加 `--revoke`。

### 第二步：冻结 `TaskContract` 并异步 `dispatch`

1. 构造合法 `TaskContract` JSON（`contractVersion: 1`），明确：
   - `conversationId`（务必传入当前会话 ID 以启用精准会话隔离门禁）；
   - `workspace`、`goal`、`writeScopes`（禁绝对路径、`..`、符号链接穿越与 `.git/**`/`.dragon-rider/**`/`.tiangong/**`/`.agents/**`/`.codex/**`/`.gemini/**`）；
   - `contextFiles`（自动拒绝命中 `denyReadGlobs` 的密钥文件，仅 `.env.example` 等样例后缀豁免）；
   - `verifyCommands`、`workspaceMode`（推荐 `worktree`，亦支持 `patch-only` / `in-place`）、`sandbox`（`workspace-write` / `read-only`）、`timeoutSec`、`maxRounds`。
2. 传入 `--contract <file|->` 异步启动（`run_command` 建议后台等待唤醒，勿轮询）：
   ```powershell
   node "<PLUGIN_ROOT>/dist/catdragon-cli.mjs" dispatch --contract "<contract.json>" --conversation-id "<cid>" --json
   ```
   注：`TaskContract` 若比全局或仓库 `.dragon-rider/policy.json` 更宽松将直接返回退出码 `2`。

### 第三步：核验紧凑回执、`diff` 与独立只读盲审

1. 仅读取 `dispatch` 返回的紧凑回执与 `catdragon audit --run <id> --hygiene --json`、`git diff` 核实改动，**严禁读入完整 JSONL**。
2. 若命中 `SCOPE_VIOLATION`：
   - 单轮回滚后重开干净上下文：`catdragon rollback --run <id> --round <n> --json` -> `catdragon resume --run <id> --verdict <revise.json> --fresh --json`；
   - 连续 2 次越界（`>= 2`）返回退出码 `4`，必须转 `escalate` 或全量 `rollback` 由用户裁决。
3. **独立盲审门槛**（默认 `3` 实质文件或 `60` 行）：
   - **低于阈值**：由主会话逐文件核对 `diff` 与验证证据，在 `ReviewVerdict` 的 `coverage` 逐一标明 `inspected` / `inapplicable` 并填齐 `verified`。
   - **达到阈值**：必须派出独立只读子代理（`invoke_subagent(TypeName="research", Role="M3 Review", ...)`），严禁将作者自辩或另一复核方意见混入 prompt；每条缺陷须包含四要素（`file`、`line`、`trigger`、`impact` + `requiredFix`），在 `ReviewVerdict` 中填写非空 `reviewerRef` 与完整 `coverage` 才允许 `approve`。

### 第四步：打回修复、审批结案、回滚或升级

- **打回返修（`resume`）**：`ReviewVerdict` 须含 `decision: "revise"` 与客观缺陷；第 1 次打回默认沿用原 `threadId`，第 2 次、同根因未收敛或越界回滚后自动 `--fresh`：
  ```powershell
  node "<PLUGIN_ROOT>/dist/catdragon-cli.mjs" resume --run <id> --verdict "<verdict.json>" --json
  ```
- **审批结案（`approve`）**：
  ```powershell
  node "<PLUGIN_ROOT>/dist/catdragon-cli.mjs" approve --run <id> --verdict "<verdict.json>" --json
  ```
- **两阶段原子回滚（`rollback`）**：预检发现人工二次修改时零改动中止并返回退出码 `4`（仅在用户明确确认覆盖后加 `--force`）：
  ```powershell
  node "<PLUGIN_ROOT>/dist/catdragon-cli.mjs" rollback --run <id> [--round <n>] [--force] --json
  ```
- **转人工升级（`escalate`）与中止（`cancel`）**：
  ```powershell
  node "<PLUGIN_ROOT>/dist/catdragon-cli.mjs" escalate --run <id> --reason "<原因>" --json
  node "<PLUGIN_ROOT>/dist/catdragon-cli.mjs" cancel --run <id> --json
  ```

## 3. Git Worktree 隔离执行与审后写回（推荐）

在设置或契约中使用 `workspaceMode: "worktree"` 与 `sandbox: "workspace-write"`：

1. 冻结至少一条可信、可在工作树与主目录执行的 `verifyCommands`。
2. `resume` 和 `resume --fresh` 复用同一隔离工作树。运行 `catdragon audit --run <id> --hygiene --json`，核对 `patchFile` 与 `patchSha256`。
3. 审查通过后将 `runId`、`round`、`candidateDigest` 原样填入 `ReviewVerdict`，执行 `catdragon apply --run <id> --verdict <review.json> --verify`。验证失败保持 `APPLIED`，修复环境后可用同一命令重验，不重复落盘。
4. 主目录验证通过后执行 `catdragon approve --run <id> --verdict <review.json>`；如存在残留清理待办，核对后执行 `catdragon audit --run <id> --cleanup`。

## 4. `patch-only` 只读兜底

当 Windows 沙箱不可用或仓库策略要求只读出补丁时，使用 `workspaceMode: "patch-only"`（强制 `read-only`）：
1. `dispatch` 校验补丁路径并停在 `PATCH_READY`（不改写工作区）。
2. 执行 `catdragon apply --run <id> --verify --json`，核验 `patchVerified` 与独立审查后执行 `approve`。

## 5. M3 双向分工与跨轮交接

在受信仓开启「允许跨轮角色切换」后支持自然语言分工句解析（先用 `intent --instruction "<分工句>" --json` 预览，严禁拼接用户原文为 Shell 命令）：

- 示例：`猫猫先攻坚，龙娘负责审核。如果猫猫修了两轮还没解决，就交给龙娘继续攻坚，最后双方重新独立审查`。
- 新任务在 `dispatch` 加 `--instruction`；已有任务用 `roles --run <id> --round <n> --version <v> --instruction "<句>"`；日常独立只读复核用 `review --instruction "<句>" --contract <file> --workspace <dir> --conversation-id <cid>`。
- **猫猫（Gemini）攻坚回执交接**：当 `dispatch` / `resume` 指向 `executor=gemini` 返回 `SNAPSHOTTED` 与 `challenge` 时，主会话使用回执中的模型新建只读工程师（`TypeName="research"`, `Role="M3 Engineer"`），原样传递 `delegationPrompt`；工程师不得写盘或跑命令，仅向根会话 `send_message` 首行照抄标记、第二行起为统一差异，空闲后运行：
  ```powershell
  node "<PLUGIN_ROOT>/dist/catdragon-cli.mjs" handoff --workspace "<dir>" --conversation-id "<cid>" --run "<id>" --round <n> --member "<gemini-member>" --json
  ```
- **独立双审**：当 `reviewer=dual` 或触发双审时，分别原样使用 `reviewContract`（Codex 只读审查）与 `geminiPrompt`（Gemini 只读审查），绝不互传双方意见；改版后原反对方须独立复核确认，全部所需方通过同版后方可写回与 `approve`。

## 6. 门禁与天工共存边界

- **未审结双出口门禁**：当前会话存在未审结回合时，`Stop` 与 `PreToolUse(git commit)` 均会拦截；单次跳过可在用户消息附带 `#skip-dragon-guard`。
- **和平共存**：龙骑士数据目录（`plugin_data/dragon-rider`）、侧栏控制台（`/dragon-rider`）、Sidecar（`dragon-rider-bridge`）和 Hook 均与原版天工物理隔离；若同工作区检测到活跃的 `.tiangong/swarm-blueprint.json` 主规划写锁，龙骑士写命令将自动只读礼让。
