# 上游功能继承矩阵

2026-12-27 补充了 [v2.1.2 对照与验证边界](EVOLUTION.md)。本表保留原 106 个编号与旧快照路径供历史复验使用。逐行反例依据见[用量及服务](evo-U.md)、[记忆及工程](evo-A.md)、[守卫及平台](evo-Q.md)。新增行为单独编号，避免将已退役的上游模块当作当前接口。

逐项门禁见[106 项验收依据](ACCEPTANCE-106.md)，早期证据见[第二至四阶段](PHASES-2-4.md)，当前边界见[第五至七阶段](PHASES-5-7.md)。

基准为 [jlxzl/TianGong 的 v1.10.1 快照](https://github.com/jlxzl/TianGong/tree/96a54ed1c03324a4bd69ae11f52d03c14b7328ea)。2026-12-23 重新比对 main 和隔离的裸仓库。当前复用源码仍固定在 `a0df6c9e2f495963f27ad99bb4b8b9146ef930fb`，与目标 `96a54ed1c03324a4bd69ae11f52d03c14b7328ea` 相隔 31 次提交。差异为新增 91 个文件，修改 141 个文件，共增加 50692 行、移除 4664 行。包脚本新增多目标构建、分层测试与其他宿主安装，依赖段无变化。未运行上游程序。

## 核查边界

- 对照 [蓝图](https://github.com/jlxzl/TianGong/blob/96a54ed1c03324a4bd69ae11f52d03c14b7328ea/docs/dsh-adaptation/README.md)、[基线](https://github.com/jlxzl/TianGong/blob/96a54ed1c03324a4bd69ae11f52d03c14b7328ea/docs/dsh-adaptation/baseline.md)、[台账](https://github.com/jlxzl/TianGong/blob/96a54ed1c03324a4bd69ae11f52d03c14b7328ea/docs/dsh-adaptation/progress.md)。上游基线描述 rc.4 和其本机 98 项未提交改动，台账 0/9。这里只有公开提交可复核。本机实际为 rc.1，不能推断 rc.4 兼容。
- 对照入口清单、规则、技能、脚本、UI、配置、生命周期、变更记录及测试目录。上游 560 个文件中 src 226 个、test 263 个。盘点文件与行为分别核验，未运行 263 个上游测试文件。MCP 的 5 个 memory 与 5 个 dev_server 工具采用 DSH 同名工具。其他 CLI 能力按下表映射，未嵌入 MCP 服务、Sidecar 或宿主私有接口。
- 变更依据包括 6fb7d82 的跨会话接班、e3a14ed 的实际提交范围、4d20395 的分级验收、2487060 的演进与便携、c47b615 的增量审查、30407b0 的接力收敛、8eeb99c 的测试治理、e671d8f 的跨项目回执与 d090eb2 的分片修正。96a54ed 增加 DSH 蓝图。现有白名单 14 个文件中 11 个与该快照相同，error-fingerprint、tiangong-home、workspace-key 有差异。沿用已核验旧版，由 DSH 层适配新行为。
- 原台账 0、8 对应 P，1、2 对应 U，3 对应 M，4、5 对应 Q，6 对应 A，7 对应 D。X 重新评估原先排除项。106 行是本分支按可观察行为拆分的验收单元，不代表上游函数总数。
- 每一行沿用小节的宿主接口、开销、安全边界及回归方法。实现路径从 src/dsh 起算，省略扩展名。上游路径均相对该快照。实机表示至少验证了该路径的核心正例，其他分支以专项测试为准。实录指匿名汇总的本机只读日志回放。契约为单元或集成夹具。替代、受限、后续和可选均不能作全量等价声明。

## 用量、上下文、缓存与预算

sessionProjections、sessionProjectionCache 和 sessionQuery 负责事实及检索，价格表独立。聚合扫描摘要随会话数线性增长，文件退路仍需 stat。成本估算、缺失数据和账户隔离是主要风险。升级时复跑 m2-usage、phase2-time、phase3-native、w2-search-balance 与实录对账。

| ID | 上游依据 | DSH 实现或承接位置 | 证据或处理 | 使用场景、最小判据与差距 |
| --- | --- | --- | --- | --- |
| U01 | `src/core/session-detail.mjs` | `usage/projection` | 契约 | 纳秒与毫秒不混加，按请求计算首输出与解码时间 |
| U02 | `src/core/context-ledger.mjs` | `usage/projection` | 实录 | 按调用配对，轮尾悬停显示累计与去重时长，旧记录或缺失区间标为不完整 |
| U03 | `src/core/insights-contract.mjs` | `usage/aggregator` | 实机 | 在 7 天范围查看合成用量，合计 15150 Token |
| U04 | `src/ui/insights-overview.ts` | `client/panels/UsageTab` | 实机 | 打开用量页查看热力图和最近会话 |
| U05 | `src/core/pricing-store.mjs` | `usage/pricing` | 契约 | 未配置价格不伪造费用，本地设置计价后再估算 |
| U06 | `src/core/cache-monitor.mjs` | `usage/native-cache` | 契约 | 热读复用原生投影，单条变化只重读必要检查点 |
| U07 | `src/core/host-cache-state.mjs` | `usage/aggregator` | 替代 | 区分缓存读取和输入，缺宿主逐前缀数据时不臆测命中原因 |
| U08 | `src/core/models.mjs` | `client/slots/RightContextTab` | 契约 | 对照当前和待切换模型，分别显示推理档位 |
| U09 | `src/ui/session-context-view.ts` | `client/slots/RightContextTab` | 契约 | 右栏显示上下文分配，缺失上报不推算精确明细 |
| U10 | `src/ui/context-timeline-viz.ts` | `client/slots` | 替代 | 逐轮核对行内用量，原时间轴和树图合并为构成与轮次 |
| U11 | `src/core/session-search-fts.mjs` | `usage/search` | 实机 | 输入已知片段命中原生索引，关闭时说明不可搜索 |
| U12 | `src/core/search-cache-maintenance.mjs` | `usage/search` | 替代 | 索引维护交还宿主，不建立第二份全文库 |
| U13 | `src/core/quota-sampler.mjs` | `usage/balance` | 替代 | 用账户余额替代 AG 五小时窗口，空账户显示不可用 |
| U14 | `src/core/quota-store.mjs` | `usage/balance` | 契约 | 低于阈值同币种只提醒一次，换服务、登出或原生账号变更后旧响应不得交付 |
| U15 | `src/ui/session-fleet-view.ts` | `usage/aggregator` | 替代 | 模型与档位筛选合并到会话列表，打开失败保留当前面板并提示 |
| U16 | `src/core/session-fold-worker.mjs` | `usage/aggregator` | 实录 | 旧版本投影标记估算，缺数据会话单列，不重放完整历史 |

## 长期记忆、即时提醒与演进

以 tools、systemPrompt、原生存储和本地 Markdown 实现。白名单复用格式、规则、隐私和演进时效。扫描只在读面板或确有候选时进行，提案每工作区至多 100 条和 2 MiB。版本冲突、隐私与误撤销用 m1-memory、w1-memory-delivery、phase3-memory 和 phase4-memory 回归。

| ID | 上游依据 | DSH 实现或承接位置 | 证据或处理 | 使用场景、最小判据与差距 |
| --- | --- | --- | --- | --- |
| M01 | `src/core/memory-service.mjs` | `memory/tools` | 实机 | 项目和全局范围分离，保存后能检索和删除 |
| M02 | `src/core/memory-files.mjs` | `memory/markdown-repo` | 契约 | 更新时校验正文版本，冲突不覆盖 |
| M03 | `src/core/external-sources.mjs` | `memory/legacy-source` | 契约 | 旧目录只读，未开启不主动探测 |
| M04 | `src/core/memory-delivery-format.mjs` | `memory/injection` | 契约 | 首轮按任务提取索引，同会话冻结以保护缓存 |
| M05 | `src/core/reminder-engine.mjs` | `memory/reminders` | 实录 | 按错误、路径和关键词提醒，空库无正文读取，非空命中只枚举一次并定向复查 |
| M06 | `src/core/memory-intent.mjs` | `memory/reminders` | 契约 | 只读问题不弹仅写入规则，写入后恢复 |
| M07 | `src/core/memory-attribution.mjs` | `memory/review` | 契约 | 列出来源、提醒次数与最近时间，命中不代表采纳 |
| M08 | `src/core/memory-health.mjs` | `memory/review` | 契约 | 按时效、重复和长期无命中提示人工检查 |
| M09 | `src/core/engineering-experience.mjs` | `client/panels/WorkbenchTab` | 实机 | 从已验收任务提取经验，经宿主核对任务与回执，送审后显示两者编号 |
| M10 | `src/core/memory-correction.mjs` | `memory/review` | 契约 | 选择纠错时绑定旧版本，审批前正文变化需重审 |
| M11 | `src/core/inbox-file-approval.mjs` | `memory/proposals` | 实机 | 提案等待明确批准，驳回后正文不变 |
| M12 | `src/core/correction-journal.mjs` | `memory/review` | 实机 | 撤销只改回所批版本，中断记录禁止盲重放 |
| M13 | `src/core/evolution-policy.mjs` | `memory/review` | 替代 | 主动演进合并到健康候选、纠错与有来源经验，未自动改变规则 |
| M14 | `src/core/evolution-scheduler.mjs` | `memory/review` | 替代 | 打开评审页按需计算，不在空闲后台扫描或调用模型 |
| M15 | `src/core/evolution-feedback.mjs` | `memory/proposals` | 替代 | 采纳、驳回、撤销留存本地，尚无跨任务效果因果校准 |
| M16 | `src/core/repo-memory-sync.mjs` | `memory/paths` | 受限 | 共用工作树归属键，无跨仓库自动写回，需单独授权来源与冲突策略 |

## 工作台、团队与恢复

暂存候选绑定原生工具终态，按需读取 agentTeams、jobs 和 subagents。快照上限 16 MiB，单文件上限 4 MiB。未取得工作区归属或真实成功摘要不放行。协作记录只关联原生任务和子会话。相同编号修改目标后不复用旧指派，暂停项先接管或取消。升级时复跑 phase4-engineering、phase5-coordination 与 validate-host 的标准预设测试。多人调度需要另行测算干预次数和重试成本。

| ID | 上游依据 | DSH 实现或承接位置 | 证据或处理 | 使用场景、最小判据与差距 |
| --- | --- | --- | --- | --- |
| A01 | `src/core/blueprint.mjs` | `engineering/service` | 实机 | 显式取证更新版本，重启回读，进度另存可选 Markdown |
| A02 | `src/core/blueprint-graph.mjs` | `engineering/scopes` | 契约 | 旧任务依赖缺失、环和重复编号拒绝恢复 |
| A03 | `src/core/blueprint-snapshot.mjs` | `engineering/evidence` | 契约 | 文件改变后关联任务过期，独立任务仍有效 |
| A04 | `src/core/blueprint-acceptance.mjs` | `engineering/service` | 实机 | 观察真实测试终态后还要人工确认，没有回执禁止验收 |
| A05 | `src/core/blueprint-evidence.mjs` | `engineering/ledger` | 契约 | 拒绝被改写的本地记录，旧版本不能覆盖新候选 |
| A06 | `src/core/blueprint-review-reads.mjs` | `engineering/evidence` | 替代 | 列出变更与未变文件，尚未证明审查员实际阅读了差异 |
| A07 | `src/core/blueprint-degrade.mjs` | `engineering/evidence` | 替代 | 文件过大、缺失、符号链接无有效证据，要求缩小范围 |
| A08 | `src/core/test-receipts.mjs` | `engineering/observers` | 实机 | 真实前台运行显式 Node 入口，宿主成功摘要与文件指纹同时满足 |
| A09 | `src/core/test-results.mjs` | `engineering/observers` | 契约 | 排除失败、取消、后台、截断和 Node 空文件的文件级兜底通过 |
| A10 | `src/core/test-tiers.mjs` | `engineering/evidence` | 替代 | 复用限当前工作区当前快照 24 小时，未开放跨项目证明 |
| A11 | `src/core/verification-scope.mjs` | `engineering/evidence` | 契约 | 测试入口、支持的根配置、依赖清单与前置任务改变时撤销对应验收 |
| A12 | `src/core/verification-tasks.mjs` | `engineering/service` | 契约 | 旧尝试不得覆盖新回执，验收必须带当前回执编号，重跑须再确认 |
| A13 | `src/core/engineering-recovery.mjs` | `engineering/ledger` | 实机 | 计划按工作区恢复，无自动重派或重启外部服务 |
| A14 | `src/core/fleet-view.mjs` | `engineering/observers` | 契约 | 只列同工作区原生 Team 任务，未安装不构造虚拟团队 |
| A15 | `src/modules/quota-guard/engineering-ownership.mjs` | `engineering/evidence` | 替代 | 提示无先后依赖的文件职责交叉，允许依赖重用，不强制跨代理写锁 |
| A16 | `src/core/engineering-policy.mjs` | `client/panels/CollabPanel` | 实机 | 辅助、编排、自主三种模式及按收益切换，展开面板后保存并重读模式；启动批次需明确确认 |
| A17 | `src/core/engineering-runtime.mjs` | `engineering/coordination` | 实机 | 同根 Team 派单、限定工具及文件、暂停与重新分配，检查实际读取和关闭；预算在上报时停止 |
| A18 | `src/core/models.mjs` | `engineering/schedule` | 契约 | 仅允许宿主提供的模型路由和档位，手动覆盖受可用性及预算约束。实机为单离线路由，价格仅估算 |
| A19 | `src/core/relay-transfer.mjs` | `engineering/coordination` | 实机 | 持久化检查点，暂停后换子会话接手同一任务，恢复已验收任务；不明终态阻止重发 |
| A20 | `src/core/engineering-review.mjs` | `engineering/inspection` | 契约 | 复核切片去重和前置传递，变更使回执失效；失败历史阻止自动重派，重测后再确认 |
| A21 | `src/core/engineering-metrics.mjs` | `engineering/schedule` | 契约 | 用同任务、角色和配置的对照计算净收益，缺证不自动选派。未证明真实模型费用和工程净收益 |
| A22 | `src/core/context-ledger.mjs` | `engineering/inspection` | 替代 | 为新子会话按需构建有界复核摘要，预算耗尽退回人工；不自动压缩或替换用户主会话 |

## 工程质量与安全

tools/pre-execute 只收紧决定。execute、post-execute 与 result 按调用对象关联。静默独立于危险操作保护。Git 扫描只读，按文件总量付费，单文件大于 1 MiB 不读。Git 不可用、路径文件参数、复杂 shell 环境变化和无法解析的脚本不能保证全覆盖。升级时复跑 w2-safety-guards、phase4-safety、phase4-host 与 m5-foundation。

| ID | 上游依据 | DSH 实现或承接位置 | 证据或处理 | 使用场景、最小判据与差距 |
| --- | --- | --- | --- | --- |
| Q01 | `src/modules/quota-guard/safety-fence.mjs` | `guards/safety-guard` | 契约 | 识别破坏性目录操作并拒绝，优先级不低于宿主决定 |
| Q02 | `src/core/privacy-redact.mjs` | `guards/safety-guard` | 实机 | 只触发宿主策略判断，读取凭据文件的请求被拒绝 |
| Q03 | `src/core/secret-scan.mjs` | `guards/safety-guard` | 契约 | 危险 SQL 被拒绝，审计内容不回显凭据 |
| Q04 | `src/modules/quota-guard/escape-hatch.mjs` | `guards/escape-hatch` | 契约 | 块引用、通知、示例、图片与旧消息不能授权 |
| Q05 | `src/core/command-guard-permit.mjs` | `guards/session-input` | 契约 | 危险 Git 默认同轮先询问，超限拒绝 |
| Q06 | `src/modules/quota-guard/command-retry.mjs` | `guards/command-retry` | 实录 | 重复诊断给出简短纠偏，定时唤醒不重置 |
| Q07 | `src/core/daily-review-stats.mjs` | `guards/session-input` | 契约 | 按源码变化统计行数与文件，文档和测试排除 |
| Q08 | `src/core/daily-review-evidence.mjs` | `guards/daily-review` | 契约 | 达阈值后提示独立复核，启动消息或过时结果不算完成 |
| Q09 | `src/modules/quota-guard/daily-review-guard.mjs` | `guards/safety-guard` | 契约 | 提交时检查独立复核，文本、静默与重复询问不能豁免欠审 |
| Q10 | `src/core/repo-hygiene-audit.mjs` | `guards/repo-hygiene` | 契约 | 使用真实暂存版本，指定路径和全量跟踪模式检查正确来源 |
| Q11 | `src/modules/quota-guard/repo-hygiene-guard.mjs` | `guards/repo-hygiene` | 契约 | 检查个人路径、BOM、双向控制字符、规则大小与失效链接 |
| Q12 | `src/core/project-policy.mjs` | `guards/repo-hygiene` | 替代 | 自定义规则用有界字面量，未执行项目脚本或自定义正则 |
| Q13 | `src/modules/quota-guard/live-verification-guard.mjs` | `guards/verification` | 契约 | 分级识别测试、服务就绪与浏览器通过，失败或过时无效 |
| Q14 | `src/core/verification-diagnostic.mjs` | `guards/verification` | 替代 | 构建成功后提醒核对入口和披露缺口，未强制续跑模型 |
| Q15 | `src/modules/quota-guard/stop.mjs` | `guards/verification` | 替代 | 触发审查阈值后记录回合欠项，不强制续跑或授予验收 |
| Q16 | `src/core/audit-display.mjs` | `guards/audit-store` | 实机 | 审计保留至多 200 条，可按动作筛选和确认清空 |
| Q17 | `src/core/settings.mjs` | `client/panels/WorkbenchTab` | 实机 | 临时静默一小时和恢复只影响提示，硬拒绝和独立审查保留 |
| Q18 | `src/modules/quota-guard/on-demand-inject.mjs` | `guards/verification` | 实机 | 标准预设组装工程提示，关闭相关设置后停止生成 |
| Q19 | `src/modules/quota-guard/test-craft-guard.mjs` | `engineering/observers` | 替代 | 通过可验证的测试摘要与回执约束交付，未覆盖领域规则库 |
| Q20 | `src/core/ui-static-audit.mjs` | `client/styles` | 替代 | 限定样式范围并检查真实截图和控制台，未提供任意外部 UI 的审计 CLI |

## 本地服务与后台作业

通过 Cordis tools、原生 jobs 观察器、服务管理器和受保护的 RPC。启动后才产生子进程，日志环有界。重点风险是误关其他进程、配置泄露与错误就绪判定。复跑 w3-dev-servers-core、w3-dev-servers-rpc 和 w3-client-dev-servers。

| ID | 上游依据 | DSH 实现或承接位置 | 证据或处理 | 使用场景、最小判据与差距 |
| --- | --- | --- | --- | --- |
| D01 | `src/modules/dev-servers/config.mjs` | `dev-servers/config` | 契约 | 只写本工作区启动配置，旧配置只读 |
| D02 | `src/modules/dev-servers/detector.mjs` | `dev-servers/detector` | 契约 | 脚本候选仅预览，采纳后才持久化 |
| D03 | `src/modules/dev-servers/supervisor.mjs` | `dev-servers/supervisor` | 契约 | 首次启动、再次启动和刷新区分运行与就绪，健康端点失败撤销就绪，关闭仅清理托管进程 |
| D04 | `src/modules/dev-servers/ports.mjs` | `dev-servers/ports` | 契约 | 端口冲突可见，不擅自结束占用者 |
| D05 | `src/modules/dev-servers/credentials.mjs` | `dev-servers/config` | 契约 | 临时环境不落盘，拒绝把密钥写入配置 |
| D06 | `src/modules/dev-servers/log-buffer.mjs` | `dev-servers/log-buffer` | 契约 | 按需查看尾部日志，敏感字段脱敏 |
| D07 | `src/mcp/server.mjs` | `dev-servers/tools` | 契约 | 注册列表、配置、启动、停止与日志五个原生工具 |
| D08 | `src/modules/dev-servers/supervisor.mjs` | `client/panels/DevServersTab` | 契约 | 面板预览与采纳，显示探测结果、操作和日志，运行中不得改写启动配置 |
| D09 | `src/core/runtime-overview.mjs` | `engineering/observers` | 契约 | 后台作业仅展示所属会话及同工作区状态 |
| D10 | `src/core/external-delivery-state.mjs` | `engineering/observers` | 替代 | 不接管宿主进程，后台启动不签发成功回执 |

## 设置、诊断与维护

使用原生 connection、storageDomain 和 React 槽位。存储迁移仅在需要时执行，插件关闭后同步注销再等待写队列。升级复跑 m0、phase2-store、phase2-contracts 与 verify:package，核对迁移源、生命周期、双语言键和打包依赖。

| ID | 上游依据 | DSH 实现或承接位置 | 证据或处理 | 使用场景、最小判据与差距 |
| --- | --- | --- | --- | --- |
| P01 | `src/core/settings.mjs` | `client/panels/SettingsSection` | 契约 | 价格、提醒和审查阈值保留用户值，非法值拒绝 |
| P02 | `src/core/migration-status.mjs` | `config/store` | 契约 | 旧 JSON 顺序迁移，冲突时保留只读原件 |
| P03 | `src/core/checked-json.mjs` | `config/store` | 契约 | 损坏状态不静默重建，读取失败不得覆盖 |
| P04 | `src/core/runtime-overview.mjs` | `host` | 实机 | 探针显示版本、原生存储和服务存在性 |
| P05 | `src/core/host-privacy.mjs` | `rpc/carrier` | 契约 | 管理请求校验环回 Host 和 Origin |
| P06 | `src/ui/app.ts` | `client/index` | 实机 | 侧栏进入七个页签，卸载样式和挂载点另以生命周期测试验证 |
| P07 | `src/core/number-format.mjs` | `client/i18n` | 契约 | 中英文字典键集合一致，数值使用等宽数字 |
| P08 | `src/core/backup-integrity.mjs` | `config/store` | 替代 | 保留迁移前文件，未提供一键跨宿主恢复 |
| P09 | `src/core/updater.mjs` | `host` | 受限 | 更新由宿主插件管理触发，无自动热更或通用系统通知保证 |
| P10 | `src/core/release-package.mjs` | `scripts/verify-package` | 契约 | 包清单与加载器核验，无重复 DSH 运行依赖 |

## 其他宿主与可选能力

本分支不给禁用项分配进程、网络、缓存、提示和运行时依赖。复核条件包括独立启用、凭据边界、开销预算和可验证清理。图像与三维工具的价值是产出媒体，供应商接入的价值是增加模型选择，均需持续跟进外部协议、账单和数据出境风险。代码图的价值是跨文件定位，索引体积和用户代码外发需另评估。异宿主安装与自动更新留在各自宿主维护。

| ID | 上游依据 | DSH 实现或承接位置 | 证据或处理 | 使用场景、最小判据与差距 |
| --- | --- | --- | --- | --- |
| X01 | `skills/flow-image/SKILL.md` | `engineering/resources` | 可选 | 按本地会话查看图像工具可见性，实际生成依赖外部服务及授权 |
| X02 | `skills/sculta-3d/SKILL.md` | `engineering/resources` | 可选 | 检查三维工具可见性，未安装引擎时不发起请求 |
| X03 | `src/core/host-byok.mjs` | `engineering/coordination` | 可选 | 列出宿主供应商数量与许可的派发路由，不存密钥。未实测计费服务 |
| X04 | `src/core/claude-source.mjs` | `memory/legacy-source` | 受限 | 跨宿主历史导入需独立格式与许可，只保留只读旧记忆 |
| X05 | `src/adapters/codex-desktop/hook-entry.mjs` | `guards/verification` | 替代 | 携带工程约定，跳过其他宿主的钩子加载 |
| X06 | `src/adapters/claude-desktop/hook-entry.mjs` | `guards/verification` | 替代 | 使用 Cordis 事件，不向其他桌面程序写配置 |
| X07 | `src/sidecar/cdp-bridge.mjs` | `client/index` | 替代 | 只通过槽位渲染，禁用即卸载，无浏览器注入 |
| X08 | `src/core/antigravity-db.mjs` | `usage/native-cache` | 替代 | 由 DSH 日志投影和查询提供数据，不读取 AG 数据库 |
| X09 | `src/core/skill-library.mjs` | `无` | 受限 | 技能管理交还宿主，第三方安装需要来源和版本许可 |
| X10 | `src/core/data-relocation.mjs` | `config/store` | 受限 | 使用 DSH 自有根目录，未启用跨宿主整库搬移 |
| X11 | `src/core/codegraph-detect.mjs` | `engineering/inspection` | 替代 | 按需查看候选局部依赖图，按显式 JS/TS 相对引用计算，无常驻索引 |
| X12 | `src/core/resident-rules.mjs` | `guards/verification` | 替代 | 常驻规则收敛为可关闭提示，不自动改写项目规则文件 |

## 下一次跟进

1. 在隔离目录核对远端 HEAD 和版本，用只读裸仓库运行 `node scripts/check-inheritance.mjs <裸仓库路径> <候选完整提交>`。输入只能是已获取的提交，脚本不联网、不更新引用、不执行外来代码。未指定候选时核验矩阵对应的固定快照。
2. 将新增、修改、删除分配给上述行为，比较 MCP、提示、规则、存储版本、依赖、宿主槽位和验收判据。新增无归属功能必须补行。上游源码变化与 DSH 用户行为变化分别记录。
3. 核对 REUSE 的哈希与依赖闭包。先在新宿主隔离档验证已有替代是否能删除，再补最小回归。出现存储变化时用副本演练迁移、受损只读与回滚。经审核再更新复用基准和台账。无常驻检测服务。
