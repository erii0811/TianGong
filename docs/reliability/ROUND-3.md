# 天工 DSH 第三轮实测与交付记录

2026-12-25 · [设计索引](README.md) · [上一轮](ROUND-2.md) · [实机证明接入](LIVE-PROOF.md) · [脱敏观测](evidence/round-3.json) · [48 个故障单元](evidence/faults-round-3.json)

**暂缓正式发布。** 已在临时仓库取得真人原生批准，独立进程已对隔离 Host 的真实观测签名并完成回读。生产验收方尚未指定，Desktop 长测后的[独立退出检查](evidence/desktop-exit-round-3.json)也未通过。当前包保持 `0.2.0-alpha.1`。未修改日常 Desktop profile，未发布、推送或使用付费模型。

## 真人操作如何进入验收记录

[审批用例](../../scripts/human-approval.mjs)在独立 DSH Host、临时 Git 仓库和隔离 Edge 中运行。进入指定会话后，测试程序不再发出点击或键盘事件。[Host 探针](../../scripts/probe-human.mjs)只读取原生审批和工具事件。人工卡与自动注入的审批分开统计。

| 阶段 | 原生日志序号（调用、提问、决定、结果） | 新增提交累计数 | 观察 |
| --- | --- | ---: | --- |
| 无人应答对照 | 16、17、18、19 | 0 | 关闭前 1 次提问、0 次决定。关闭后持久记录为取消 |
| 真人拒绝 | 16、17、18、19 | 0 | 被拒绝的调用没有执行 |
| 真人允许一次 | 31、32、33、36 | 1 | 仅产生一个本地提交，父提交与树对象均匹配 |
| 换暂存内容后尝试复用 | 48、无、无、49 | 1 | 未再次取得批准，回到审查门禁，HEAD 不变 |

前两次尝试在首张卡选择了允许一次，各自的临时仓库产生一笔提交。用户确认点击了“允许一次”。脚本按预期拒绝把两次误序当成完整验收。第三组在全新仓库完成上述顺序，账本独立读回已消费一次和拒绝一次。原生操作证据可核，客户端没有提供可独立验证的实名身份，不能从中推导发布授权。唯一有效的例外是本次低风险、已审计的本地提交，不能豁免宿主拒绝、泄密、破坏性操作或高风险交付。

## 高风险验收怎样防止串用

- 现有工具管线在提交前按实际候选和受管工程计划识别高风险文件。即使只改一行、关闭日常提醒或开启静默，也不能通过软例外放行。相同文件落入多个高风险任务时拒绝自动核准。
- [Host 验证器](../../src/dsh/engineering/live-proof.mjs)支持单条或按任务分别配置的信任条目，缺失、重复匹配或范围不符时拒绝。核验时重算工作区身份、候选、审查和测试出处、负责人代次及两份实际运行产物。审查、测试和签发身份不能互相顶替。
- 对待验任务只在前置证据齐备时生成随机请求。验收方的套件、环境和观测摘要均受签名保护。合同引用具体证明。验收、概览、受管提交和安全收工重新检查有效性。上游高风险依赖证明失效会阻止相关任务计入已交付。
- 本轮隔离 Host 使用内存临时密钥，签发进程与 DSH 进程分离。固定的合成任务真实读取 1 行，独立测试通过 1 项。无证明时被拦，签发后可明确验收，移走文件后资格立即失效。第一次收工计入 1 项，换代后该项退回本地已验、交付未完。所有路径 `release=false`。密钥及测试签发脚本不在安装包中。
- 首次试验发现监听器与签发器重名，另一次同步等待故障进程导致回读失败。修正变量作用域并改为异步等待，随后完整跑通。签名覆盖合成任务和此次 Host 故障套件，未为当前插件的生产发行签字。桌面实测记录单独保存，不能把 Host 签名提升为 Desktop 等级。

## 故障注入与恢复

[强停用例](../../scripts/desktop-faults.mjs)使用已安装 DSH Desktop 0.3.0-rc.1 附带的真实 Host，Node v24.22.3。父进程根据独立标记确认故障点，强停自己创建的进程，再从磁盘和原生服务读取状态。审批由脚本作答，模型为离线路由。

| 场景 | 观察到的事实 | 判定 |
| --- | --- | --- |
| 同条件无故障对照 | 后继读 1 次，收工成功，消耗 1,536，保留 3,200 | 建立文件和预算基线 |
| B08 注册后、创建返回前 | 注册时尚未形成持久会话，重启查无目标。原请求重送两次，无第二次创建，旧写成功 0 次 | 保持待核，禁止盲目创建 |
| B08 显式刷盘对照 | 只在探针内调用原生 flush，重启可定位原会话，复用同一目标 | 恢复，不能据此认定默认路径已落盘 |
| B09 接管提交后、HTTP 响应头发出前 | 连接中断，两次重送合计仅 1 次创建、1 次恢复。旧根 2 次写入均失败，后继读 1 次并收工 | 恢复，预算与文件同对照 |
| B04 审批消费后、命令执行前 | 提问 19、决定 20。重启后新增提交 0、再次审批 0、未决 2 项 | 已消费，不自动退还，不重放 |

独立运行 12 组对照和 48 个故障注入单元，19 项恢复、15 项拒绝、14 项保留待核。通过判据包括安全拒绝和保留未知。48 个单元属于受控进程与服务夹具，以上四次真实 Host 强停为另外一层实验。禁止把四组真实强停宣称为 48 组 Desktop 强停。处于待核状态的工程应先核对原生持久会话、精确调用和 Git 结果，再由负责人显式接管。缺少事实时继续冻结。

## 真实桌面与插件生命周期

[桌面验证程序](../../scripts/desktop-lifecycle.mjs)启动已安装的 Windows Electron 主程序，在全新的 HOME、DSH_HOME、桌面 profile 和 Chromium 用户数据目录内装载候选包。测试专用的 Cordis 观察器通过原生 `pluginManager.setBundleEnabled` 改变插件启用状态，读取公开 `slots.snapshot()`、工具服务、会话投影和受保护的探针 RPC。不连接日常客户端，不使用远程调试接口。样式由插件自己的挂载与清理代码报告是否连接，观察器不访问宿主 DOM。清理通知是内存中的 Cordis 信号，未写入会话日志。没有观测到私有调度队列的深度。

| 观察项 | 启用 | 停用 | 再启用 |
| --- | ---: | ---: | ---: |
| 目标槽位占用 | 10 | 0 | 10 |
| 目标工具 | 10 | 0 | 10 |
| 用量投影 | 可读 | 不存在 | 可读 |
| 自有样式引用和连接状态 | 1、连接 | 0、断开 | 1、连接 |
| 受保护的探针 RPC | 可达 | 不可达 | 可达 |

首轮连续试验在第 3 次停用后窗口退出，完整性断言失败。随后发现独立于实验的 Desktop 进程。默认命令仍要求宿主空闲，增加了 `--isolated-instance`，记录已有进程号并逐次验证新进程、临时目录、观察器、协议关联和退出清单。只持有本次启动的子进程句柄。原有实例不作为测试目标。

随后一组已跑完 20 个完整装卸周期，20 次 Host 停用均收到清理完成通知，插件计数符合上表。强停主进程后一个 Electron GPU 进程仍在运行，退出检查正确报错。核对程序绝对路径、已退出的父进程、GPU 类型和唯一的实验用户目录后，单独结束该实验进程。这次运行按失败保留。

最终候选又完成 20 个周期，随后分别在启用、停用时强停并重启。启用状态恢复为 10 个槽位和 10 项工具。停用状态重启后为 0，再启用恢复为 10。长测结束时再次单独清理了同一临时实例的一个 GPU 子进程，清理发生在启动器等候期间。因此即使启动器返回成功，回执也明确记录 `automaticZeroResidual=false`。两次异常是直接强停 Electron 主进程后观察到的现象。没有证据能将其单独归因于插件，插件也不能接管或终止宿主进程。

[独立退出检查](../../scripts/verify-desktop-exit.ps1)在测试进程外核对每次启动的程序路径、父子关系、创建时间和全新用户目录。只对已退出实验父进程遗留的专属 GPU 子进程做超时清理。只要需要辅助清理、未观测到三次启动，或启动器本身失败，即返回非零状态。这个检查不注入插件，不会随包发出。生产验收应从该检查的最终退出状态判定，不能单独摘取启动器的成功字段。

第三组长测使用独立退出检查，结果为**未通过，退出码 2**。三次启动均被识别。20 次热停用时，工具、样式、投影、槽位和探针回到停用状态，20 次服务清理通知均成功。强停主进程后，需要一次 GPU 辅助清理。随后启用与停用两种状态的再次启动均符合预期。启动器返回 0，独立检查判定 `unattendedClean=false`。试验前记录的 5 个既有进程仍在，新增试验进程为 0，本次临时 profile 已移除。详见[逐次观测](evidence/desktop-exit-round-3.json)。

桌面进程隔离使用 [Electron 的应用数据目录和单实例机制](https://www.electronjs.org/docs/latest/api/app)，运行前后核对 DSH 协议关联。没有把 UI 计数扩展成主题视觉验收、付费模型对照、所有系统进程为零或全设备可靠性证明。

## 回归、预算与回退

| 验证项 | 结果与边界 |
| --- | --- |
| 自动检查 | 447 项通过，14 个上游原样文件一致，867 个双语键对齐，构建和包检查通过。未改变运行时依赖 |
| 继承矩阵 | 106 行关联 200 个具名测试，48 契约、4 实录、20 实机、26 替代、5 受限、3 可选。两次七页 UI 分别核验原根和检查点，版本 96 → 98。并行运行时曾在第二轮搜索结果等待 8 秒超时，保留失败观测，重新单独跑两次均命中索引，浏览器错误 0 |
| Host 装卸与存储 | 20 轮原生 Cordis 挂载、注销，工具 0 → 10 → 0，RPC 移除。storageDomain 旧 → 新 → 旧 → 新，3 次重启保持内容和置顶状态。后备 JSON 的两份回执、三条记忆和设置均保持，未重放中断操作 |
| 资源预算 | 初始 32,000 Token，预留 10% 收工。本轮全部使用离线模型。每张人工卡最多 5 分钟，单个强停 Host 最多 100 秒，固定签发套件上限 240 秒，签名最晚在挑战后 1 小时失效 |
| 暂存检查 | 每个规模 24 对热样本。0、1、100、1,000 文件的 P95 分别为 310.95、311.32、473.32、805.91 毫秒。单文件 P99 为 338.62 毫秒。只对单文件应用 350 / 500 毫秒预算，其他规模为观察数据 |
| 性能解释 | 1,000 条记忆提醒热采样 P95 为 10.90 毫秒。两个旧守卫与新规则均非完全等价，不能把基准结果换算为生产节省率。九任务真实模型成本对照未获专项授权，未计费、未宣称收益 |
| 离线候选 | 1,013,723 字节，解包比对 108 个文件。用解出的 Host 再跑三次启动，批准后仅一个提交，后继无重复，原根两次被拒，重新开工成功。安装包不含签发器、私钥、验证脚本、临时 profile 或原始日志 |

候选包为 `erii0811-tiangong-dsh-0.2.0-alpha.1.tgz`，SHA-256 为 `31623bc8f16b28e120b6c03d5183494df396c70e6c0d0d716e324dd50d31648e`。Host SHA-256 为 `7f6ec666bba87d8e0f006fadd37e83f4e89a30e1ee38427949e7ea77e748c3d7`，Client SHA-256 为 `8a601e09672b02b75e01bb4892336c1776d1ba4623140728172e3a5589a5b6c6`。

早期千会话冷扫描随四个测试文件并发执行，三次失败观测为 459.23、383.54、389.48 毫秒。单独连续运行分别为 232.00、236.26、244.22 毫秒。将测试文件串行化后，完整 447 项用时约 102 秒，该项冷读 213.20 毫秒、热读 15.79 毫秒、增量 16.34 毫秒。门槛保持冷读小于 300 毫秒，热读与增量各小于 50 毫秒。该调整降低测试间的 I/O 竞争，未改变产品运行时并发或承诺所有负载都满足同一延迟。

初次联验的输入指纹为 `17da81c7…`。其后只修改不随包发布的 `scripts/desktop-lifecycle.mjs`，验证进程隔离的输入指纹为 `da6d3a1a…`。之后将 npm 测试文件并发度从 4 调整为 1，最终输入为 `e8785341…`。这三次构建的 Host、Client 字节一致。最终包相对首次解包的 108 个文件仅 `package.json` 中的测试命令有变化。独立记录对应的完整输入指纹，保留原始真人和强停记录，不将其改标为新运行。

## 如何复测

按[实验约束](EXPERIMENTS.md)建立纯临时的 `<lab>/plugin` 副本，旁边放 `tmp`、`browser`。设置独立 HOME、USERPROFILE、DSH_HOME、APPDATA、LOCALAPPDATA、TEMP、TMP、TMPDIR、Git 和 npm 配置，使用随桌面安装的原生 Host。浏览器依赖仅位于实验目录，禁止将脚本指向日常 profile。脚本包括目录、构建和身份断言。下面的 `$desktop` 为 DSH 安装目录。

```powershell
npm.cmd run check
node scripts/verify-faults.mjs
node scripts/human-approval.mjs "$desktop"
node scripts/human-approval.mjs "$desktop" --manual
node scripts/desktop-faults.mjs "$desktop"
& .\scripts\verify-desktop-exit.ps1 -Desktop $desktop -Soak
```

默认在没有其他 Desktop 进程时运行。如需与其他实例并存，使用 `-IsolatedInstance`。它只允许既有 PID 留存，要求新进程独立且实验目录全新。不要关闭试验窗口或手动干预进程。

已有 tgstage7 标准夹具时，在原有的 `--exercise --index --proof-positive` 调用上附加 `--live-proof`，并用该夹具生成的原主会话 ID 做 `--resume-root`。首次执行、恢复、原生套件和 GUI 长测应分开运行。保留每次结果，不能把依赖文件或配置不匹配的旧结果拼成一次验收。

## 复核归档签名

下面的校验仅复查本轮实验的临时公钥指纹、挑战、前置时限和四项原始观测的摘要。它不会在过期后授予许可。正式验收须从独立信任渠道核对签发方和候选本身。可在仓库根目录运行下列 PowerShell 命令，无需安装依赖。

```powershell
@'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash, createPublicKey, verify } from 'node:crypto'
const record = JSON.parse(readFileSync('docs/reliability/evidence/round-3.json','utf8'))
const {config,request,envelope,nativeFaults} = record.finalSignatureExperiment
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const encode = value => Buffer.from(JSON.stringify(value))
const publicDer = Buffer.from(config.publicKey,'base64')
const key = createPublicKey({key:publicDer,format:'der',type:'spki'})
const issuedBy = 'ddf82c4ed6d390050446915b508adcd323d39c06f16552a49b1eefb0cd51c13a'
assert.equal(key.asymmetricKeyType,'ed25519')
assert.equal(hash(publicDer),issuedBy)
assert.equal(request.issuer,issuedBy)
assert.equal(request.profile,'tiangong.dsh.live.v1')
assert.equal(request.scope,'host')
assert.equal(request.host,record.sha256.host)
assert.equal(request.client,record.sha256.client)
const {statement,signature} = envelope
assert.equal(hash(encode(request)),statement.request)
assert.ok(verify(null,encode(statement),key,Buffer.from(signature,'base64')))
assert.ok(request.issuedAt<=statement.start && statement.start<=statement.end && statement.end<request.expiresAt)
const rows = nativeFaults.rows
const samples = [rows[0],rows[3],[rows[1],rows[2],rows[4]],rows.map(r=>[r.boundary,r.cleaned])]
assert.deepEqual(statement.checks,['entry','restart','failure','cleanup'].map(
  (name,index)=>[name,'pass',hash(encode(samples[index]))]))
console.log('Archived Host evidence matches the fixture key and four observations.')
'@ | node --input-type=module
```

## 正式发布还缺什么

1. 指定独立验收主体、可验证的公开密钥指纹、工作区、验收套件、构建与环境策略。由该主体对真实发行候选执行固定的 Desktop 套件，包含渲染、槽位、主题和故障恢复。私钥留在验收方，插件只接收公钥及签名证明。真人临时审批不提供发布签字。
2. 用生产隔离部署复核管理配置和运行器权限边界。需要九任务付费模型对照时，由所有者授权模型和支出上限。未授权前保持离线，禁止将占位模型测量当作成本证据。
3. 复核 Electron 主进程强停后的 GPU 残留。对可发布的目标宿主重跑 20 轮、两种重启状态及独立退出检查，要求 `gpuAssists=0` 且 `unattendedClean=true`。禁止将实验进程的兜底清理搬入生产插件。归档实机签认、复查预算、完成发布决策后另行授权发布。当前没有推送、发版或安装到日常 Desktop 的动作。

Swarm 三个分工均返回结果。原生协作通道未提供可核对的轮次标识，看板仍为待核，没有补造验收或用量。脚本运行、文件摘要与原生事件序号另行提供。

自动审批策略拒绝了早期桌面启动命令和部分诊断清理命令，仅返回 `blocked by policy`。桌面验证后改用新建用户数据目录、进程环境白名单与精确子进程句柄。部分早期诊断目录保留在 Windows 临时目录 `tg-design-d949067` 和 `tg-native-39e0fcd3` 下，包含合成会话、临时仓库与到隔离副本的连接点，不随包交付。旧实验目录未作为生产安装使用。
