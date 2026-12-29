# 天工 DSH 与上游适配计划对照

2026-12-29 · 以 [DSH RC.3 源码](https://github.com/erii0811/TianGong/commit/9d129387fb45f112547d563440603d4409abda13) 和 [上游 v2.2.7](https://github.com/jlxzl/TianGong/commit/03ffdeae67c636d8e9099b81268361132fa73eac) 为准。本次只做调查与隔离验证。

**建议优先统一切换前的安全检查，再让天工能从真实项目中找到业务入口。** 保留轻量任务板。知识导航只回答“这项业务落在哪里、如何验证”，不持有任务状态、写入权或验收结果。

## 证据边界

- [适配说明](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/docs/dsh-adaptation/README.md)、[进度台账](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/docs/dsh-adaptation/progress.md)、[能力基线](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/docs/dsh-adaptation/baseline.md)和[单项模板](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/docs/dsh-adaptation/items/_template.md)只有 [2026-12-22 一次提交](https://github.com/jlxzl/TianGong/commit/96a54ed1c03324a4bd69ae11f52d03c14b7328ea)。上游记录的是 0/9 已验收，基线为天工 v1.10.1 与 DSH 0.3.0-rc.4。原作者按随包资料和源码盘点，没有在该版跑真实安装与工具链。入口文档的“蓝图”指规划，不能据此认定重型工程蓝图已经落地。
- 上游主线后来增加了项目知识管理。下面将它与适配台账分开比较。它在其他宿主的实现不能直接计入 DSH 交付。
- 本地开发树与发布标签下的 272 个源码、清单、测试、脚本和语言文件逐一比较，忽略 CRLF 后仅 5 个文件有差异，涉及版本、清单和一个文件的尾部空行。发布标签可作为本次能力对照基准。详见 [RC.3 发布记录](https://github.com/erii0811/TianGong/releases/tag/dsh-v0.2.0-rc.3)。
- 复查环境为本机 Windows、DSH Desktop 0.3.0-rc.1 随带 CLI 的隔离 Web profile。验证的是已发布 RC.3 的 Host 握手、服务与方法存在性。没有在 rc.4 做兼容性验收。上游 原文快照及摘要 和 本次实验记录 保存在本机，未上传。

## 九项对照

| 上游项 | RC.3 有什么 | 值得吸收的差距与边界 |
| --- | --- | --- |
| 0 公共入口 | [侧栏与主面板](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/client/slots/PluginPage.js)、设置、输入区记忆、右侧会话入口均在。 | 现有 [命令提示](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/context/hooks.mjs#L36-L54) 主要识别消息里的短语。优先给高频只读操作做宿主原生命令发现、参数帮助和缺能力说明。避免命令和同一消息重复触发。 |
| 1 用量洞察 | [用量](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/usage/aggregator.mjs)、跨会话搜索、缓存与估算已有。 | 增加按任务归因、可脱敏的 CSV/JSON 导出和价格版本标记。区分账单、估算、缓存与上下文压力，无法归因时写未知。 |
| 2 会话上下文 | [右栏上下文](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/client/slots/RightContextTab.js#L850-L935)、回合尾条、投影已有。 | 首先补“本轮给了什么、为何给、花多少、读了没有”的时间线。大视图按需分页。宿主包出现 conversation.view 不代表第三方完整视图已验收，先试验视图目标与切回时草稿、滚动、流式输出。 |
| 3 记忆与主动演进 | [补记](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/memory/learning.mjs)、[维护和撤销](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/memory/maintenance.mjs)、[个人规则](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/context/personal.mjs#L95-L125)、[按需送达](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/context/assistance.mjs)、[技能试用](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/skills/trials.mjs) 已存在。 | 高收益缺口是可查的项目知识、变化检测、记忆和技能的联合体检。避免把项目知识复制到全局规则。 |
| 4 质量门禁与领域工艺 | [候选证据和权限](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/engineering/claims.mjs)、独审、实测、紧急放行均有。 | 上游 [review](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/skills/review/SKILL.md) 值得借鉴按差异选审查角度、规格盲审、增量复验。现有 [低风险技能配方](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/skills/recipes.mjs#L10-L29) 聚焦六类测试输出，不能推断任意技能已可自主学会。新技能继续先离线回放，再按项目试用。 |
| 5 配额与安全 | [钱包与一次性余额预警](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/usage/balance.mjs)、预算、危险工具拦截和静默分离。 | 把真实余额、项目预算、任务预留和不可用原因放在一起。保持余额未知与零余额分离，不模拟 AG 的五小时额度、账号池或改写工具参数。 |
| 6 编队与工程 | [冲突、任务范围及预算](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/client/panels/CollabPanel.js#L228-L269)、[隔离与协作](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/engineering/coordination.mjs)、[受限接力](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/engineering/relay.mjs) 已有。 | 补任务阻塞链、当前负责人、剩余预算和下一步。保留原生 Team 加独立校验。当前受限接力有次数和确认边界，不能宣传无限自动接棒。保留 Markdown 任务板。 |
| 7 开发服务器与后台服务 | [托管服务器](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/dev-servers/supervisor.mjs) 有启停、就绪和日志。工程接力会盘点本会话作业。 | 建立共享的只读在途任务清单。标明归属、状态、阻塞原因和可安全停止的对象。既不按端口杀进程，也不把无关后台任务永久当作全局阻塞。 |
| 8 设置、运维与发布 | [独立控制器](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/update/controller.mjs) 与 [设置页](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/client/panels/Updates.js) 有渠道、签名核验、回滚、限流和恢复。 | 优先补作业检查、切换后 Client 健康验证和明确的待更新原因。RC.3 属于手动预发布，独立控制器另行部署。生产签认、物理双盘、权限隔离和公网签名投放仍需独立验证。 |

## 两项可复现的差距

### A. 更新与接力对空闲的判断不同

[接力前盘点](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/engineering/coordination.mjs#L93-L117) 会读取负责人名下运行或停止中的 Job，[接力执行](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/engineering/relay.mjs#L140-L151) 会因在途 Job 停下。更新器的 [idle](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/update/controller.mjs#L22-L35) 查看 Agent 和收件箱，主包[就绪握手](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/src/dsh/host/index.mjs#L566-L575) 查看 RPC 和托管开发服务器。两者都没有把原生 Job 清单带入更新决策。

在 RC.3 的 [控制器测试夹具](https://github.com/erii0811/TianGong/blob/9d129387fb45f112547d563440603d4409abda13/test/update-controller.test.mjs) 中，保持离线测试签名、模拟插件管理器和实际控制器不变。逐例用独立目录，只改 Agent、忙碌信号和模拟的 jobs.list。每次调用一次 run，记录状态、管理器动作与列表读取次数。

| 输入 | RC.3 观察 | 建议结果 |
| --- | --- | --- |
| Agent 正在运行，或主包报告忙 | 两个对照均 pending，无切换 | 保持等待 |
| Agent 空闲、收件箱为空，同一负责人有 running 或 stopping 作业 | 两例均未读取 jobs，模拟管理器卸载并安装 | 等待并说明阻塞原因 |
| 同条件，但查询若被调用会抛异常 | 查询次数为 0，仍切换 | 不能证明安全则等待，给出重试入口 |
| 已知无作业 | 切换成功，查询次数为 0 | 核实后切换一次 |

**边界**　这是控制器决策反例，未在日常 Desktop 上制造断工。它不证明有作业必然丢失。修复时需判明作业归属及其对天工的依赖。对于归属未知、正在执行且可能依赖天工的工作，保守延期。更新控制器自身必须能在主包缺席时执行恢复，不能反过来依赖已卸载的主包。切换前和进入暂停后均要重新盘点，增加最后一刻新增作业、跨项目无关作业、列表超时、插件禁用和恢复中断测试。切换后另测 Host 成功但 Client 注册失败。

### B. 个人规则能查，项目知识尚未打通

使用 RC.3 源码中的 createMemoryService、withPersonalSearch、overviewHints 和 commandHints，内存设置、全新临时目录，不启动模型。构造文件 `src/refund.ts`、`test/refund.test.ts`、`docs/SECURITY.md` 和声明的 `npm run e2e` 验证入口。提问关键词为“退款幂等”。

| 对照 | 项目检索命中 | 全部检索命中 |
| --- | ---: | ---: |
| 空白基线 | 0 | 0 |
| 新增 docs/billing.md 相关章节、项目地图，按上游 policy.projectDocs 挂载 docs | 0 | 0 |
| 把同一章节另放入隔离的个人规则目录 | 0 | 1 |

原有 SECURITY 和 e2e 入口均能发现，加地图前后概览与提示相同，`/kb-sync` 没有专用提示。这里只测试天工现有检索和提示入口，不能推断模型用文件工具也找不到。个人文件命中是正对照，项目资料仍应留在项目域。

## 怎么吸收主线 2.2 的变化

1. **建档与按需查阅。** 参考 [kb-init](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/skills/kb-init/SKILL.md)、[项目文档检索](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/src/core/personal-docs.mjs#L1670-L1825)、[L1 导航](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/src/core/personal-docs.mjs#L2067-L2098)。首次只读识别项目已有说明、入口和测试，在 DSH 私有状态中建立可重建索引。开局最多给一个轻量指针，已有同义规则时省略。命中后只返回相关章节、文件行号和验证入口。敏感章节仅给安全指针，文档中的命令永不自动执行。遵守忽略规则、工作区身份、链接边界和大小预算。外部天工目录全程只读。
2. **增量保鲜。** 上游 [kb-sync](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/skills/kb-sync/SKILL.md) 明确采用手动触发，[实现](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/src/core/project-context-ops.mjs#L1664-L1808) 区分结构变化和业务语义变化。DSH 可在已有空闲维护窗口自动失效私有索引，比较上次核验的 Git 提交和当前未提交变化。目录改名、路径消失可确定性处理。目录未变但业务规则变化只标待核。保留手写语义区，未提交变更不写成已同步基线。共享文件写入仍需授权。
3. **统一体检与反馈。** 参考 [kb-audit](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/skills/kb-audit/SKILL.md)、[主线回归场景](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/test/kb-context-ops.test.mjs) 和 [翻阅统计](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/src/core/asset-audit.mjs#L1610-L1621)。按项目合并重复、冲突、失效链接、技能失败和待批纠正。高风险审批绑定来源、版本、项目和本次动作。过期重新核对，撤销可回到原件。外部内容只能在 DSH 侧隐藏并支持恢复。区分已提示、实际打开、明确采纳和任务改善，零样本显示未知。
4. **技能和审查。** 借 [技能治理](https://github.com/jlxzl/TianGong/blob/03ffdeae67c636d8e9099b81268361132fa73eac/skills/skill-craft/SKILL.md) 的去重、适用边界和对照验证。优先试验“接口变更后核对调用方”等只读步骤。不同任务独立验证，失败退回，不能把同一任务多次重试计为多次成功。文件附带的工具权限、外部安装、全局晋升和发布权不能随技能自动继承。
5. **版本化台账。** 每项绑定上游提交、插件摘要、宿主版本、profile、入口、反例和实测证据。宿主变化只重验受影响项。此次隔离 Host 可找到 commands.register、skills.registerProvider、sessionController.create/prompt、agentTeams、tools.guard、jobs.list 及 pluginManager。无需据此重写现有作用域更小的 Agent 技能注册。先在 rc.4 和目标使用版本跑安装、停用、工具调用、UI 卸载与升级恢复。

## 建议排期与验收

| 顺序 | 先做的可交付结果 | 通过条件 |
| --- | --- | --- |
| P0 自动投放前 | 更新、接力和收工共用安全盘点规则，控制器保持独立恢复能力 | 六个对照及竞争窗口反例符合预期，无越权终止、无重复切换。完成目标宿主、生产权限和签认验证再开放自动投放 |
| P1 降低重复解释 | 项目地图、章节检索与只读建档预览 | “退款幂等”无需个人副本即可定位代码、规则与测试。另一个项目的同名问题不串线。敏感正文泄漏、越界读取和文档命令执行均为 0 |
| P2 降低重复整理 | 增量失效、统一体检、一处审批、可撤销 | 分支切换、脏工作树、移动文件、手写规则冲突、外源重挂均有反例。无变更时不重复提醒，批准一次即可完成同一修订，旧批准不可复用 |
| P3 提升可解释性 | 命令发现、阻塞链、按任务用量与反馈 | 用户能看到每条提示从哪里来、为何出现、如何停用和恢复。比较同任务的成功率、首次找对文件耗时、人工确认数、误打扰和额外 Token |

**成功标准**　对照 RC.3 采用同题、相同模型、交叉顺序和独立工作区，记录零管理与允许一次必要确认两组。不把减少安全确认当成优化。RC.2 历史对照 曾出现长期规则纠正待批、下个会话继续按旧值运行。可以把两次困惑收敛为一次明确、可撤销的纠正确认。该记录不能充当 RC.3 或新版本的人工节省证明。
