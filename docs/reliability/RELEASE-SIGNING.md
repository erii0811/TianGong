# 企业受管 Desktop 部署签认与离线核验

适用于需要证明 Windows 生产权限、统一入口和独立验收的部署。普通开源包遵循[分级发布流程](../autonomy/RELEASE.md)，启用自动更新还需[单独的附件验签](../autonomy/UPDATE.md)。两套签名绑定的对象不同，不能互相替用。

**尚无生产签认。** 本文给出独立操作员的交接流程。[签认工具](../../scripts/release-attestation.mjs)只回答两名指定主体是否对同一份 Desktop 候选、同一套观测完成签认。即使一次性消费成功，返回的 `release` 仍为 `false`。发布、推送、安装到日常 profile 都需要另行授权。

[任务实机证明](LIVE-PROOF.md)和[真人操作试验](ROUND-3.md)保留各自的用途。当前[任务签发器](../../scripts/issue-live.mjs)使用 `tiangong.dsh.live.v2`。本流程沿用其外部信任、公钥格式、固定观察器和时限，单独使用 `tiangong.dsh.release.v3`。任务签名、人工允许一次、过往运行、测试密钥或 Host 检查均无法代替本流程的两份签名。

## 一、先建立独立控制端

[预验候选清单](evidence/candidate-round-7.json)可用于准备复核，缺失项都在文件中列出。它由构建端生成，不能当成可信策略或签认凭据。核对 `components["verify-desktop-exit.ps1"]` 与策略的 `wrapperSHA256`，另外对固定运行器和全部输入进行独立审查。旧版发行策略失效，历史记录仅供复查。新套件须包含[部署与采集脚本](DEPLOYMENT.md)，本轮管理员批准的策略为 `skip-dx12-info`。

第七轮仍用 v3。独立机器签名须包含四项拒绝的策略原因和四个同资源合法对照，详见[十七项事件约定](WINDOWS-AUDIT.md)。Host 故障报告还须提供实际装载的 `artifact, client, environment`。旧记录不能添字段补签。消费端在写入独占终态前再次读取时间，落账时刻须不早于验收签名，且严格早于到期时间。

1. 管理员从审查过的版本单独部署 `release-attestation.mjs`，固定 Node 程序和脚本摘要。脚本只依赖 Node 内置模块，采用 Node 22.19 以上版本。使用受控启动环境，清除候选可影响的预加载参数。不要从来件、待验工作区或 npm 安装包导入模块、脚本、签名回调或信任配置。
2. 在本机单独建立 `control` 目录，另设平级的只读来件快照 `inbox`。控制端保留请求和终态的唯一权威副本，限制写入和备份恢复权限。目录、制品、观测和证明都走真实路径，文件必须为单链接普通文件。受测程序及普通工作区账号不能写入控制端、替换快照或接触签名设备。
   由管理员预置三个真实子目录 `controller`、`issuer`、`approver`。根目录和策略只允许管理员维护。控制服务只在 controller 创建请求和终态，两名签名者只在各自的子目录创建独占标记。签名端对 controller 只读。禁止继承宽泛写权限，限制删除、替换、变更授权及恢复旧账本。目录不存在或指向其他位置时终止登记。隔离节点应使用只读的登记副本和各自唯一的登记标记库，消费始终回到原控制端。
3. 核实构建者、审查者、测试者、实测签发人、独立验收人五个主体及其访问权限。后两人各用单独的 Ed25519 密钥服务与授权凭据。身份来自外部登记的稳定标识，五个身份摘要必须互异，两个公钥也必须不同。管理员应审核自然人归属、授权链和运行器权限。程序只能比较已配置的标识与公钥。
4. 对候选执行只读检查。下文 PowerShell 变量 `$tool` 为独立工具路径，`$tgz` 为只读候选路径。仅此命令无需生产策略。

```powershell
node "$tool" inspect "$tgz"
```

工具限定本项目 npm pack 产生的短路径 USTAR 普通文件，拒绝路径跳转、链接、重复名称和非法头部。压缩包上限 16 MiB，展开上限 64 MiB。内存读取清单和两个入口后输出 `artifact, host, client, version`。前三者依次为 tgz 原字节、包内 `lib/index.js`、`lib/client.js` 的 SHA-256。核对方须与独立构建记录比对。仅凭来件自身计算的值无法建立信任。

## 二、冻结外部策略

管理员在 `control/policy.json` 保存下列全部字段。表中摘要一律为 SHA-256 小写十六进制，时间为 Unix 毫秒整数。JSON 使用无 BOM 的 UTF-8，按 `JSON.stringify` 输出，可带缩进。不要添加未定义的字段、重复键、个人信息、访问令牌、私钥或密钥路径。

| 字段 | 独立核对来源 |
| --- | --- |
| `profile`, `scope` | 固定值 `tiangong.dsh.release.v3` 和 `desktop` |
| `artifact`, `host`, `client`, `version` | 构建方确认的准确制品、两个入口摘要和插件版本 |
| `build` | 经复核的发行输入指纹。按 [fingerprint](../../scripts/check-acceptance.mjs) 的文件范围和顺序独立计算，包含源码、测试、脚本（含 PowerShell）及构建产物。tgz 里没有全部输入，离线工具只能复算包及入口摘要 |
| `dsh`, `suite`, `environment` | 目标 DSH 版本、经审查的固定套件摘要、受控环境清单摘要。固定部署清单原字节必须随同观测交付。运行时和隔离边界另由固定套件核实 |
| `wrapperSHA256`, `gpuMode` | 独立退出观察器的原文件摘要及唯一获准的启动策略。生产仅允许 `skip-dx12-info`，保留原生 GPU 渲染。默认参数只用于对照 |
| `tests`, `locales` | 此候选必须通过的完整测试数和双语键数，均为正整数。由管理员根据用例清单和词典复核，验签要求精确相等 |
| `casesSHA256` | P7 起生产 v3 必填。受信运行器对每个通过的测试标题原文取 UTF-8 SHA-256 小写十六进制，排除套件行，拒绝重复或缺项。将这些摘要以数组形式写入 `checks.cases`。管理员从独立复核的完整清单按相同方式计算，对 `JSON.stringify([...cases].sort())` 的 UTF-8 原字节再取 SHA-256。旧策略必须重新核准，禁止用收到的待验记录自行确定可信值 |
| `notBefore`, `expiresAt` | 独立策略生效和过期时间，右端不包含 |
| `builder`, `reviewer`, `tester` | 构建、审查、测试三个身份摘要 |
| `runner`, `controller` | 隔离运行器与唯一消费服务各自的身份摘要 |
| `entrySHA256` | 经独立审查的 Windows 受管快捷方式原字节摘要 |
| `audit` | 受信 Windows 采集服务的 `principal` 和 `publicKey`，格式同下。仅签机器观测，不参与人工验收。八个主体摘要和三个公钥各自互异 |
| `issuer`, `approver` | 分别为实测签发人、独立验收人。各自只有 `principal` 身份摘要与 `publicKey` 公钥两个字段。公钥为 Ed25519 SPKI DER 的标准 Base64，另从可信渠道核对 DER 指纹 |

管理员通过独立渠道分发策略文件**原字节**的摘要。以下变量 `$control` 为绝对路径，`$trustedPin` 为管理员确认的摘要。勿从来件中选择摘要或控制目录。多机交接时，管理员经认证渠道把完全相同的策略和已登记请求分别送达两个签名端。每个角色只使用一个受控节点，签名端不能接管最终消费端的状态。

```powershell
$env:TIANGONG_RELEASE_CONTROL = $control
$env:TIANGONG_RELEASE_POLICY_SHA256 = $trustedPin
node "$tool" challenge "$tgz"
```

仅在退出码为 0 时转交标准输出的请求。控制端独占创建 `controller/<nonce>.request.json`。向独立签名端转交登记文件时按字节复制，不加换行。请求含协议、策略指纹、候选信息 `subject`、32 字节随机挑战 `nonce`、签发及过期时间。最长一小时，且不晚于策略失效。若没有指定签认主体或未完成策略核准，只交接候选、构建记录与历史观测，保持待验。

## 三、由固定套件重新观测

实测签发人使用独立运行器，在受限实验环境验证真实候选。运行器独立核对工作区、构建输入、归档和实际装载字节、目标环境、测试计划与启动参数，前后复测。运行器只能接收本次随机数。受测应用不可取得密钥、签名能力、受信代码目录或对正式观测目录的写权限。签名端不启动 DSH。

先按[受控部署及采集流程](DEPLOYMENT.md)生成本轮 `observations.json`，同目录放置 `deployment.json` 原件。按照[Windows 证据约定](WINDOWS-AUDIT.md)复查独立采集签名、实际权限和入口。所有时间均为 Unix 毫秒。只有 `subject, nonce, startedAt, endedAt, desktop, checks, faults, permissions` 八个字段。原始记录及摘要文件分别不超过 1 MiB。核验时要求完整观测在挑战与第一份签名之间，三次主进程起止时刻不重叠，最后的 GPU 退出也必须在观测结束前。必须有同次运行的实际制品、环境、错误计数、两次主题下的主面板提交、具名测试摘要、原生故障和权限记录。每次验签重新推导，不允许事后把演练记录改成新挑战。

在固定观察回调内由受信保管方把该文件写到可信的新目录，确认来源、时间和权限，再调用 `gate.prepare(tgz, dir, registeredRequest)`。它核对已登记请求和完整原始观测后独占创建以下九份摘要。途中失败时保留现场、关闭该请求、重新观测。签发方对目录设只读并复查后才返回路径。

在只读快照内保存九个同名 JSON 文件，例如 `entry.json`。每份上限 1 MiB，外层精确包含 `nonce, artifact, host, client, build, suite, environment, dsh, version, passed, observation`。前九项必须与本次挑战和实测一致，`passed` 必须为布尔值 `true`。不得把历史结果重填新挑战。下表标有 `raw` 的行只包含绑定项目名和观测内容的摘要及列明的布尔字段。摘要按 SHA-256(JSON.stringify([项目名, SHA-256(JSON.stringify(原始观测))])) 计算，每份签认同时绑定原始观测和摘要文件的原始字节，摘要不得复用，布尔项必须全部为真。保管方留存可供复审的真实原始记录，交接材料仅含脱敏观测。

| 文件名 | `observation` 的要求 |
| --- | --- |
| `entry.json` | `raw, desktop, isolated, installed`，隔离 Desktop 装载确切候选 |
| `restart.json` | `raw, enabled, disabled`，恢复时分别验证启用和停用 |
| `failure.json` | `raw, injected, recovered, noReplay`，固定故障套件含恢复与无重放核查 |
| `cleanup.json` | 下述独立退出检查的完整脱敏记录 |
| `renderer.json` | `raw, rendered, noErrors`，真实渲染器观测 |
| `slots.json` | `raw, registered, disposed`，实际注册与清理 |
| `theme.json` | `raw, light, dark`，分别核验浅色和深色主题 |
| `checks.json` | 完整自动检查摘要。要求 `tests=pass` 且与策略一致，`fail,cancelled,skipped,todo` 均为 0，`upstreamVerified=14`，`locales` 与策略一致，`packageVerified=true` |
| `permissions.json` | `raw, managedPolicy, runnerIsolated, keyIsolated`，独立复查配置、执行和密钥边界 |

独立退出检查必须保留 [观察器](../../scripts/verify-desktop-exit.ps1)和启动器的完整输出。将脱敏后的 `signature, wrapperSHA256, attempts, launcher, verdict, exitCode` 放入 `cleanup.json` 的 `observation`。外层与启动器的 `signature` 均指本次构建输入指纹。要求如下。

- 三次启动按启用、启用、停用排序。每次核对安装状态、强停、隔离、完成、协议关联和空闲状态。原生日志必须只有被筛选出的 `started` 和 `workspace-ready`，不能出现退出请求或工作区失败。首轮至少 20 次完整装卸并跨过 135 秒观察窗口，再核对两种重启。逐步核验槽位和工具数量、样式、投影、清理次数、错误数与顺序。退出前后已有进程数一致。
- 必须明确传入 `-NoAssist` 并保留 `verdict.noAssist=true`。启动器、三个尝试及独立观察器的启动策略须全部一致。观察器时间线必须与强停时刻相符，且每次强停时都存在实际观察到的常规 GPU 进程。仅停用采集的模式不能出现禁用 GL 的进程。
- 独立退出码和 `verdict.launcherExit` 均为 0。要求 `observedPrimaries=3`、`gpuAssists=0`、`late=0`，并且 `nativeGpu, primaryOnly, unattendedClean` 均为真。`verdict.gpuMode` 必须与管理员明确选定的模式一致。不能用关闭 GPU、换渲染后端、正常退出、强停进程树或辅助清理代替原生主进程强停。
- `verdict.timeline` 对三次启动分别记录 `primary, exitMs, gpus`。各次均须实际观察到 GPU 进程，合计与 `observedGpu` 相等。每个样本有可核对的 `bornMs, endMs`，没有辅助清理，最晚在主进程退出后 5 秒结束。缺项、超时或仅有启动器成功均拒绝。

## 四、分开签名与复核

使用管理员部署的同一工具模块。下列片段分属两台受控签名端。`runPinnedSuite`、`signInspection` 和 `signAcceptance` 由各自操作员的独立系统提供。不得让来件选择函数、命令、目录或密钥。操作员对照原始测试记录作判断，拒绝时停止交接并通知控制端撤销。

```js
// 实测签发端。runPinnedSuite(nonce) 本次实测完成后返回只读观测目录。
import { releaseAuthority } from './release-attestation.mjs';
const gate = releaseAuthority(control, trustedPin, 'issuer');
const report = await gate.attest(tgz, registeredRequest, runPinnedSuite, signInspection);
```

将 `JSON.stringify(report)`、观测文件原字节和同一候选交给独立验收人。验收人通过自己的渠道取得策略、请求和原始记录，核对主体独立性、候选与实际执行范围，确认后才允许第二次签名。

```js
// 独立验收端。使用另一身份和另一密钥。
import { releaseAuthority } from './release-attestation.mjs';
const gate = releaseAuthority(control, trustedPin, 'approver');
const bundle = await gate.approve(tgz, recordsDirectory, report, signAcceptance);
```

两次回调分别接受工具生成的声明原字节，返回 64 字节 Ed25519 签名。可采用 [Node.js crypto 的 Ed25519 接口](https://nodejs.org/docs/latest-v22.x/api/crypto.html#cryptoverifyalgorithm-data-key-signature-callback)对应的原始消息签名，算法参数为 `null`，不预先哈希。工具不提供私钥文件入口。第一份声明绑定请求摘要、签发身份、公钥指纹、时间和九份文件摘要。第二份声明绑定请求及完整第一份签名回执。每次签名后立即复查输入、签名和时限。

把 `JSON.stringify(bundle)` 以 UTF-8 写为独立证明文件，限 64 KiB，保留字段顺序。结构为 `{request,inspection,approval}`，后两项各为 `{statement,signature}`。签名与检查文件分开交接，避免换行转换。签认工具不会创建生产密钥、伪造观察器、替代人工决定或提供读取任意“通过”文件后自动签名的命令。

## 五、离线核验、一次性消费与撤销

最终控制端使用自己的可信时间、策略摘要和原始登记目录。变量 `$records` 为观测目录，`$proof` 为证明路径。先只读核对，再由有权限的控制端决定是否登记一次消费。两个步骤均重新读取策略、制品和九份记录，逐层验签并检查时限。

```powershell
node "$tool" verify "$tgz" "$records" "$proof"
node "$tool" consume "$tgz" "$records" "$proof"
```

`verify` 可在有效期内重复，成功时 `verified=true, consumed=false`。只有 `consume` 成功才有 `consumed=true`。所有命令失败均返回非零退出码。证据仍在等待时，控制端可改用下列撤销操作，`$nonce` 来自本地登记的请求。

```powershell
node "$tool" revoke "$nonce"
```

签发端在启动观察前独占登记 `inspection`，验收端在签名前独占登记 `acceptance`。一旦中断或失败，撤销旧请求后重新发起，禁止删除标记重试。消费和撤销竞争同一个 `<nonce>.closed.json`，二者至多成功一个。已关闭请求不能恢复。密钥或策略撤销时，管理员先停止接受旧策略，冻结并清点未决项，再通过独立渠道轮换策略和指纹，重新登记挑战。已消费记录只保留历史事实。

本地防重放依赖 [Node.js 文件独占创建](https://nodejs.org/docs/latest-v22.x/api/fs.html#file-system-flags)和受保护的权威目录。不要使用网络共享、并行消费副本或可回滚的临时目录。离线节点无法自动感知外部撤销，执行最终操作前须同步可信的最新策略与撤销状态。若时钟、状态恢复、原始材料或独立主体存疑，停止消费并人工复核。

默认控制端只提供登记、复核、消费与撤销。签发端仅有 `prepare` 和 `attest`，验收端仅有 `approve`。接口分工不能替代操作系统权限。不能向普通工作区或签名端提供权威控制目录的写入权限。

`rehearse-signing.mjs` 在三个本机进程间测试临时双签。仅演练模式识别 `tiangong.dsh.rehearsal.v1`，控制端 CLI 和生产策略拒绝这种证明。此演练使用历史退出回执和八项合成摘要，不能导出生产签名包。

协议回归可运行 `node --test test/release-attestation.test.mjs`。测试只使用合成包和内存临时密钥，不启动真实 DSH，也不会留下有效签认。
