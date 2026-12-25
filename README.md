# 龙骑士（Dragon Rider）

<p align="center">
  <img src="assets/dragon-rider-intro.jpg" alt="龙骑士（Dragon Rider）猫猫骑龙插画" width="420" />
</p>

龙骑士为 Antigravity 原生 Swarm 分配模型，并提供可单独授权的 Gemini 与 Codex 协作。**天工优先**。天工启用或状态无法确认时，龙骑士停止新派工、规则注入、门禁和侧栏挂载。确认天工关闭或未安装后，按龙骑士自身开关恢复。

## 安装与升级

使用 Node.js 22.13 或更高版本。从[龙骑士 v0.6.0](https://github.com/erii0811/TianGong/releases/tag/v0.6.0) 下载 `dragon-rider-v0.6.0.zip`。在宿主空闲时解压，进入解压后的 `dragon-rider-v0.6.0` 目录，在 PowerShell 中执行 `./scripts/install.ps1 -SkipBuild`，或在 Bash 中执行 `SKIP_BUILD=1 bash scripts/install.sh`。重启 Antigravity 后确认龙骑士已启用。已有 v0.5.0 及以上版本可直接在龙骑士控制台内检查更新或空闲静默热更新。

默认安装到 `~/.gemini/config/plugins/dragon-rider`。更新时保留用户设置。GitHub 自动生成的源码压缩包需要单独构建。

## 使用和切换

- 在项目根目录运行 `node <龙骑士安装目录>/dist/catdragon-cli.mjs mode --json` 查看当前状态。返回 `passive` 时可查看 `reason`。宿主手动禁用的插件需在宿主中手动启用。
- 通过 `/swarm` 使用原生 Coordinator 与 Worker。进入龙骑士面板的「策略与工作区 → Swarm 模型路由」，分别设置七个角色和子代理。默认要求显式指定模型，按名称补填默认关闭。模型目录不可用时保留原值。
- 用 `/ride-dragon` 请求跨模型协作。首次外部执行前仍需明确授权工作区。切换期间已发出的任务保留审计与回滚证据，停止新派工和写回。可继续使用 `status`、`audit`、`cancel`、`rollback` 或 `escalate`，原有安全校验继续生效。
- 全局开关为龙骑士数据目录 `settings.json` 的顶层 `enabled`。设为 `false` 会卸载面板，用户可手动改回 `true`。仅关闭 M3 内核可保留原生路由。
- 查询原会话的日常复核进度可运行 `node <龙骑士安装目录>/dist/catdragon-cli.mjs review --status --workspace . --contract <原复核清单> --conversation-id <原会话ID> --json`。查看 `overallStatus` 与各方 `reviewStatus`，查询不会启动模型。
- 从 v0.4.0 / v0.4.1 / v0.5.0 升级无需迁移配置，缓存敏感项保持不变；也支持通过 `node <龙骑士安装目录>/dist/catdragon-cli.mjs update check --json` 核验新版本或执行 `update install` 热更新。从更早版本升级时使用完整分发包，避免覆盖解压遗留旧的 `rules/AGENTS.md`。新安装脚本仅移除已知原版静态规则，自定义规则保留。旧版升级可能触发 Prompt Cache 前缀重算。

## 核心能力

- **跨模型双核攻坚（M1 / M2 / M3）**：支持 Antigravity 主控会话（猫猫 / Gemini）与本机官方 Codex CLI（龙娘 / GPT）在隔离 Git Worktree 中按契约协作、双向角色交接与按轮次自动接力。
- **独立只读盲审与防越界闭环**：支持 `auto` / `gemini` / `gpt` / `dual` 四种独立复核模式、反对方意见留存、`patch-only` 只读兜底、以及两阶段原子回滚（人工二次编辑零覆盖中止）。
- **原生左侧栏控制台（`/dragon-rider`）**：独立被动式 Sidecar（`dragon-rider-bridge`）向 Antigravity 左侧栏注入专属「龙骑士」徽标与控制台，支持异步环境体检（Doctor）、近期任务筛选与脱敏诊断导出、M3 策略配置与工作区信任管理。
- **零冲突物理隔离**：独立插件名（`dragon-rider`）、独立数据目录（`~/.gemini/antigravity/plugin_data/dragon-rider`）、独立项目策略（`.dragon-rider/policy.json`）、独立 Hook 与 CDP 命名空间（`__dragonRider*` / `.dr-*`），绝不抢占天工的 MCP、技能、记忆或侧栏路由，同时只读礼让 `.tiangong/swarm-blueprint.json` 写锁。

## 快速使用

```powershell
# 构建插件产物（零运行时第三方依赖）
npm run build

# 运行全量测试
npm test

# 构建离线发行包（release/dragon-rider-v0.6.0.zip + .bundle.gz + .sha256）
npm run build:release

# 对照已核验的天工固定提交，详见源码仓库 docs/native-swarm-acceptance.md
npm run test:routing

# 可选实机验收，会使用宿主额度并在临时配置中派发一个只读 Monitor
npm run test:swarm:live
```

## 开源许可与上游署名

- 独立引擎 `packages/cat-ride-dragon/` 采用 **MIT** 许可（见 [packages/cat-ride-dragon/LICENSE](packages/cat-ride-dragon/LICENSE)）。
- 其余插件集成与侧栏桥接源码采用 **GPL-3.0-only** 许可（见 [LICENSE](LICENSE)），并保留对上游 `jlxzl/TianGong` 的完整署名（见 [NOTICE-FORK.md](NOTICE-FORK.md)）。

```text
MIT License

Copyright (c) 2026 cat-ride-dragon contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
