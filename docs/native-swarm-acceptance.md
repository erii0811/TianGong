# 龙骑士原生 Swarm 升级验收

参考 [TianGong v1.10.1](https://github.com/jlxzl/TianGong/tree/d090eb2f361e73536c6356df54b0ea0df39053ff)，固定提交 `d090eb2f361e73536c6356df54b0ea0df39053ff`。龙骑士 [v0.4.0](https://github.com/erii0811/TianGong/releases/tag/v0.4.0) 采用该版本默认方案。兼容性验证使用隔离目录，未写入用户的插件运行目录。

## 验收结果

| 检查项 | 结果和证据 |
| --- | --- |
| 天工优先 | 通过。当前安装的天工为 1.10.1 且已启用。在项目中运行 `node dist/catdragon-cli.mjs mode --json` 得到 `passive / tiangong_enabled`。隔离测试覆盖客户端目录、重命名安装、嵌套及多根工作区、开关、旧格式、损坏配置与用户关闭。 |
| 待命和恢复 | 通过隔离测试。待命时停止规则和模型表注入、路由、自动派工、业务门禁与侧栏，HTTP 和 CDP 统一检查。使用同一侧车切换开关，核对只卸载一次、排空后恢复。未在用户的图形客户端切换插件。 |
| 在途任务 | 通过隔离测试。运行中的外部任务保留候选和审计，切换后拒绝新派工、交接、续跑、审查和应用。允许查看、取消、撤销信任及经原安全检查的回滚。已发出的原生成员由宿主管理，不强制中断。 |
| 宿主开关 | 在临时配置执行 `agy plugin disable dragon-rider` 和 `enable`，用 `plugin list --json` 核对 false 和 true。龙骑士不写天工或宿主的开关。 |
| 原生协作 | `/swarm`、创建和 Monitor 改写真机通过。模型切换、独立复核、初审、视觉审查、Fixer、看门狗与子代理的路由通过差分或隔离测试。复核与看门狗使用宿主原生角色，未实机模拟长任务停滞后接管。 |
| 七角色加独立子代理 | 3 项面板测试通过。真实渲染函数搭配测试 DOM 和 RPC，验证模型与强度联动、初审终审分别保存、旧值保留、空目录禁用选择及开关保存。 |
| 派工准入 | 已测要求显式声明、识别角色后补填、无法识别返回当前表、合法显式值保留、非法强度拒绝、系统角色锁定、只读降档、flash 接管、多字段 overwrite 及异常放行。 |
| 回执与脱敏 | 通过实机和隔离测试。回归覆盖旧同名成员、失败创建、错误调用、模型偏差和后续切换。决策日志只保留必要的路由字段和散列关联值。 |
| 原有 M3 能力 | 回归通过。覆盖 Gemini 与 GPT 角色交接、独立复核和异议、Worktree、返修、两阶段回滚、工作区信任与越界拦截。未为验收授权真实外部 Codex 写任务。 |
| 分发和升级 | 13 项分发文件，ZIP 与 bundle 内容一致，SHA-256 校验通过。临时目录运行 ZIP 内 PowerShell 安装脚本，旧版原装规则被移除，自定义规则保留。宿主严格校验无发现，静态规则 0、技能 1、侧车 1、MCP 服务 0。 |

### 最终构建的实机证据

使用隔离用户配置和空白 Git 项目，严格校验唯一启用的插件为龙骑士。`agy models` 过滤后得到 4 个可用原生型号、15 种合法组合。脚本将这份目录填入临时缓存，在计划模式下派出一个只读 Monitor。创建回执和同一子会话首个完成的 `PLANNER_RESPONSE` 同时证明实际型号。最终输出已经脱敏。

```json
{"version":"1.6.1","modelCount":4,"pairs":15,"role":"monitor","requested":"gemini-4-neon-high","routed":"gemini-4-hydrogen-low","actual":"gemini-4-hydrogen-low","status":"verified"}
```

初期探测时 CLI 自报 1.5.16，最终运行自报 1.6.1。本轮未执行宿主升级命令。实机证据限于上述 CLI 路径，其他角色、侧栏动态挂载和桌面端目录读取按隔离测试结论记录。

## 对齐范围与差异

### 主备切换

1. 用户关闭龙骑士或宿主禁用时保持关闭。用户可在龙骑士数据目录的 `settings.json` 用顶层 `enabled` 恢复自身开关。单独关闭 `modules.catRideDragon.enabled` 只影响 M3。
2. 按显式配置目录、安装根目录、客户端数据目录和共享配置目录定位宿主。检查工作区上溯至仓库边界的 `.agents` 和多根工作区。任一有效天工安装启用时静默。旧开关与清单冲突、目录不可读、配置异常等不确定情况也静默，宿主调用放行。
3. 确认天工关闭或未安装，且龙骑士自身启用时恢复。Hook 和 CLI 入口即时重查，侧车约每 1.5 秒检查一次。侧车结合已知工作区和会话记录，最多记住 64 个上下文。初次收到工作区信息前只能依据已有信号判断。关闭窗口后，保留的其他工作区记录可能推迟共享侧栏恢复。
4. 宿主级禁用会停止给插件提供[钩子](https://antigravity.google/docs/plugins/?tab=cli)与[侧车](https://antigravity.google/docs/sidecars/)运行机会，插件无法可靠自行复启。自动让位使用功能静默，保留状态检测。已进入会话的上下文无法撤回，已注册技能可能仍在宿主列表中。

### 模型方案与优先级

配置保存在龙骑士自身 `modules.quotaGuard.modelRouting` 中。已有合法值逐字段优先于默认值，兼容顶层 `modelRouting` 写法，二者同时存在时顶层对应字段优先。缺项用下表补齐。未读取或迁移天工用户的模型偏好。外部执行器使用 `modules.catRideDragon.defaultModel`、`defaultReasoningEffort` 和单独的执行授权。

| 角色 | 字段 | 默认模型与强度 |
| --- | --- | --- |
| L1 攻坚工程师 | `roles.l1Core` | `gemini-4-neon-xhigh` |
| 独立代码复核，核心及终审 | `roles.codeReviewer` | `gemini-4-neon-xhigh` |
| 独立代码初审，L2 及异构 | `roles.lightReviewer` | `gemini-helium-xhigh` |
| 独立视觉审查 | `roles.visualReviewer` | `gemini-4-neon-xhigh` |
| L2 实施工程师 | `roles.l2Worker` | `gemini-4-hydrogen-xhigh` |
| Fixer 替补接管 | `roles.fixer` | `gemini-4-hydrogen-xhigh` |
| Monitor 看门狗，含 narrator | `roles.monitor` | `gemini-4-hydrogen-low` |
| 独立子代理 | `researchSubagentModel` | `gemini-helium-high` |

- 默认开启 `requireExplicitSwarmModel`、`enforceMonitorModel`、`overrideSubagentFlash` 和 `enforceResearchSubagentFlash`。默认关闭 `autoFillModelByRoleName`，与固定版本一致。启用补填且要求声明时，识别出的角色可以补齐漏填值。未知角色漏填会收到最新配表。
- 系统角色锁定优先，创建时改写，切换到其他型号时拒绝。其余合法显式选择保持原值。默认只读类型为 `research`，在缺省或继承时采用固定模型。显式 `flash` 可单独接管。`self` 的 `[delegate]` 委派按 L2 处理。
- `PreInvocation` 按需向协调者下发角色表，在配置变更或上下文压缩后重发。`PreToolUse` 校验派工并传递[参数补丁](https://antigravity.google/docs/hooks/?tab=cli)。补丁若涉及敏感原文则跳过改写。插件运行异常放行，明确违规仅拒绝本次派工。
- 面板使用宿主提供的适用 Gemini 目录，排除不可用项、第三方和编排器。保留短期目录缓存，缺失时面板不提供虚构选项，保留原设置。仅有已知基础型号时使用内置强度表。校验缺少目录时用内置表识别已知非法组合，新型号的显式合法格式交给宿主判断。
- 扩展了中文角色名、L1、L2、worker 和 `create` 别名，并校验独立强度字段与型号的一致性。未迁入天工的额度守卫、蓝图审批、工作流脚本接管或其他业务模块。保留原有只读蓝图锁检查。原生派工不授予外部 Codex 权限。

### 决策与审查

`SwarmRoute` 记录规则、角色、动作、请求和路由模型。`SwarmReceipt` 用同一散列 `trace` 关联实际模型。核对调用、父子关系、项目和时间，匹配时标记 `verified`，发现不同标记 `mismatch`。缺少足够证据时不签发已核验结论。导出不包含任务提示词、路径、原始调用 ID 或成员会话 ID。

独立复核发现同名旧成员、子会话缩小父工作区、侧栏入口未统一检查三类风险。已加回归用例。复现分别使用已结束的同名成员加新请求、多根父会话加单根子会话、切换待命后分别调用 HTTP 和 CDP。

## 验证方法

- `npm run build` 后执行 `npm test`，125 项通过，失败 0，跳过 0。新增测试位于 `test/swarm-{activation,hooks,routing,ui}.test.mjs`。
- `npm run test:routing` 对照独立且干净的 `references/TianGong-v1.10.1` 工作区。脚本校验提交和版本，直接调用上游 `handlePreToolUse`，隔离无关的额度与蓝图门禁。相同配置和输入下的 85 组结果全部一致，覆盖决策、规则、可提取的角色、模型及完整参数补丁。固定样本保存在 `test/fixtures/tiangong-routing.json`，日常回归可离线运行。
- `npm run test:swarm:live` 会消耗真实模型额度。临时配置在结束时清理，需本机 `agy` 可用且有对应型号。
- `node scripts/verify-distribution.mjs --no-release` 检查源目录分发项。另对解压后的独立运行目录执行 `agy plugin validate <临时运行目录> --strict --json`。
- 发布前运行 `npm run build:release` 和 `node scripts/verify-distribution.mjs`，发行包位于 `release/dragon-rider-v0.4.0.zip`。

## Prompt Cache

本轮只在仓库和隔离环境构建及验证，未覆盖已安装插件，现有活跃会话未因本次部署而重算。与旧龙骑士 0.3.0 分发包比较，**正式升级涉及缓存敏感项**。`rules/AGENTS.md` 保留为规则源码，构建进 Hook 后按需注入，从宿主自动加载的静态规则清单移除。升级可能使已有会话下一轮重算前缀。技能数量和 frontmatter 相同，MCP 配置与工具清单未新增或变更。

正式升级应在空闲时通过正常更新渠道进行。覆盖解压可能残留旧的静态规则。随包安装脚本按旧规则 SHA-256 识别原装文件，自定义文件保留并提示，宿主仍可能独立加载这类文件。
