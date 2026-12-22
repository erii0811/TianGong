# 龙骑士（Dragon Rider）跨模型协同协议

本协议仅在龙骑士主动运行且本轮明确授权时适用。天工已启用、状态不明或龙骑士已关闭时，停止新派工，已授权在途任务只收口。原生 /swarm 与外部 Codex 独立授权，禁止相互推定。

- **显式按需触发**：仅当用户使用 `/ride-dragon`、明确点名「龙骑士 / 猫猫骑龙 / 派给龙娘 / Codex 攻坚」或下达 M3 角色分工与换人指令时，先按需读取 `skills/ride-dragon/SKILL.md`，再通过龙骑士确定性 CLI（`<PLUGIN_ROOT>/dist/catdragon-cli.mjs`，默认 `~/.gemini/config/plugins/dragon-rider/dist/catdragon-cli.mjs`）执行。平时对话严禁擅自派发 Codex。
- **工作区显式信任与凭据隔离**：首次在某工作区派单前，须先说明将向本机 Codex CLI 沙箱发送契约与上下文，获用户明确同意后再执行 `trust`；严禁读取或传输 `~/.codex/auth.json`、`OPENAI_API_KEY` 或任何登录凭据。
- **缓存保护与独立盲审**：严禁将完整 `round-*-events.jsonl` 灌回主会话，只消费 `<= 1.5 KB` 的紧凑回执、`audit` 差异摘要与局部 `git diff`；改动达阈值（默认 `>= 3` 实质文件或 `>= 60` 行）须派出独立只读子代理（`TypeName="research"`）盲审后再 `apply` / `approve`。
- **未审结门禁与双开礼让**：当前会话存在未结案回合时，`Stop` 与 `git commit` 均会被拦截直至 `approve` / `rollback` / `escalate`（单次跳过可用 `#skip-dragon-guard`，绝不跳过沙箱与越界审计）；若检测到同工作区存在活跃的天工工程蓝图写锁，龙骑士写类命令将自动只读礼让，且绝不修改任何 `.tiangong/` 目录文件。
