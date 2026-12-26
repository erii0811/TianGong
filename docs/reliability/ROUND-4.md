# 天工 DSH 第四轮发布评估

2026-12-25 · [设计索引](README.md) · [上轮记录](ROUND-3.md) · [三组对照方法](DESKTOP-GPU.md) · [签认操作手册](RELEASE-SIGNING.md) · [本轮实验摘要](evidence/round-4.json)

**暂缓正式发布。** 本机默认启动的三组强停均失败。在原版宿主上仅跳过 DX12 信息采集，三组均通过。管理员尚未选定目标启动策略，生产签认尚未取得。候选版本保留 `0.2.0-alpha.1`，未修改用户日常 profile，未对外推送或发布。

## GPU 残留的来源

固定 Windows、DSH Desktop 0.3.0-rc.1、同一实验观察插件和相同的天工运行文件。对照与干预组使用同一份上轮 Host、Client，先隔离宿主因素，再用新候选做长测。观察器的版本和实际运行文件摘要分别记录。六组均等候 135 秒，确认原生日志已进入工作区，随后只强停主进程。

| 天工状态 | 默认启动，常规 GPU 退出延迟 | 第二进程出生时刻 | 第二进程在强停后的存活时间 | 跳过 DX12 采集，常规 GPU 退出延迟 |
| --- | ---: | ---: | ---: | ---: |
| 未安装 | 22 ms | 120.301 s | 10.637 s 后由观察器清理 | 28 ms |
| 已安装、停用 | 22 ms | 120.321 s | 10.921 s 后由观察器清理 | 25 ms |
| 已启用 | 21 ms | 120.314 s | 11.085 s 后由观察器清理 | 18 ms |

[六组及两个排除样本](evidence/desktop-controls-round-4.json)保留了装载状态、实际观察值、系统进程时间线和主进程退出方式。默认组独立返回 2，三组各清理一次。干预组全程禁止清理，三组各只有一个常规 GPU 进程，均返回 0。另一次初探在预定强停前出现正常退出事件。首次带开关试跑虽观测正常，但 PowerShell 成功分支未显式返回 0。修正退出码后从头重跑干预组，两个早期样本均未计入六组。

留下的进程符合本机 Chromium 152 的 [120 秒 DX12 信息请求](https://github.com/chromium/chromium/blob/152.0.7977.169/content/browser/gpu/gpu_data_manager_impl_private.cc#L669-L738)和[专用采集参数](https://github.com/chromium/chromium/blob/152.0.7977.169/content/browser/gpu/gpu_process_host.cc#L1348-L1365)。未装天工也能复现。宿主强停时，负责接收采集回调和请求结束子进程的主进程已消失。实测定位到采集路径，未定位特定驱动内部调用。详见[复现、干预边界和回退](DESKTOP-GPU.md)。

[启动器](../../scripts/desktop-lifecycle.mjs)只在实验参数明确选择时传入 `--disable-gpu-process-for-dx12-info-collection`。[独立观察器](../../scripts/verify-desktop-exit.ps1)核对实际参数、每次启动、进程身份和 5 秒截止线。新开关会减少设备信息采集。插件本身没有权限也不应在载入后代改宿主启动策略。没有使用禁用 GPU、替换渲染后端、强停进程树或退出后补清理等方法通过验收。

## 本轮工程变更

- [提交守卫](../../src/dsh/guards/safety-guard.mjs)在日常审查和仓库卫生同时关闭时仍检查高风险任务的实机资格。保留原生宿主决定、隐私和一次授权边界。
- [依赖绑定](../../src/dsh/engineering/claims.mjs)纳入所有受保护祖先的合同和证明引用。上游换证即使文件不变，下游仍须复核。[生成挑战前](../../src/dsh/engineering/delivery.mjs)先核对前置条件。
- [实机证明 v2](LIVE-PROOF.md)固定环境、制品、启动策略和实际安装的 Host 与 Client。旧证明须重签。Desktop 的签发方复核三次原生日志和完整进程记录，插件验签时复核签名内的清理结论。
- [独立发行签认](RELEASE-SIGNING.md)固定五个主体和两把独立公钥，检查真实包、运行器、九份观测和挑战期限，先由实测方签发，再由验收人复核。消费与撤销竞争同一终态。消费成功也不会自动发版。独立性仍依赖外部身份登记、密钥隔离、可信时钟和单一受保护的消费端。
- 真实候选配临时测试策略时，缺少观测触发拒绝，签名回调 0 次。重复签发和撤销后再试均被拒。合成正例仅核验协议。未为本候选制造任何生产签名。

## 候选包和回归

[未签认清单](evidence/candidate-round-4.json)给出实际包、安装入口、宿主及主要工具的 SHA-256。发行输入指纹 `86e140883aaf3b76befb9b1763559f4423146cca8a7886a8c7133ded411cd92a`。本地离线包为 `.tmp/reliability-86e14088/erii0811-tiangong-dsh-0.2.0-alpha.1.tgz`，1,015,182 字节。解包后 108 个文件逐字核对。签发工具、测试凭据和观察器均未装入包。

| 验收项 | 本轮证据 |
| --- | --- |
| 自动检查 | 隔离副本 `npm run check` 通过 458 项，失败、跳过、取消、待办均为 0。上游 14 个文件和 867 个双语键通过 |
| [故障单元](evidence/faults-round-4.json) | 4 个独立观察脚本，12 个正常对照和 48 个故障单元。按预期恢复 19、拒绝 15、保持不确定 14。使用真实进程与磁盘并配服务夹具，不能等同于 48 次真实 Desktop 强停 |
| 回退 | JSON 后备存储升级、退回、再升级保留两份回执、三条记忆、设置与检查点。启动前后中断均未自动重放 |
| 性能门槛 | 千会话冷读 173.20 ms、热读 15.36 ms、增量 14.64 ms，门槛分别为 300 / 50 / 50 ms。千条记忆提醒热采样 P95 为 9.67 ms |
| Git 暂存 | 每档 24 对热样本。0、1、100、1,000 个文件的 P95 为 147.29、300.63、414.48、696.68 ms。单文件 P99 为 301.35 ms，单文件 350 / 500 ms 预算通过。其他规模为观测值。旧守卫语义不同，不换算生产节省率 |
| [Desktop 独立退出](evidence/desktop-exit-round-4.json) | `skip-dx12-info` 下 20 次停用再启用，3 次主进程强停，独立退出码 0。20 次 Host 清理通知完整。未进行 20 次冷启动强停 |
| 实际进程延迟 | 三次主进程分别存活 169,002、13,068、13,331 ms。各观察到一个常规 GPU 进程，强停后分别在 26、20、29 ms 自行退出。禁止辅助清理，超时 0，清理 0。既有进程 5 → 5，新增 0 |
| 重启 | 首次强停后启用状态恢复。第二次先停用再强停，重启为停用，随后重启用成功。装载时槽位和工具各 10，样式 1，投影可用。热停用时槽位、工具、样式为 0，投影缺席。冷停用首次没有样式通知，记 null |
| 隔离 Host 实机 | 一个正常对照和四个强停注入均符合预期。B08 仅注册还未持久化时保留不确定状态，落盘后能够接管。B09 已接管但响应丢失，两次重送仍只创建一次、恢复一次，旧负责人两次尝试均未产生越权写入。B04 放行已消费但工具未运行时保留不确定状态，提交 0 次 |
| 任务证明 | 原根恢复后取得本地审查和测试回执。缺签时被拦，独立进程运行固定套件，临时密钥签名后可以明确验收。移走证明即失效，换代后已验 1 → 0、未完 0 → 1。未授予发布资格 |
| 继承矩阵与界面 | 106 行关联 200 个具名测试。48 行契约、4 行实录、20 行实机、26 行替代、5 行受限、3 行可选。两次七页界面均命中索引，浏览器错误 0，原主会话与检查点恢复，修订 103 → 105 |
| 存储和生命周期 | 原生 Cordis 另跑 20 轮，逐次检查停用后工具归零、路由返回 404 或 405。storageDomain 旧 → 新 → 旧 → 新，三次重启后置顶与内容不变。Desktop 观察器仅判探针可用性，具体路由移除由此独立检查覆盖 |
| 解包实测 | 解包后配独立夹具启动三次 Host。原生审批由脚本应答，拒绝、允许一次、尝试复用后分别累计 0、1、1 笔提交。暂停和换代后旧会话写入被拒，重复创建 0，后继读取 1 次，重启后可收工并重开。未计为本轮真人审批 |

## 本地复查候选与独立观察器

以下 PowerShell 在仓库根目录运行，要求本次离线候选包仍在。逐一比较实际工具摘要、重算包及两个入口、重新核验所有 Desktop 步骤，并测试默认启动策略和上轮失败记录均被拒绝。此步骤只复核已归档证据。生产控制端应使用独立安装及其可信策略。

```powershell
@'
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { checkExit, inspectRelease } from './scripts/release-attestation.mjs';
import assert from 'node:assert/strict';
const evidence = name => JSON.parse(readFileSync('docs/reliability/evidence/'+name+'-round-4.json','utf8'));
const inventory=evidence('candidate');
const {build,...expected}=inventory.candidate;
const tgz='.tmp/reliability-'+build.slice(0,8)+'/erii0811-tiangong-dsh-'+expected.version+'.tgz';
assert.deepEqual(inspectRelease(tgz),expected);
for (const [name,sha] of Object.entries(inventory.components)) assert.equal(createHash('sha256').update(readFileSync('scripts/'+name)).digest('hex'),sha);
const policy={subject:{build},wrapperSHA256:inventory.components['verify-desktop-exit.ps1'],gpuMode:'skip-dx12-info'};
const record=evidence('desktop-exit');
checkExit(record,policy);
assert.throws(()=>checkExit(record,{...policy,gpuMode:'default'}));
assert.throws(()=>checkExit(JSON.parse(readFileSync('docs/reliability/evidence/desktop-exit-round-3.json')),policy));
console.log('Candidate and Desktop observations verified. No production signature.');
'@ | node --input-type=module
if($LASTEXITCODE){throw 'observation mismatch'}
```

本轮 Host 正例的 `artifact` 是隔离夹具的清单摘要与两个入口摘要的组合，`environment` 取本机 app.asar 摘要。证明只对应合成任务。正式发行必须使用确切 tgz 和生产环境清单。以下复查仅核验当时四项观测和临时公钥，不延长有效期。

```powershell
@'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash, createPublicKey, verify } from 'node:crypto'
const record = JSON.parse(readFileSync('docs/reliability/evidence/round-4.json','utf8'))
const {config,request,envelope,nativeFaults} = record.finalSignatureExperiment
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const encode = value => Buffer.from(JSON.stringify(value))
const publicDer = Buffer.from(config.publicKey,'base64')
const key = createPublicKey({key:publicDer,format:'der',type:'spki'})
const issuedBy = '8db25c457d7c3bfb7f037b1dd9293d421af1e9ae4ea3e14bbafb7df4c437cd19'
assert.equal(key.asymmetricKeyType,'ed25519')
assert.equal(hash(publicDer),issuedBy)
assert.equal(request.issuer,issuedBy)
assert.equal(request.profile,'tiangong.dsh.live.v2')
assert.equal(request.scope,'host')
assert.equal(request.environment,config.environment)
assert.equal(request.artifact,config.artifact)
assert.equal(envelope.statement.environment,request.environment)
assert.equal(envelope.statement.exit,null)
assert.equal(nativeFaults.signature,record.sha256.build)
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

## 仍由所有者或其授权方完成

1. 选定要支持的 Windows 启动方式。要求原样启动时，继续阻止该环境发布，等待目标宿主修复后重测。允许跳过 DX12 信息采集时，由管理员覆盖目标启动、重启和更新入口并验明开关。只准按获批范围作结论。
2. 指定互相独立的构建、审查、测试、实测签发和验收主体。管理员固定真实制品、环境、套件、两份公钥指纹、时钟与不可回滚的唯一消费端。密钥由各自保管方控制，无需发给插件或聊天。
3. 由独立团队对确定的发行件按[手册](RELEASE-SIGNING.md)在生产隔离端发起新挑战，采集九项新证据，含真实浅色和深色主题、渲染、权限边界和无辅助强停。复核双签及撤销状态后一次消费。更改版本、重新打包或更换目标环境均重新签认。实际发布另行授权。
4. 如需九任务付费模型成本对照，另授权模型与费用上限。本轮只用离线模型。第三轮的真人操作只证明当时的一次授权，不会作为当前候选的新签字。

Swarm 的独立任务分别负责对照设计核查、签认工具和门禁审查。三份原生结果均已返回。协作通道没有提供可核对的派发轮次标识，看板三项保持待核。未将看板状态计作工程证据。隔离合成夹具与诊断日志保存在本机临时实验区，不随包分发。
