# 功能逐项验收依据

此处保留历史宿主验收用例的名称前缀。当前源码变异、恢复验证、直接对照与已知限制另见 [v2.1.2 验证记录](EVOLUTION.md)，不能用此表的编号数量推算上游覆盖率。

与[上游继承矩阵](INHERITANCE.md)按功能 ID 一一对应。每组的宿主、依赖、开销、安全限制和维护方法沿用该矩阵。末列使用 Node 测试名的唯一前缀，每个前缀都必须匹配本次成功运行的一条用例。多个前缀必须同时满足。同一流程可以验证多个功能。

- 实机 20 项、实录 4 项、契约 48 项。实机覆盖该项的核心路径，具体分支由夹具补充。实录统计见[本机报告](PHASES-2-4.md)，逐条门禁使用可重复的合成回归，原会话不随仓库分发。
- 替代 26 项按所列较窄的行为验收。受限 5 项核验宿主边界。A16 至 A22 逐项注明实现及限制。可选 3 项核验宿主发现与未启用边界。静态检查只排查清单、补丁和原生路径内是否引用指定上游模块，不能替代外部服务测试。
- 在隔离副本生成完整 npm 检查日志与两次宿主运行记录。第二次指定第一次产生的检查点，启动后核对同一任务、版本、回执和已验收状态。运行 `node scripts/check-acceptance.mjs <完整检查日志> <首次宿主日志> <重启宿主日志>`。同时运行 `node scripts/check-inheritance.mjs <上游裸仓库>` 核验源码映射。
- Node 自动发现、Jest 和 Vitest 根配置只验证本地受支持的文件与输出形式。超出文件预算、动态导入、跨仓依赖或外部服务效果需要单独实测。配置已占用端口在启动之前拒绝，探针只证明当次响应，不认证服务身份。
- 新增上游能力时同步追加场景、分组计数、测试和宿主判据。禁止用旧版成功日志覆盖本次失败。

| ID | 类型 | 当前验收范围 | 必须通过的用例前缀 |
| --- | --- | --- | --- |
| U01 | 契约 | 纳秒与毫秒不混加，按请求计算首输出与解码时间 | `DSH compressed runs use cumulative gaps and the firs`<br>`retry retains first token and earlier billed attempt` |
| U02 | 实录 | 按调用配对，轮尾悬停显示累计与去重时长，旧记录或缺失区间标为不完整 | `DSH tool pairs survive reload and switching models,`<br>`并行工具按调用配对，跨日累计不变，检查点恢复后并集与整轮经过时`<br>`相接、无交集、嵌套和乱序区间可跨步骤合并，其他轮不参与`<br>`旧版和缺损的活动检查点无法重建并集，继续接收时保留累计，不影响`<br>`同一时刻完成可记零，反向时间、未完成与丢失的配对不推断整轮并集`<br>`高并行只占已合并区间，区间和交叉轮次均有上限，超过能力保持累计`<br>`缺少步骤开始且首个工具计时反向，恢复后并集仍未知` |
| U03 | 实机 | 在 7 天范围查看合成用量，合计 15150 Token | `reconciles 1:1 with referenceTokenUsageFold across r`<br>`aggregates tiangongUsage + builtin-fallback, ignores`<br>`dispatches usage.overview/today/sessionDetail/refres` |
| U04 | 实机 | 打开用量页查看热力图和最近会话 | `verifies UsageTab, SettingsSection price editor, Rig`<br>`covers #17 Major-4: UsageTab 4-state transitions (in` |
| U05 | 契约 | 未配置价格不伪造费用，本地设置计价后再估算 | `never produces non-null totalCost when costEnabled i`<br>`resolves model prices across all 4 tiers without fal`<br>`switches CNY/USD presets cleanly as deep clones and` |
| U06 | 契约 | 热读复用原生投影，单条变化只重读必要检查点 | `native cold / hot / one / refresh use 3 / 0 / 1 / 3`<br>`metadata re-enumeration limits reads to new or recre`<br>`invalidations during listing and an in-flight checkp`<br>`服务替换后不跨代沿用旧通知缓存` |
| U07 | 替代 | 区分缓存读取和输入，缺宿主逐前缀数据时不臆测命中原因 | `reconciles 1:1 with referenceTokenUsageFold across r`<br>`aggregates tiangongUsage + builtin-fallback, ignores` |
| U08 | 契约 | 对照当前和待切换模型，分别显示推理档位 | `当前模型缺档位时不借用其他模型、其他供应商或全会话的历史档位`<br>`同模型适配器默认档位可补充当前选择，切换另一个档位时单独显示`<br>`只有待切换模型时仍显示下一步提示，首轮前不把它标成当前模型` |
| U09 | 契约 | 右栏显示上下文分配，缺失上报不推算精确明细 | `缺报占用量时不展示零压力和剩余空间，真实零值与未知窗口分别处理`<br>`分类有缺失或与上报总量不一致时保留计数，避免将局部构成绘成完整` |
| U10 | 替代 | 逐轮核对行内用量，原时间轴和树图合并为构成与轮次 | `verifies UsageTab, SettingsSection price editor, Rig`<br>`renders synced modelSelection, pending switch notice` |
| U11 | 实机 | 输入已知片段命中原生索引，关闭时说明不可搜索 | `宿主检索收到取消选项，禁用索引时明确不支持`<br>`distinguishes empty/whitespace/bidi-only query (sear`<br>`clamps limit to 1..50 (default 20), passes opaque cu` |
| U12 | 替代 | 索引维护交还宿主，不建立第二份全文库 | `contains zero zstd/brotli/zlib/.jsonl decompression`<br>`returns supported:false when sessionQuery service is` |
| U13 | 替代 | 用账户余额替代 AG 五小时窗口，空账户显示不可用 | `normalizes wallets across formats and filters NaN/nu`<br>`never treats unavailable, signed-out, invalid-payloa` |
| U14 | 契约 | 低于阈值同币种只提醒一次，换服务、登出或原生账号变更后旧响应不得交付 | `alerts once per session per currency <= threshold, r`<br>`余额缓存随账号替换、服务卸载与在途响应失效`<br>`同一会话切换账号后低余额提醒重新计算`<br>`缓存命中与提醒交付之间切换账号不会借用新代次发旧提醒` |
| U15 | 替代 | 模型与档位筛选合并到会话列表，打开失败保留当前面板并提示 | `daily model and reasoning intersections drive rankin`<br>`hydrates reasoningEffort from DSH modelSelection for`<br>`verifies UsageTab, SettingsSection price editor, Rig` |
| U16 | 实录 | 旧版本投影标记估算，缺数据会话单列，不重放完整历史 | `distinguishes old estimates from missing v3 day attr`<br>`compatible cache domains still require a current Ses` |
| M01 | 实机 | 项目和全局范围分离，保存后能检索和删除 | `supports CRUD, atomic MEMORY.md rebuild, MEMORY.md d`<br>`manages dual roots, deduplication, secret rejection,`<br>`handles all 9 memory methods + 3 settings methods, c` |
| M02 | 契约 | 更新时校验正文版本，冲突不覆盖 | `keeps cross-process create/update/delete IDs unique`<br>`全局纠错保留元数据和旧文，批准与撤销均阻止版本冲突` |
| M03 | 契约 | 旧目录只读，未开启不主动探测 | `contains zero write/mkdir/delete/lock calls in sourc`<br>`reads global and matching project legacy memories re`<br>`关闭旧源的读取、更新、重置不检查目录，重新开启才读取真实状态` |
| M04 | 契约 | 首轮按任务提取索引，同会话冻结以保护缓存 | `orders by priority, caps tokens <= maxIndexTokens, r`<br>`冻结按 Session、工作区和创建时间隔离，切换同 ID 不`<br>`关闭挂载后同一会话立即丢弃已冻结的外部索引` |
| M05 | 实录 | 按错误、路径和关键词提醒，空库无正文读取，非空命中只枚举一次并定向复查 | `346 次空提醒不请求正文，未配置触发器的记忆仍进入首轮索引`<br>`路径提醒加计数只枚举一次，复查与写队列只读命中项`<br>`下游改写同尺寸同时间文件、改变工作区、修改触发器或删除文件时停`<br>`计数重查外部内容、禁用状态和链接，不使用已过期的命中版本` |
| M06 | 契约 | 只读问题不弹仅写入规则，写入后恢复 | `filters write-only path reminders during read-only q`<br>`does not suppress after memory_get error or same-tur` |
| M07 | 契约 | 列出来源、提醒次数与最近时间，命中不代表采纳 | `健康复核仅陈列证据，不混淆禁用、重复、复核期与实际命中`<br>`路径提醒加计数只枚举一次，复查与写队列只读命中项` |
| M08 | 契约 | 按时效、重复和长期无命中提示人工检查 | `健康复核仅陈列证据，不混淆禁用、重复、复核期与实际命中` |
| M09 | 实机 | 从已验收任务提取经验，经宿主核对任务与回执，送审后显示两者编号 | `同一回执逐任务验收，旧草稿、缺失回执和过期重跑不能借用其他任务`<br>`DSH foreground test evidence, explicit acceptance, r` |
| M10 | 契约 | 选择纠错时绑定旧版本，审批前正文变化需重审 | `全局纠错保留元数据和旧文，批准与撤销均阻止版本冲突`<br>`审批绑定已展示版本，外部修改提案后旧确认失效` |
| M11 | 实机 | 提案等待明确批准，驳回后正文不变 | `只读检查不建目录，提案重启后仍待审，明确批准才创建，撤销删除并`<br>`并发裁决只生效一次，后续元数据或正文修改阻止撤销新增` |
| M12 | 实机 | 撤销只改回所批版本，中断记录禁止盲重放 | `写入中断必须显式标识，重启不自动重放或报告成功`<br>`同名同内容的文件被外部重建，旧批准记录也不能删除新文件`<br>`裁决在排队期间取消且不会保存，撤销重新检查队列内元数据` |
| M13 | 替代 | 主动演进合并到健康候选、纠错与有来源经验，未自动改变规则 | `健康复核仅陈列证据，不混淆禁用、重复、复核期与实际命中`<br>`全局纠错保留元数据和旧文，批准与撤销均阻止版本冲突` |
| M14 | 替代 | 打开评审页按需计算，不在空闲后台扫描或调用模型 | `只读检查不建目录，提案重启后仍待审，明确批准才创建，撤销删除并`<br>`346 次空提醒不请求正文，未配置触发器的记忆仍进入首轮索引` |
| M15 | 替代 | 采纳、驳回、撤销留存本地，尚无跨任务效果因果校准 | `只读检查不建目录，提案重启后仍待审，明确批准才创建，撤销删除并`<br>`全局纠错保留元数据和旧文，批准与撤销均阻止版本冲突`<br>`并发裁决只生效一次，后续元数据或正文修改阻止撤销新增` |
| M16 | 受限 | 共用工作树归属键，无跨仓库自动写回，需单独授权来源与冲突策略 | `resolves dual roots and enforces traversal, symlink/`<br>`严格绑定工作区，无工作区仅展示全局，禁用、外部记忆、已关闭实例` |
| A01 | 实机 | 显式取证更新版本，重启回读，进度另存可选 Markdown | `P2 真 Git 候选拒绝伪造`<br>`P2 冲突后刷新保留两份内容`<br>`DSH foreground test evidence, explicit acceptance, r` |
| A02 | 契约 | 旧任务依赖缺失、环和重复编号拒绝恢复 | `reject forged evidence facts, cycles, path traversa` |
| A03 | 契约 | 文件改变后关联任务过期，独立任务仍有效 | `DSH foreground test evidence, explicit acceptance, r`<br>`late successful completions cannot override newer fa` |
| A04 | 实机 | 观察真实测试终态后还要人工确认，没有回执禁止验收 | `DSH foreground test evidence, explicit acceptance, r`<br>`同一回执逐任务验收，旧草稿、缺失回执和过期重跑不能借用其他任务` |
| A05 | 契约 | 拒绝被改写的本地记录，旧版本不能覆盖新候选 | `reject forged evidence facts, cycles, path traversa`<br>`corrupt storage and observer registration failures c` |
| A06 | 替代 | 列出变更与未变文件，尚未证明审查员实际阅读了差异 | `DSH foreground test evidence, explicit acceptance, r`<br>`同一回执逐任务验收，旧草稿、缺失回执和过期重跑不能借用其他任务` |
| A07 | 替代 | 文件过大、缺失、符号链接无有效证据，要求缩小范围 | `同一回执逐任务验收，旧草稿、缺失回执和过期重跑不能借用其他任务` |
| A08 | 实机 | 真实前台运行显式 Node 入口，宿主成功摘要与文件指纹同时满足 | `DSH foreground test evidence, explicit acceptance, r`<br>`自动发现和包脚本锁定入口，重跑需要重新验收，中止排队写不递增版` |
| A09 | 契约 | 排除失败、取消、后台、截断和 Node 空文件的文件级兜底通过 | `reject command substitution, spurious results, wrong`<br>`真实空 Node 文件、非终态与缺少用例名的汇总不能验收` |
| A10 | 替代 | 复用限当前工作区当前快照 24 小时，未开放跨项目证明 | `workspace ownership and native Team/job views exclud`<br>`expired receipts are not accepted and disposal durin` |
| A11 | 契约 | 测试入口、支持的根配置、依赖清单与前置任务改变时撤销对应验收 | `自动发现和包脚本锁定入口，重跑需要重新验收，中止排队写不递增版`<br>`Jest 和 Vitest 的根配置改变时使已经确认的回执失效`<br>`Node 自动发现包含 target 内实际执行的测试文件，修改后不得重用` |
| A12 | 契约 | 旧尝试不得覆盖新回执，验收必须带当前回执编号，重跑须再确认 | `late successful completions cannot override newer fa`<br>`同一回执逐任务验收，旧草稿、缺失回执和过期重跑不能借用其他任务` |
| A13 | 实机 | 计划按工作区恢复，无自动重派或重启外部服务 | `DSH foreground test evidence, explicit acceptance, r`<br>`memory-only backend, npm script verification and loc` |
| A14 | 契约 | 只列同工作区原生 Team 任务，未安装不构造虚拟团队 | `workspace ownership and native Team/job views exclud` |
| A15 | 替代 | 提示无先后依赖的文件职责交叉，允许依赖重用，不强制跨代理写锁 | `同一回执逐任务验收，旧草稿、缺失回执和过期重跑不能借用其他任务` |
| A16 | 实机 | 辅助、编排、自主三种模式及按收益切换，展开面板后保存并重读模式；启动批次需明确确认 | `工程提示随开关更新，远端目录及未知宿主禁止推断为本机`<br>`多步用户消息不重置安全计数或产生授权，旧锚点的实测和审查不能覆`<br>`A16 直接接收 evaluate`<br>`A16 手动派发只选指定任务`<br>`A16 动态并发按剩余槽位`<br>`A16 跨批次继续尊重` |
| A17 | 实机 | 同根 Team 派单、限定工具及文件、暂停与重新分配，检查实际读取和关闭；预算在上报时停止 | `workspace ownership and native Team/job views exclud`<br>`A17 只读、取消、未确认`<br>`A17 并发重复派单`<br>`A17 并发与预算在派发前`<br>`A17 原生团队撤销归属`<br>`A17 原生任务尚未确认`<br>`A17 取消后才返回`<br>`A17 宿主监听器挂载`<br>`A17 活动中卸载`<br>`A17 清理拒绝时`<br>`A17 宿主异常码`<br>`A17 单项派发不可`<br>`A17 离线对照须有` |
| A18 | 契约 | 仅允许宿主提供的模型路由和档位，手动覆盖受可用性及预算约束。实机为单离线路由，价格仅估算 | `tracks modelSelection, adapterDefaults, reasoningEff`<br>`renders synced modelSelection, pending switch notice`<br>`A18 单模型调整角色`<br>`A18 多模型避开不可用`<br>`A18 已花与本轮预留`<br>`A18 同批预留后重选` |
| A19 | 实机 | 持久化检查点，暂停后换子会话接手同一任务，恢复已验收任务；不明终态阻止重发 | `DSH foreground test evidence, explicit acceptance, r`<br>`A19 暂停后仅由原任务`<br>`A19 同号任务改写`<br>`A20 返回报告不能关闭` |
| A20 | 契约 | 复核切片去重和前置传递，变更使回执失效；失败历史阻止自动重派，重测后再确认 | `DSH foreground test evidence, explicit acceptance, r`<br>`同一回执逐任务验收，旧草稿、缺失回执和过期重跑不能借用其他任务`<br>`增量复核与全量重算对照`<br>`真实范围求值使局部依赖`<br>`复核缓存不能授予验收`<br>`A20 复核角色须有原回执` |
| A21 | 契约 | 用同任务、角色和配置的对照计算净收益，缺证不自动选派。未证明真实模型费用和工程净收益 | `并发工具累计时长与经过时间分离`<br>`daily model and reasoning intersections drive rankin`<br>`A21 同任务关键路径`<br>`A21 自适应模式有同配置` |
| A22 | 替代 | 为新子会话按需构建有界复核摘要，预算耗尽退回人工；不自动压缩或替换用户主会话 | `缺报占用量时不展示零压力和剩余空间，真实零值与未知窗口分别处理`<br>`分类有缺失或与上报总量不一致时保留计数，避免将局部构成绘成完整`<br>`按显式入口探索本地引用`<br>`局部探索不泄露正文`<br>`超预算、二进制和非法编码` |
| Q01 | 契约 | 识别破坏性目录操作并拒绝，优先级不低于宿主决定 | `FS、明文读凭据、SQL 拒绝优先于下游确认，静默和伪造工具字段不能越过围栏`<br>`1) 递归强删目录/文件树：正例命中与安全删除/dry-run` |
| Q02 | 实机 | 只触发宿主策略判断，读取凭据文件的请求被拒绝 | `FS、明文读凭据、SQL 拒绝优先于下游确认，静默和伪造工具字段不能越过围栏`<br>`2) 明文读取凭据/私钥文件：覆盖命令行与文件读取工具，放行模` |
| Q03 | 契约 | 危险 SQL 被拒绝，审计内容不回显凭据 | `FS、明文读凭据、SQL 拒绝优先于下游确认，静默和伪造工具字段不能越过围栏`<br>`3) 破坏性 SQL：正例命中与带有效 WHERE/字符串字面`<br>`redacts plaintext, Bidi-cut, and ANSI-cut (7-bit/8-b` |
| Q04 | 契约 | 块引用、通知、示例、图片与旧消息不能授权 | `rejects fake markers in code blocks, double-backtick`<br>`strips double-backtick inline code, quoted marker ph`<br>`文本和宿主询问均不能替代独立证据，目录回显去除姓名` |
| Q05 | 契约 | 危险 Git 默认同轮先询问，超限拒绝 | `危险 Git 同轮共享次数，换轮重置，零上限直接拒绝，审计异常`<br>`多步用户消息不重置安全计数或产生授权，旧锚点的实测和审查不能覆` |
| Q06 | 实录 | 重复诊断给出简短纠偏，定时唤醒不重置 | `重复失败（option / package / path）：首`<br>`忽略非命令工具、成功退出（含 code 0）、取消/后台运行及`<br>`凭据脱敏防回显、LRU 上限与 dispose() 幂等零残留`<br>`treats background start and timer wakeup as non_terminal` |
| Q07 | 契约 | 按源码变化统计行数与文件，文档和测试排除 | `写入边界与实机验证状态隔离，异步子代理完成通知不足以解除审查` |
| Q08 | 契约 | 达阈值后提示独立复核，启动消息或过时结果不算完成 | `写入边界与实机验证状态隔离，异步子代理完成通知不足以解除审查`<br>`多步用户消息不重置安全计数或产生授权，旧锚点的实测和审查不能覆` |
| Q09 | 契约 | 提交时检查独立复核，文本、静默与重复询问不能豁免欠审 | `静默和文本保留卫生与审查拒绝，附属警告、自检清单与安全拒绝互相独立`<br>`文本和宿主询问均不能替代独立证据，目录回显去除姓名` |
| Q10 | 契约 | 使用真实暂存版本，指定路径和全量跟踪模式检查正确来源 | `真实 index 优先于工作树并支持 git -C，重复阻断均有审计`<br>`限定路径以工作树为准，-a 不混入旧暂存内容，--includ` |
| Q11 | 契约 | 检查个人路径、BOM、双向控制字符、规则大小与失效链接 | `仅检查提交候选，覆盖 BOM、Bidi、规则体积、项目规则、个人路径策略与未跟踪排除`<br>`真实 index 优先于工作树并支持 git -C，重复阻断均有审计` |
| Q12 | 替代 | 自定义规则用有界字面量，未执行项目脚本或自定义正则 | `仅检查提交候选，覆盖 BOM、Bidi、规则体积、项目规则、个人路径策略与未跟踪排除` |
| Q13 | 契约 | 分级识别测试、服务就绪与浏览器通过，失败或过时无效 | `只有真实终态、前台、完整的浏览器套件摘要可提升验证级别`<br>`多步用户消息不重置安全计数或产生授权，旧锚点的实测和审查不能覆` |
| Q14 | 替代 | 构建成功后提醒核对入口和披露缺口，未强制续跑模型 | `多步用户消息不重置安全计数或产生授权，旧锚点的实测和审查不能覆` |
| Q15 | 替代 | 触发审查阈值后记录回合欠项，不强制续跑或授予验收 | `多步用户消息不重置安全计数或产生授权，旧锚点的实测和审查不能覆`<br>`写入边界与实机验证状态隔离，异步子代理完成通知不足以解除审查` |
| Q16 | 实机 | 审计保留至多 200 条，可按动作筛选和确认清空 | `persists entries and 1h silence across JSON fallback`<br>`returns persisted deleted count when clear() is call`<br>`同毫秒更新已有审计 id 后内存和磁盘淘汰同一条记录` |
| Q17 | 实机 | 临时静默一小时和恢复只影响提示，硬拒绝和独立审查保留 | `persists entries and 1h silence across JSON fallback`<br>`内存审计仓库启用静默仍记录安全拒绝和提交欠审` |
| Q18 | 实机 | 标准预设组装工程提示，关闭相关设置后停止生成 | `工程提示随开关更新，远端目录及未知宿主禁止推断为本机` |
| Q19 | 替代 | 通过可验证的测试摘要与回执约束交付，未覆盖领域规则库 | `DSH foreground test evidence, explicit acceptance, r`<br>`真实空 Node 文件、非终态与缺少用例名的汇总不能验收` |
| Q20 | 替代 | 限定样式范围并检查真实截图和控制台，未提供任意外部 UI 的审计 CLI | `covers #17 Major-7 & Minor-1..7: CSS container queri`<br>`exposes all 12 .tg-dsh-dev* classes and warn/stopped` |
| D01 | 契约 | 只写本工作区启动配置，旧配置只读 | `合并 .tiangong-dsh 与只读 .tiangong/`<br>`兼容顶层数组格式 .tiangong/launch.json` |
| D02 | 契约 | 脚本候选仅预览，采纳后才持久化 | `自动识别 pnpm/yarn/npm 与 Vite/Next/`<br>`list(includeDetected) 不把已配置 ID 重复放入 detected，且 legac` |
| D03 | 契约 | 首次启动、再次启动和刷新区分运行与就绪，健康端点失败撤销就绪，关闭仅清理托管进程 | `仅进程存活，首次与重复启动均按探测结果报告就绪`<br>`日志地址未监听，首次与重复启动均按探测结果报告就绪`<br>`日志地址可连接但 HTTP 超时，首次与重复启动均按探测结果报`<br>`日志地址返回 HTTP 503，首次与重复启动均按探测结果报告`<br>`日志地址返回 HTTP 200，首次与重复启动均按探测结果报告`<br>`运行中健康端点从 200 变成 503，列表和再次启动同步撤销` |
| D04 | 契约 | 端口冲突可见，不擅自结束占用者 | `配置的 port 已由其他进程监听时拒绝启动，原服务保持运行`<br>`配置的 readyUrl 已由其他进程监听时拒绝启动，原服务保` |
| D05 | 契约 | 临时环境不落盘，拒绝把密钥写入配置 | `写入前拦截全部字段（含 Bidi 粘连）中的疑似凭据，且绝不在`<br>`完整生命周期：configure -> start（临时 en` |
| D06 | 契约 | 按需查看尾部日志，敏感字段脱敏 | `流式跨 chunk 拼接与 Bidi 切点脱敏、有界淘汰及检索`<br>`extractLocalUrl 剥离 ANSI 控制码、归一 0.0.0.0 并拒绝外网、带凭据与 Bi` |
| D07 | 契约 | 注册列表、配置、启动、停止与日志五个原生工具 | `支持缺失 tools 降级、命名冲突跳过与幂等逆序注销`<br>`5 个 dev_server_* 工具完整闭环：list(含自` |
| D08 | 契约 | 面板预览与采纳，显示探测结果、操作和日志，运行中不得改写启动配置 | `renders 7 main tabs and exercises DevServersTab list`<br>`运行期间不能把新配置关联到旧进程，停止后可修改`<br>`运行中健康端点从 200 变成 503，列表和再次启动同步撤销` |
| D09 | 契约 | 后台作业仅展示所属会话及同工作区状态 | `workspace ownership and native Team/job views exclud` |
| D10 | 替代 | 不接管宿主进程，后台启动不签发成功回执 | `reject command substitution, spurious results, wrong`<br>`只有真实终态、前台、完整的浏览器套件摘要可提升验证级别` |
| P01 | 契约 | 价格、提醒和审查阈值保留用户值，非法值拒绝 | `enforces SETTINGS_SCHEMA null sentinel invariant and`<br>`covers #17 Major-5 & Major-6: SettingsSection draft`<br>`keeps TIANGONG_STORAGE_SPEC at v1 and backfills M5 guard`<br>`错误和路径可同时命中，全局触发器跨工作区可见` |
| P02 | 契约 | 旧 JSON 顺序迁移，冲突时保留只读原件 | `v1 JSON remains readable for rollback, imports autho`<br>`partial import after ENOSPC resumes at missing rows`<br>`conflicting native and legacy values stop before any` |
| P03 | 契约 | 损坏状态不静默重建，读取失败不得覆盖 | `invalid v1 JSON and conflicting aliases block writes`<br>`fallback failures do not leak failed changes into la` |
| P04 | 实机 | 探针显示版本、原生存储和服务存在性 | `probe.status uses ctx.get when available without pro`<br>`probe.status falls back to direct ctx[key] lookup wh` |
| P05 | 契约 | 管理请求校验环回 Host 和 Origin | `validates loopback authorities and request origins (`<br>`allows valid loopback requests and enforces 403/405/`<br>`管理接口无法通过旧配置关闭本机请求校验` |
| P06 | 实机 | 侧栏进入七个页签，卸载样式和挂载点另以生命周期测试验证 | `supports Cordis Fiber.dispose(), cascades main slot`<br>`manages styles ref-counting cleanly without hardcode`<br>`renders 7 main tabs and exercises DevServersTab list` |
| P07 | 契约 | 中英文字典键集合一致，数值使用等宽数字 | `aligns i18n dictionaries with locale JSONs, shares o`<br>`covers #17 Major-7 & Minor-1..7: CSS container queri`<br>`天工数值样式使用表格等宽数字并保留宿主主题` |
| P08 | 替代 | 保留迁移前文件，未提供一键跨宿主恢复 | `v1 JSON remains readable for rollback, imports autho`<br>`partial import after ENOSPC resumes at missing rows` |
| P09 | 受限 | 更新由宿主插件管理触发，无自动热更或通用系统通知保证 | `P09 分发边界未接入上游模块 updater` |
| P10 | 契约 | 包清单与加载器核验，无重复 DSH 运行依赖 | `loads lib/client.js via window.__ModuleLoader__.load`<br>`all 14 src/upstream/*.mjs modules dynamically import`<br>`exports Cordis plugin contract (name and minimal inj` |
| X01 | 可选 | 按本地会话查看图像工具可见性，实际生成依赖外部服务及授权 | `X01 分发边界未接入上游模块 flow-image`<br>`X01 X02 X03 只检查同工作区` |
| X02 | 可选 | 检查三维工具可见性，未安装引擎时不发起请求 | `X02 分发边界未接入上游模块 sculta-3d`<br>`X01 X02 X03 只检查同工作区` |
| X03 | 可选 | 列出宿主供应商数量与许可的派发路由，不存密钥。未实测计费服务 | `X03 分发边界未接入上游模块 host-byok`<br>`stays completely silent with zero getBalance calls w`<br>`X01 X02 X03 只检查同工作区` |
| X04 | 受限 | 跨宿主历史导入需独立格式与许可，只保留只读旧记忆 | `X04 分发边界未接入上游模块 claude-source`<br>`contains zero write/mkdir/delete/lock calls in sourc` |
| X05 | 替代 | 携带工程约定，跳过其他宿主的钩子加载 | `X05 分发边界未接入上游模块 adapters/codex-desktop`<br>`工程提示随开关更新，远端目录及未知宿主禁止推断为本机` |
| X06 | 替代 | 使用 Cordis 事件，不向其他桌面程序写配置 | `X06 分发边界未接入上游模块 adapters/claude-desktop`<br>`apply(mockCtx) returns undefined when ctx.effect exi` |
| X07 | 替代 | 只通过槽位渲染，禁用即卸载，无浏览器注入 | `X07 分发边界未接入上游模块 cdp-bridge`<br>`supports Cordis Fiber.dispose(), cascades main slot`<br>`manages styles ref-counting cleanly without hardcode` |
| X08 | 替代 | 由 DSH 日志投影和查询提供数据，不读取 AG 数据库 | `X08 分发边界未接入上游模块 antigravity-db`<br>`native cold / hot / one / refresh use 3 / 0 / 1 / 3`<br>`contains zero zstd/brotli/zlib/.jsonl decompression` |
| X09 | 受限 | 技能管理交还宿主，第三方安装需要来源和版本许可 | `X09 分发边界未接入上游模块 skill-library` |
| X10 | 受限 | 使用 DSH 自有根目录，未启用跨宿主整库搬移 | `X10 分发边界未接入上游模块 data-relocation`<br>`resolves dual roots and enforces traversal, symlink/`<br>`v1 JSON remains readable for rollback, imports autho` |
| X11 | 替代 | 按需查看候选局部依赖图，按显式 JS/TS 相对引用计算，无常驻索引 | `X11 分发边界未接入上游模块 codegraph-detect`<br>`X11 本地引用图按需读取` |
| X12 | 替代 | 常驻规则收敛为可关闭提示，不自动改写项目规则文件 | `X12 分发边界未接入上游模块 resident-rules`<br>`工程提示随开关更新，远端目录及未知宿主禁止推断为本机` |
