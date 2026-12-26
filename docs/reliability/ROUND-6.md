# 第六轮 Windows 入口、权限与发布验收

2026-12-25 · [部署](DEPLOYMENT.md) · [实测交接单](WINDOWS-AUDIT.md) · [双签与消费](RELEASE-SIGNING.md) · [候选](evidence/candidate-round-6.json) · [汇总](evidence/round-6.json)

**暂缓正式发布。** Windows 本机隔离验证已完成。桌面图标、开始菜单和协议当前仍可能绕过受管参数。真实登录自启动、升级拉起、生产权限和独立签认缺少受信实测。未替换日常入口、改写日常 profile、登记自启动、更新宿主或公开发布。

## 验收对象和实机结果

保留 `0.2.0-alpha.1`。候选在 `.tmp/reliability-44ed9927/erii0811-tiangong-dsh-0.2.0-alpha.1.tgz`，摘要 `09062592ef76de9b3c1ab3ab4f1b4aac8696fb82c5738216769880672ad83f78`。第六轮改动集中于操作员工具、测试和文档。复用同一包，在新目录按 108 个文件重验。将 PowerShell 纳入构建指纹后得到 `44ed9927776a5980db44aaa285dc61167928692fe1572d91cb8967138a70ad43`。[部署清单](evidence/deployment-round-6.json)原字节摘要 `16b86333955def0f274b55f16cb32138a7f4e7018986d60d9fbdb67a723d75ec`。候选清单只用于交接，实验室摘要不能自行晋升为生产信任根。

| 入口或验收项 | 实测与边界 |
| --- | --- |
| [受管冷启](evidence/windows-entries-round-6.json) | Windows 真正执行已固定摘要的快捷方式。额外的 GPU 策略只有关闭 DX12 信息采集。测试另加隔离 userData 和阻断外联参数。进程父子关系、路径、启动时刻、原生命令行、工作区就绪和客户端挂载均复查 |
| 再次激活与重启 | 重复启动进程退出，原主进程存活且没有第二套插件注册。强停后经同一入口重新启动，获得新进程和工作区。未验证已有非受管实例的接管，未执行系统重启 |
| 自启动、更新 | 在隔离目录中运行启动文件夹副本，再从已固定的入口冷启并附加 `--updated`。两项均通过，登录触发和真实安装器回拉各为待验。四次入口试验中 GPU 自退延迟依次为 27、42、26、26 ms |
| 异常与复测 | 一次预试在首次重启时，工作区已就绪，随后日志记录退出请求，客户端只到 client，未计为通过。来源未定。预试重跑和冻结版本各完成四次。自动审批策略拒绝递归清理该次中断现场，已解除两个临时目录链接，副本保留在本机临时实验目录 `tg-electron-El8rMk`。成功试验的目录均由启动器自行回收 |
| 快捷方式与权限 | 缺文件、缺外部摘要、仅描述改变、关闭整个 GPU、目标错配均被拒绝，无异常文件被执行。临时样本上读写对照成功，显式拒绝生效且内容不变，恢复读写成功并清理样本。单一身份有恢复权限，尚无跨账户的生产结论 |
| [独立退出观察器](evidence/desktop-exit-round-6.json) | 20 轮热停用再启用，槽位和工具各 10 → 0 → 10，样式 1 → 0 → 1，投影清除再注册，面板两种主题均通过。另验证启用和停用后重启。三次强停分别在 177545、20665、19037 ms，GPU 自退延迟 41、28、32 ms。零辅助、零超时，前后已有进程各 5 个。20 轮指装卸次数，独立主进程强停共 3 次 |
| [自动检查](evidence/checks-round-6.json) | npm run check 通过，466 个用例零失败、零跳过。上游原文 14 个，双语键 867 个。隔离副本与工作区 198 个输入逐字一致。修复试验期间发现的 PowerShell 语法错误，并加入 Windows 自动解析检查 |
| [故障注入](evidence/faults-round-6.json) | 12 个基线和 48 个故障单元均符合预期。19 个恢复，14 个保留不确定状态，15 个拒绝，使用 4 个进程级观察器。与生产机器签认分开计数 |
| 原生交付 | 在预部署包的隔离副本中以原生审批服务测试脚本作答。拒绝后 0 笔提交，允许一次后 1 笔，重复请求后仍为 1 笔。旧负责人和重启后的失效写入均拒绝，交接零重复。独立存储验证完成 20 轮装卸、3 次重启。真人操作沿用[第三轮记录](ROUND-3.md)，本轮未新增真人放行 |
| [双签演练](evidence/rehearsal-round-6.json) | 三个本机进程使用临时密钥，校验双签、换包、签名和证据改动、一次消费及撤销。退出观测为回放，另八项是合成数据。生产端拒绝演练。生产签名数为 0，未消费生产凭据 |
| 任务级实机与继承矩阵 | Host 控制组和四个中断点均通过。临时 Ed25519 回执已独立复算验签并检查撤销。两次隔离运行从修订 117 恢复至 119。106 项关联 200 个具名测试，包括 48 项契约、4 项实录、20 项实机、26 项替代、5 项受限、3 项可选，保留各自覆盖级别 |

## 宿主入口调查

目标为 Windows x64，DSH Desktop 0.3.0-rc.1，Electron 44.11.5，Chromium 152.0.7977.169。以下行号对应[本机部署清单](evidence/deployment-round-6.json)中的安装版 `resources/app.asar`，只读检查，不能直接外推到其他版本。

- `lib/main.js` 20510–20516 的重复启动路径会转交已有实例。已有进程若通过默认入口启动，再点受管快捷方式不足以证明该进程获得新参数。25478–25503 的 Windows 托盘只有打开和退出，27073–27085 的关闭可转为隐藏。25896、26944–26954 的重启入口受开发模式限制，25621–25624 的异常恢复调用 `app.relaunch`。没有从发布版插件直接操作这些内部接口。
- 27251–27255 启动时注册协议。只读盘点在用户桌面和开始菜单各发现一个同名快捷方式，目标正确但没有批准参数。协议也是默认命令。用户和公共启动文件夹、两个 Run 项没有发现匹配名称。盘点前后一致，覆盖范围不包含所有别名、计划任务或其他用户。
- 21031–21040 的安装链走 `quitAndInstall(true,true)`。`node_modules/electron-updater/out/NsisUpdater.js` 107–131 向安装器传入 `--updated /S --force-run`。25933、27144–27148 处理升级后唤起。没有证据证明安装器回拉新版首进程会带上指定的 GPU 策略。需要安装器实测及受管环境或宿主维护方解决绕行问题。当前未找到对插件开放的全局启动参数或登录注册服务。

## 发布前的决定和责任人

1. **环境与时间窗口**。由所有者提供可回退的专用 Windows 测试账户或机器，授权管理员配置受管入口、登录自启以及必要的注销、重启和真实升级。请指定可信升级源和前后版本。若此次更新改变目标 EXE 或 ASAR，重做预部署和验收。不要在日常 profile 操作。
2. **权限和独立主体**。指定管理员、实测签发人、独立验收人，核对构建、审查和测试身份。管理员部署互相隔离的控制、运行和审计服务，接入两名签认人的独立密钥服务与可信时间。按[交接单](WINDOWS-AUDIT.md)完成四个拒绝试验、五个实际入口和四个旁路验证。只需交接受信公钥指纹与脱敏证据，切勿提供私钥、密码或令牌。
3. **当次签认**。旧协议只检查拒绝标签和摘要，签认标记也与消费账本共用目录。v3 分开三个目录，核对部署原件、入口摘要、观察时间、机器签名、角色和具体拒绝对象。两位操作员在新挑战有效期内分别复查、签发和签认，控制端复验与一次消费。临时密钥、历史日志、模拟登录及标志位均不能替代。生产审计服务仍需由外部接入。
4. **发布授权**。待前述证据齐备，再由所有者对确切版本、制品摘要和发布渠道单独授权。即使成功消费，也不自动发布。

## 离线复核

在仓库根目录用 PowerShell 7 执行。检查候选、工具、退出观测、入口、故障记录和演练，随后复核临时 Host 证明。只校验本次归档的一致性，不生成生产资格。

```powershell
@'
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { checkExit, inspectRelease } from './scripts/release-attestation.mjs';
import assert from 'node:assert/strict';
const evidence = name => JSON.parse(readFileSync('docs/reliability/evidence/'+name+'-round-6.json','utf8'));
const inventory=evidence('candidate');
const {build,...expected}=inventory.candidate;
const tgz='.tmp/reliability-'+build.slice(0,8)+'/erii0811-tiangong-dsh-'+expected.version+'.tgz';
assert.deepEqual(inspectRelease(tgz),expected);
for (const [name,sha] of Object.entries(inventory.components)) assert.equal(createHash('sha256').update(readFileSync('scripts/'+name)).digest('hex'),sha);
const policy={subject:{build},wrapperSHA256:inventory.components['verify-desktop-exit.ps1'],gpuMode:'skip-dx12-info'};
const record=evidence('desktop-exit');
checkExit(record,policy);
assert.throws(()=>checkExit(record,{...policy,gpuMode:'default'}));
assert.throws(()=>checkExit(JSON.parse(readFileSync('docs/reliability/evidence/desktop-exit-round-5.json')),policy));
const mode=evidence('deployment');
const digest=x=>createHash('sha256').update(x).digest('hex');
assert.equal(digest(readFileSync('docs/reliability/evidence/deployment-round-6.json')),inventory.environment);
assert.equal(record.launcher.environment,inventory.environment);
assert.deepEqual(mode.args,['--disable-gpu-process-for-dx12-info-collection']);
for(const key of ['host','client','artifact']) assert.equal(record.launcher[key],expected[key]);
const checks=evidence('checks'), demo=evidence('rehearsal');
assert.equal(record.launcher.challenge,record.verdict.challenge);
assert.equal(checks.nonce,record.launcher.challenge);
assert.equal(checks.cases.length,inventory.tests);
assert.equal(new Set(checks.cases).size,inventory.tests);
assert.equal(demo.exitSHA256,digest(readFileSync('docs/reliability/evidence/desktop-exit-round-6.json')));
assert.ok(demo.doubleSignatureVerified && demo.productionRejected && demo.rehearsalOnly && !demo.release);
for(const a of record.attempts)for(const x of a.observations.filter(r=>r.step==='mounted')){
  assert.equal(x.panelErrors,0);
  assert.deepEqual(x.themes,['light','dark']);
}
const routes=evidence('windows-entries');
assert.equal(routes.signature,build);
assert.equal(routes.challenge,checks.nonce);
assert.equal(routes.launcher.environment,inventory.environment);
assert.ok(routes.launcher.clean && routes.inventorySameAfter && routes.acl.ok && routes.acl.cleaned);
assert.equal(routes.entryTest.entrySHA256, inventory.entrySHA256);
assert.ok(routes.entryTest.secondLaunchSingleOwner && !routes.entryTest.logonObserved && !routes.entryTest.realUpdaterObserved);
assert.deepEqual(routes.entryTest.routes.map(r=>r.route),['managed','managed-restart','startup-copy','updated-argument']);
assert.ok(routes.entryTest.routes.every(r=>r.workspaceReady && r.observedFlag && r.shortcutVerified
  && r.profileIsolated && r.gpuDelayMs>=0 && r.gpuDelayMs<=5000));
const faults=evidence('faults');
assert.ok(faults.signature===build && faults.ok && faults.stable && faults.rows.length===60);
assert.ok(faults.rows.every(r=>r.status==='PASS') && new Set(faults.rows.map(r=>r.caseId)).size===60);
const report=JSON.parse(readFileSync('docs/reliability/evidence/round-6.json','utf8'));
assert.deepEqual(report.sha256,inventory.candidate);
assert.equal(report.finalSignatureExperiment.nativeFaults.nonce,checks.nonce);
assert.ok(!report.releaseApproved && !report.productionDesktopSigned);
console.log('Archive, package, theme, challenge and rehearsal checks passed. No production approval.');
'@ | node --input-type=module
if($LASTEXITCODE){throw 'observation mismatch'}
@'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash, createPublicKey, verify } from 'node:crypto'
const record = JSON.parse(readFileSync('docs/reliability/evidence/round-6.json','utf8'))
const {config,request,envelope,nativeFaults} = record.finalSignatureExperiment
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const encode = value => Buffer.from(JSON.stringify(value))
const publicDer = Buffer.from(config.publicKey,'base64')
const key = createPublicKey({key:publicDer,format:'der',type:'spki'})
const issuedBy = '650a97a7e908b7b7671dbec544a1ce6bf2a3e3a19f0524eee56a23da9b512b3f'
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
if($LASTEXITCODE){throw 'host proof mismatch'}
```
