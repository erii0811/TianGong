# 行为差距与设计依据

[评审入口](README.md) · [实测与复现](EXPERIMENTS.md) · [源码核对](ARCHITECTURE.md)

## 先回答用户会遇到的问题

工作改到一半，甲说“审过了”，乙接班。乙能否确认甲看过哪些改动、测试覆盖哪个版本、旧会话还能否写？这是七项能力共同要解决的问题。现有 DSH 已经能做同根分工、测试取证和记忆审批。缺口集中在跨入口判断、身份换代、崩溃后的证据延续。原始设计规划、历史验收、这一版实测分别对待。

| 比较对象 | 固定点与使用方法 |
| --- | --- |
| 当前 DSH | [包](../../package.json) 0.2.0-alpha.1，dsh 分支 `64f1349aa5c4f395a39c4877361342ec64ada93f`。先读 [原生计划](../PLAN-dsh.md)、[先期调查](../p0-findings.md)、[复用账本](../REUSE.md)。早期规划不能替代当前代码和实验 |
| 白名单 | `a0df6c9e2f495963f27ad99bb4b8b9146ef930fb`，14 个文件保持冻结。对照新版本时 error-fingerprint、tiangong-home、workspace-key 有差异，本轮没有同步 |
| 原行为矩阵 | [继承](../INHERITANCE.md)、[回归](../ACCEPTANCE-106.md)和[资源展示](../../src/dsh/engineering/resources.mjs)沿用 v1.10.1 `96a54ed1c03324a4bd69ae11f52d03c14b7328ea`。200 个具名通过用例支撑 106 行，含受限和替代方案 |
| 本次参照 | [上游 v1.12.0](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/README.md)，[变更记录](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/CHANGELOG.md)，固定 `5c34ffcd25d0c421faaae6cb16c7a2212faa1929`。离线比较相隔 3 个提交，新增 7、修改 38 个文件。16 行直接相关，45 行依赖相关，详见 [changedRows](evidence/baseline.json)。61 行是复核范围，不折算功能缺失率。上游[另一个 DSH 适配进度](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/docs/dsh-adaptation/progress.md)不代表本仓库 |
| 宿主 | Windows DSH Desktop 0.3.0-rc.1，宿主 Node 24.22.3。当前声明兼容区间内的其他构建需重新探测。上游仅静态核对，没有运行其程序或将其机制移植进 DSH |

## 七项行为矩阵

“实测”限于 [E01–E09](EXPERIMENTS.md) 明列的条件。“源码”只说明存在某条路径。“规程”说明上游建议怎么做。目标列是拟新增的验收条件。F 编号见[故障表](FAULT-INJECTION.md)。

| 用户动作 | 上游参考与事实强度 | DSH 当前行为和反证 | 拟达到的行为及边界 |
| --- | --- | --- | --- |
| ① 工具调用 | [安全围栏](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/src/modules/quota-guard/safety-fence.mjs)按调用和当前消息判断 | [执行前守卫](../../src/dsh/guards/safety-guard.mjs)保留宿主否决。E03 模拟发现标记同轮可复用 | 所有受管工具经过同一策略，保留严格拒绝、取消与用户确认，最终执行前核代次。F05、F12 |
| ① 提交卫生 | [实现](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/src/modules/quota-guard/repo-hygiene-guard.mjs)和[用例](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/test/repo-hygiene-audit.test.mjs)推断同链添加、路径与空集 | [现有取样](../../src/dsh/guards/repo-hygiene.mjs)读暂存对象、识别部分路径。E03 空集误拦、混合命令漏拦 | 精确区分空、已知、未知，混合命令先拆分，不能证明就不签发，保留重复危险的持续拒绝。F01、F02 |
| ① 无提交收尾及入口验证 | [正常收尾](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/src/modules/quota-guard/stop.mjs)、[实机要求](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/src/modules/quota-guard/live-verification-guard.mjs)有上限 | [验证监听](../../src/dsh/guards/verification.mjs)以工具事件提醒。[工程观察器](../../src/dsh/engineering/observers.mjs)能抓前台测试。E05 证实一路成功 | 提醒可终止，缺证持续可见。构建、测试、真实入口、业务验收分开，禁止伪造停止权。F03、F07 |
| ② 主动提炼 | [调度条件](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/src/core/evolution-scheduler.mjs)、[提炼规程](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/skills/evolve/SKILL.md)、[反馈](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/src/core/evolution-feedback.mjs) | [提醒](../../src/dsh/memory/reminders.mjs)已有错误、路径和关键词，E08 显示千条冷读成本 | 可取消的后台窗口生成项目提案，跨项目仅用批准的抽象摘要。F15、F16 |
| ② 记忆维护 | [操作结果](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/src/core/memory-outcome.mjs)、[复审](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/src/core/memory-review.mjs) | [评审](../../src/dsh/memory/review.mjs)可查重复过期、审批撤销、引用工程。E05 有 UI 证据。审批时来源仍有效须另核 | 分开送达、采纳、结果、复发，审批和撤销双向核对版本。规则变更单批。F15、F16 |
| ③ 编队派工 | [蓝图取证](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/src/core/blueprint-evidence.mjs)、[验收协议](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/docs/engineering-acceptance.md)区分角色与真实派工 | [调度](../../src/dsh/engineering/schedule.mjs)与[协调](../../src/dsh/engineering/coordination.mjs)已有依赖、选批确认、托管子任务守卫。E05 仅一条离线路由 | 一工程一调度代次，检查实际来源、读写交集、独占资源、在途预留，独立项能自动补位。F08–F10 |
| ④ 个人技能 | [技能库](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/src/core/skill-library.mjs)维护来源、差异、清单及冲突 | [X09](../INHERITANCE.md)委托宿主，[插件入口](../../src/dsh/host/index.mjs)未建个人版本库。DSH 注册碰撞可能无效果，见架构核对 | 先列实际生效项，再以自有命名空间发布审批版本。保留共同祖先，冲突暂停。F17 |
| ⑤ 原地暂停与续跑 | [暂停规程](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/skills/pause/SKILL.md)、[恢复规程](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/skills/resume/SKILL.md)保留主会话 | [现有暂停](../../src/dsh/engineering/coordination.mjs)保留任务，换子会话。E05 同任务重新指派成功 | 保留工程和根身份，冻结新写，逐项核对变动与资源。根丢失时转人工交接。F11 |
| ⑥ 跨阶段接力 | [规程](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/skills/relay/SKILL.md)、[转移记录](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/src/core/relay-transfer.mjs)要求后继确认 | [账本](../../src/dsh/engineering/ledger.mjs)及蓝图能持久化任务和回执，E06 中断保守处理。缺少跨根独占权变更 | 同根推进优先，授权后才跨根。旧根在移交前冻结，丢应答查同一单，切换后代次失效。F12、F13 |
| ⑥ 安全收工 | [交接规程](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/skills/handoff/SKILL.md)盘点成员、后台与修改 | 已有插件清理、任务查询和项目面板。没有工程级清点后再封存的证据 | 新派工和接力归零，确认在途结果，保留未知项、下一步和托管进程清单。F14、F18 |
| ⑦ 统一审查 | [审查规程](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/skills/review/SKILL.md)、[覆盖证据](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/src/core/daily-review-evidence.mjs)、[触发器](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/src/modules/quota-guard/daily-review-guard.mjs) | [日常触发](../../src/dsh/guards/daily-review.mjs)已有 3 文件或 60 行阈值。[追踪](../../src/dsh/guards/session-input.mjs)依据完成信号设 reviewed。E03 两次询问后放行 | 手动、日常、工程及设计稿用同一声明，各自有必读集与独立性。局部修订只复核受影响闭包。F03、F04、F06 |
| ⑦ 静默及放行 | [跳过标记说明](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/README.md)及[围栏测试](https://github.com/jlxzl/TianGong/blob/5c34ffcd25d0c421faaae6cb16c7a2212faa1929/test/safety-fence.test.mjs)不能证明逐调用消耗 | [标记识别](../../src/dsh/guards/escape-hatch.mjs)与[审计](../../src/dsh/guards/audit-store.mjs)已有入口。E03 在注入全局静默状态时结果改变 | 静默仅压通知。仅允许列明的软规则经用户明确放行一次。审计依赖不可用即不发。F02、F05 |

## 把原话变成可要求的行为

| 原话 | 专业术语与一手或技术参考 | 白话与可增加的要求 |
| --- | --- | --- |
| 门禁 | [策略执行点 PEP](https://www.keycloak.org/docs/latest/authorization_services/index.html) | 哪儿能挡住动作就在哪儿执行相同判断。列出只提醒、真能拦、完全看不见的入口 |
| 证明声明 | [证明声明 Attestation](https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md) | 指明谁对哪个版本证明什么。回执缺对象摘要或范围不得计入验收 |
| 独立审查 | [职责分离](https://csrc.nist.gov/glossary/term/separation_of_duty) | 写过该对象的人不能给自己批。角色改名和换会话都不能洗掉贡献记录 |
| 审后增量复核 | [过期批准失效](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) | 旧批准跟着旧内容。要求显式计算变更块和依赖闭包，解释每条保留理由 |
| 临时放行 | [紧急破例 Break-glass](https://docs.cloud.google.com/binary-authorization/docs/using-breakglass) | 明确谁因何跳过哪条可例外规则，使用一次就作废。每次复盘风险 |
| 持续运行 | [状态机](https://docs.aws.amazon.com/step-functions/latest/dg/concepts-statemachines.html) | 规定什么条件下能走到下一步。要求每条转换有失败和重试出口 |
| 原地暂停 | [检查点](https://docs.langchain.com/oss/python/langgraph/persistence) | 记录业务断点与待核项，重启后对账，不承诺冻结内存 |
| 响应丢失 | [幂等键](https://docs.stripe.com/api/idempotent_requests) | 同一请求重发查同一结果，更改参数沿用旧编号拒绝 |
| 旧负责人失效 | [隔离令牌 Fencing token](https://docs.hazelcast.com/hazelcast/5.5/data-structures/fencedlock) | 每次换负责人提升代次，真正执行写入的一端也要认代次 |
| 安全收工 | [优雅停机](https://grpc.io/docs/guides/server-graceful-stop/) | 先停止接新活，再盘点未完项。到点仍未知要明示 |
| 记忆维护 | [记忆巩固](https://langchain-ai.github.io/langmem/concepts/conceptual_guide/) | 从重复事实中提候选经验，把“曾提醒”和“确实有效”分开计量 |
| 技能同步冲突 | [三方合并](https://git-scm.com/docs/git-merge-file) | 比较上次共同版、本地版、来源新版。无法解释差异时保留原件 |

三处相邻领域的借用有边界。软件供应链的声明结构能表达对象与证据，不能证明审查者理解了代码。支付系统的重试语义适合派工，只有接收端也支持去重或可查才可安全重放。[重试设计依据](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/)。服务停机的排空顺序适合收工，工程进程含用户自有资源，到期不得仿照服务端强制杀掉全部连接。

原需求还需要处理主体可信度、工作区同址重建、暂存与实测内容不同、宿主落盘顺序、外部编辑器和卸载后的保护边界。这些都列入后续设计与拒绝条件。
