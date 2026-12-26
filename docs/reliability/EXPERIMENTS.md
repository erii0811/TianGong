# 第一轮验证记录

[评审入口](README.md) · [脱敏测量值与构建指纹](evidence/baseline.json) · [后续反例](FAULT-INJECTION.md)

**结论**　当前代码的自动检查通过。真实 DSH 宿主跑通了两条不同的子路径，第七阶段含界面整体验收仍失败。下文均为本轮基线。没有编写新功能、改验证脚本、执行上游代码或接入付费模型。

## 环境和判定

2026-12-25，Windows，构建 Node 24.15.0，DSH Desktop 0.3.0-rc.1 内 Node 24.22.3。实验前工作树干净。对固定 HEAD 做 git archive，解到独立临时目录的 plugin 子目录，复用本地构建依赖。将 USERPROFILE、HOME、DSH_HOME、APPDATA、LOCALAPPDATA、缓存、临时文件和 Git 全局配置与日常环境隔离。所有 host 进程仅在该目录的 validation/workspace 使用合成文件、离线路由 tg-test/offline 和独立 profile。浏览器沿用现有脚本的无头 Edge、同源请求限制。没有给日常配置安装插件。未向外部天工目录写入。

原定先做一次完整检查、两次独立宿主进程、一次中断回退和固定样本性能组，单次宿主运行限 2 分钟。遇到装配和断言问题后追加同域诊断及第五阶段对照。未放宽原检查。机器摘要保留阶段、相对检查点关系、性能和指纹，省去登录链接、本地路径、会话内容及真实 ID。原始临时日志和合成配置不作为应提交材料。摘要可复测，不能替代 check-acceptance 需要的原始成对日志。

| 编号 | 做法与观测 | 结论和可外推范围 |
| --- | --- | --- |
| E01 固定版本 | [离线继承脚本](../../scripts/check-inheritance.mjs)只读已取证的 Git 对象，结果见[矩阵](GAP-ANALYSIS.md)。本地白名单和上游新版本分别比较 | 通过版本核对。上游行为以源码、规程、用例分级，未做上游动态对照 |
| E02 回归 | [npm run check](../../package.json) 隔离副本重建，375/375，58 suites，0 失败、跳过、取消或待办，测试 10043.3846 ms。14 个白名单、12 个打包必需文件、764 个双语键。Host 1086466 B，Client 673437 B | [checkTests](../../scripts/check-acceptance.mjs)另核对 106 行、200 个不同用例。历史标注为契约 48、实录 4、实机 20、替代 26、受限 5、可选 3。未复现全部历史宿主场景 |
| E03 守卫判定 | 用已有模块和真实临时 Git 索引，先模拟静默，再以实际内存审计存储重放，见下表 | 证明这组输入下执行前判定有偏差。没有执行待判定的提交或危险操作，不断言下游宿主一定允许 |
| E04 宿主扩展面 | 只读核对本机 app.asar 随包源码及 [本仓库入口](../../src/dsh/host/index.mjs)，见[调用顺序](ARCHITECTURE.md)。实测一般工具与 Team，未加载实验性新插件 | 证明可见接口及部分调用顺序，旧根拒写、崩溃落盘和技能冲突仍需独立验证 |
| E05 隔离实机 | 两次 tgstage7 无 UI，另两次 tgstage5 带 UI，均从同组第一轮 checkpoint 恢复。tgstage7 带 UI 在 scopes 断言失败 | **部分通过**，详见下表。不能拼接成最终签认 |
| E06 中断回退 | [verify-rollback](../../scripts/verify-rollback.mjs) 旧阶段四 → 当前 → 旧 → 当前及派工前后中断，7 进程，JSON 后端、模拟宿主。回执 2、记忆 3、设置和断点保留，两次中断后均无自动重放，可显式接管 | 通过已有合成测试。未证新格式、storageDomain 的故障原子性、断电和真实跨根接管 |
| E07 守卫性能 | [check-performance](../../scripts/check-performance.mjs)同策略阶段四对照和独立 pre 测量，详见下文 | 只作本机基线，不能推断用户端端到端节省 |
| E08 记忆与用量 | 同一脚本测 0/10/100/1000 条记忆、原生仿真及文件目录 | 千条首次提醒有明显全读成本，缓存无效时不能在普通工具热路径重建 |
| E09 质量与成本 | [validate-cordis](../../scripts/validate-cordis.mjs)在同一合成读取任务比较单会话、Team、增强协作。逐行保留用量 | 离线统计链打通。真实任务质量、费用、推理减少和有效时间未测。后续见[预算](IMPLEMENTATION-PLAN.md) |

## 交付材料核对

设计包包含 10 份 Markdown 和 1 份脱敏 JSON。核对 112 处相对文件引用，均可解析。26 个上游固定版本链接均用只读 Git 对象库核到对应文件；另列 17 个外部技术参考。机器摘要中的 Host 和 Client 摘要与隔离副本构建逐个比对一致。关闭实验后按临时目录筛查进程命令行，匹配数为 0。此观察不能证明宿主内每个注册都能在热卸载后清零，仍需 F18。

## E03 反例的复现步骤

加载 [session-input](../../src/dsh/guards/session-input.mjs)、[safety-guard](../../src/dsh/guards/safety-guard.mjs) 和 [audit-store](../../src/dsh/guards/audit-store.mjs)。仅在临时空仓 init、写合成文件和 add。按 turn/start 和来源为用户的消息驱动 tracker，默认设置，调用 tools/pre-execute，后续判定固定为 allow。每次新 callId，同一回合保留写入锚点。工具成功和子任务返回用合成事件。结束时监听数为 0。参照 [现有测试](../../test/phase4-safety.test.mjs)。

| 顺序与输入 | 实际判定 | 拟修正后的核验 |
| --- | --- | --- |
| 空索引，未跟踪 x.json 含 UTF-8 BOM，询问普通提交 | deny | 无关文件不入提交清单。空集不产生通过证明，提交能否执行由 Git 自定 |
| 暂存正常 staged.json，再分别询问普通提交及先 add x.json 再提交 | allow、allow | 普通提交保持可用，混合命令不得漏检后者 |
| 真正将 x.json 暂存，重复询问两次 | deny、deny | 保留重复拒绝 |
| 调用 setSilence 一小时，实际 isRuleSilenced(repo_hygiene_commit) 为 true | allow | 只抑制通知。随后将静默恢复为 0 |
| 清除 BOM 重新暂存，模拟写 61 行源码，询问同一次改动三遍 | ask、ask、allow，reviewed 仍 false | 提醒限次后维持待审，不据此通过 |
| 新回合再写 61 行，第一次 ask，随后仅传 subagent 的 review 提示与 completed，无读取 | reviewed 变 true，allow | 验证执行身份与读取范围，完成通知只触发查询 |
| 用户输入 #allow-danger，重复询问同一危险 Git 命令，换回合再问 | allow、allow、ask | 标记只请求授权，硬拒绝继续有效，允许例外也只能消费一次 |

## E05 宿主运行与失败记录

| 独立进程 | 原生服务与范围 | 工程版本 | RPC 数 | 首次 / 热读 ms | 热命中 / 未命中 / 错误 |
| --- | --- | --- | --- | --- | --- |
| tgstage7，无 UI，首轮 | storageDomain，scopes 1 | 6 | 45 | 114.38 / 6.75 | 1027 / 0 / 0 |
| tgstage7，无 UI，重启 | 读回 6，同组新断点 | 8 | 45 | 110.48 / 5.71 | 1032 / 0 / 0 |
| tgstage5，带 UI，首轮 | 七页，索引命中，页面错误 0 | 11 | 38 | 79.87 / 8.87 | 1037 / 0 / 0 |
| tgstage5，带 UI，重启 | 读回 11，工程关联提炼 true | 13 | 38 | 43.55 / 3.62 | 1039 / 0 / 0 |

四次均为同一构建指纹，使用同一隔离 HOME 下的合成数据，分组独立起进程，非四个空库。每次记录 1010 个夹具会话、15150 Token，另计新增离线会话。原生创建、提示协议、守卫拒绝、前台 pwsh 测试退出 0 并识别摘要、Team/spawn、子项读取、派单后测试、关闭均成功。第七阶段另观察到暂停、重派、同一原生任务及 fixture.test.mjs → fixture.js 本地图。第五阶段调用原有 validateHost 函数逐对通过。第五阶段没有第七阶段的暂停、资源与三组 UI 对照要求。脚本的 checkpoint 校验蓝图版本、任务及回执，不能证明原主会话续跑。

**失败没有计为通过**

1. 初建 profile 只添加包，首次获取启动地址超时。对照历史隔离清单，补齐 dsh-base、dsh-web-app 和本插件 bundle，绑定合成 defaultWorkspaceRoot，使用原有内存 SQLite 搜索 patch、浏览器依赖与合成样本。
2. 空注册表首次 UI 只到 3 页，在 [validate-ui](../../scripts/validate-ui.mjs) 第 54 行失败。停机后向实验空注册表预置一个 v2 合成工作区，固定本机路径和空会话列表。此步骤绕开首次注册流程，不能作为新用户引导验收。
3. 随后 tgstage7 UI 能访问七页、搜索、资源界面，页面错误 0。首次和带恢复尝试均在 [validate-host](../../scripts/validate-host.mjs) 第 181 行要求 scopes 等于 1 时失败。脚本在打印完整资源前抛出。另起一次同样的失败诊断，仅在该次启动器中旁路读取 engineering.resources 的响应副本，原样返回原响应，实测 scopes 为 2，原断言仍失败。该诊断不计作验收。已有合成工作区多了一个关联会话，[资源采样](../../src/dsh/engineering/resources.mjs)遍历已加载同根非子 Agent。UI 自动激活额外会话是待证假设。后续在原断言前增加脱敏的 Agent 来源、可用工作区与选择结果，分别测空、单根、双根及隔离根。保留单根对照，多根无显式选择须阻止派工。
4. 一次 UI 失败发生在保存新蓝图后，用先前版本 3 的断点重试在第 147 行因版本不符停止。另起两组成对验证，未回填旧版本。第七阶段含 UI 的双进程加 check-acceptance **尚未成功**。这项列为实施前置缺口。

## E07–E09 数字如何读

- [守卫批测](../../scripts/bench-runtime.mjs)每组 3 次预热、31 个样本，3 组，每样本 96 会话合计 2304 次工具，内存 pre/post。当前 93 个批次按最近秩 P50/P95/P99 为 9.4144 / 12.6208 / 13.5026 ms。与阶段四的组中位耗时降幅 11.824%、15.574%、15.410%，每组 3600 条命令、560 条诊断分类差异 0。阶段二策略差异使 1851 项判定变化，不作为等价提速参照。
- 单次测量复用 loadHooks 与默认内存设置。process.cwd 以外的空 Git 夹具只暂存一个正常 a.txt，取 agent.session.header.cwd。计时从调用 pre 到返回，不含执行与 UI。read 预热 100、计 1000 次，全部 allow，P50/P95/P99 为 0.0018 / 0.0045 / 0.0118 ms。普通提交预热 4、计 100 次，全部 allow，252.8971 / 284.2774 / 327.0956 ms。只代表本机小仓温态，启动子进程的代价包含在内。
- 首次路径提醒 0/10/100/1000 条分别读 0/12/102/1002 次，3.04/15.31/111.17/701.16 ms。原生仿真 10000 条首次、热读、改一条、刷新分别 89.13/19.20/19.13/76.94 ms，检查 10000/0/1/10000 次。文件目录 1000 条对应 117.39/12.26/11.02/96.77 ms，均检查 1000 项。均为单点样本，不能称 P95。
- 两次离线单会话 225.13/245.62 ms，Team 71.58/74.39 ms，增强协作 198/183 ms。每组 1 次 read、2 次请求、30 模拟 Token，均返回 TG_OFFLINE_OK。顺序、预热和计时边界不同，不作速度排名。

## 隔离复现清单

重建上述目录布局与环境，profile 中的插件链接必须指向无 .git 的副本。准备已核对的阶段二、四快照、只读裸仓、validation 下的固定 fixture.js、10 + 1000 份合成会话、index.yml、合成工作区和 browser 下的 playwright-core。原有脚本依赖这些夹具，仓库单独检出不足以一键重跑。命令在副本执行，尖括号为实参占位符，每组保存完整输出。启动凭据不得打印。

```text
npm run check
node scripts/check-inheritance.mjs <只读裸仓> 5c34ffcd25d0c421faaae6cb16c7a2212faa1929
node scripts/verify-rollback.mjs <阶段四副本>
node scripts/check-performance.mjs <阶段二副本> <阶段四副本>
node scripts/validate-host.mjs tgstage7 <Desktop目录> --tokens=15150 --index --exercise
node scripts/validate-host.mjs tgstage7 <Desktop目录> --tokens=15150 --index --exercise --resume=<同组前次ID>
node scripts/validate-host.mjs tgstage5 <Desktop目录> --tokens=15150 --index --ui --exercise
node scripts/validate-host.mjs tgstage5 <Desktop目录> --tokens=15150 --index --ui --exercise --resume=<同组前次ID>
```

最终目标为两次 tgstage7 都加 --ui，第二次指定第一次的断点，再对当前构建运行 `node scripts/check-acceptance.mjs <完整检查日志> <首次日志> <重启日志>`。未达到时整组保持未通过。
