# 天工 DSH 第五轮发布前验收

2026-12-25 · [部署手册](DEPLOYMENT.md) · [生产签认](RELEASE-SIGNING.md) · [候选清单](evidence/candidate-round-5.json) · [实测摘要](evidence/round-5.json)

**可以交给独立验收方，暂缓正式发布。** 已按所有者决策采用 `skip-dx12-info`，仅关闭 DX12 信息采集。此次完成受控预部署与演练。生产端未取得独立主体、权限审计和双签。用户保留最终发布决定。日常 Desktop、系统启动项和已安装宿主均未被工具替换。

## 准备交接的制品

- 保持版本 `0.2.0-alpha.1`。离线 tgz 保存在 `.tmp/reliability-5b3d408c/erii0811-tiangong-dsh-0.2.0-alpha.1.tgz`。包长 1,015,252 字节，108 个文件解包后逐一比对。真实候选摘要为 `09062592ef76de9b3c1ab3ab4f1b4aac8696fb82c5738216769880672ad83f78`。如改变版本或重新打包，须重新验收。
- [部署清单](evidence/deployment-round-5.json)原字节摘要为 `63d63406bd692cb6c4934a60a5e76608044dcd9670fb43c78c87a03dd2a5da60`。本次只在 Windows x64、DSH Desktop 0.3.0-rc.1、Electron 44.11.5 上测试。预部署工具在新目录创建版本，启动前和最后退出后重验整棵目录、原始包、宿主程序及 app.asar。拒绝多余文件、入口漂移、错误参数和覆盖安装。
- 在本机独立暂存目录创建并回读 Windows 快捷方式，唯一额外参数为 `--disable-gpu-process-for-dx12-info-collection`。快捷方式尚未激活。实验通过受控启动器拉起实际 Desktop，另带隔离和阻断外联参数。试验没有直接点击日常入口，也没有触发宿主自动更新。快捷方式自身不会验证制品或安装天工。

## 直接观测

| 项目 | 结果与范围 |
| --- | --- |
| [真实 Desktop](evidence/desktop-exit-round-5.json) | 天工从独立预部署目录加载。20 轮热停用再启用，每轮均收到 Host 清理通知，槽位和工具各 10 → 0 → 10，样式 1 → 0 → 1，投影同步撤销与恢复。冷停用首次样式无通知，记 null |
| 强停与重新进入 | 第一次跨过 120 秒采集窗口。三次主进程寿命分别为 176,889、19,815、19,753 ms，Windows 观察器均记录退出码 1。GPU 分别在 21、49、23 ms 内自行退出。超时 0，禁止辅助清理，独立退出码 0。启用重启、停用重启再启用均通过。没有执行 20 次冷启动强停 |
| 主题与渲染 | 三次启动均实际激活天工主面板，在浅色、深色各核对一次主题状态、面板选中、React 提交与样式。槽位错误计数 0。后续热切换沿用本次启动的主题记录。未做逐像素截图比对 |
| [自动校验](evidence/checks-round-5.json) | `npm run check` 通过 463/463，未跳过，14 个上游文件和 867 个双语键通过。千会话冷读、热读、增量分别为 229.94、15.31、15.65 ms |
| [进程与磁盘故障](evidence/faults-round-5.json) | 四个观察程序各自验收，12 个正常对照、48 个故障单元通过。按预期恢复 19、拒绝 15、保持不确定 14。服务夹具覆盖独立于真实宿主强停 |
| 原生 Host | 一个对照和四次故障注入。注册尚未落盘与授权消费后中断保持待核，落盘后可恢复。接管后响应丢失，两次重送仍仅一次创建和一次恢复，旧主两次操作均未越权。临时公钥回读通过，移除证明及换代后原有资格失效 |
| 交付与重启 | 106 行矩阵关联 200 个具名测试。两次七页界面核对索引和原根、检查点，浏览器错误 0，修订 110 → 112。另跑 20 轮原生 Cordis 装卸、三次存储重启和 JSON 回退。解包后脚本应答原生审批，拒绝、允许一次、尝试复用后累计 0、1、1 笔提交。未冒充新一轮真人授权 |
| 预算 | 单文件暂存检查 P95 / P99 为 302.39 / 304.33 ms，独立重测为 328.77 / 341.45 ms，均低于 350 / 500 ms。千文件 P95 在并行实验期间为 1,277.56 ms，独立重测 757.79 ms，上轮为 696.68 ms。保留两次结果供后续比较，单次对照不足以确定变慢原因。千条记忆提醒热采样 P95 为 11.20 ms。全部使用离线模型 |

## 发现和修正

早期短测的主面板实际已提交，但观察器等待主题服务期间错过插件初次样式通知，首次核验失败。调整为先监听样式，再通过 Cordis 注入主题与布局。主界面只发出挂载布尔值，不含用户内容。停用时仅接受 404 或 405，连接失败、超时不再算作成功清理。修正后两轮短测、最终预部署长测和完整回归均通过。

上轮发行策略没有核算挑战与实测时长，并允许只传摘要。v2 将原始脱敏文件、九项摘要、启动时刻、退出码、候选、环境、实际测试名摘要和原生故障结果放入同一核验链。校验方重新推导每项结论。三个角色仅获得所需方法。程序分工不能证明机器与人员隔离。

[三进程演练](evidence/rehearsal-round-5.json)使用真实 tgz、已归档退出记录、八项合成摘要和两把进程内临时密钥。换件、签名改动、观测改动、二次消费及撤销后消费均拒绝。生产控制端也拒绝演练证明。生产 v2 正反例另有自动化测试。未将本次实验随机数改标成生产挑战，未生成生产批准。

## 正式发布还需要什么

1. 管理员指定真实部署范围，将默认图标、已有实例、托盘重启、协议、自启动与更新器逐项实测或限制在获批入口内。第四轮的[原样启动失败](ROUND-4.md)仍然有效。
2. 所有者指定独立的构建、审查、测试、签发、验收主体。管理员建立唯一消费端、真实密钥服务和签名端权限隔离，通过可信渠道核对策略及公钥指纹。提供四项权限拒绝审计，不向聊天或插件交付私钥。
3. 独立方在目标环境用新挑战重跑九项、复核、双签与一次性消费。完整验证后仍等待所有者正式发布授权。当前未推送、发布或修改日常 profile。

Swarm 三项分工均已返回，分别负责只读核实主题 API、核对信任边界及实现双签演练。宿主没有给出可核对的派发轮次标识，看板待核。工程验收依据为版本绑定的实测结果。临时诊断资料留在本地隔离实验区，不随包交付。

## 离线复核

以下命令在仓库根目录验证实际包、脚本、退出记录和演练隔离性，随后用归档临时公钥复核 Host 任务证明。此步骤不授予当前资格。

```powershell
@'
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { checkExit, inspectRelease } from './scripts/release-attestation.mjs';
import assert from 'node:assert/strict';
const evidence = name => JSON.parse(readFileSync('docs/reliability/evidence/'+name+'-round-5.json','utf8'));
const inventory=evidence('candidate');
const {build,...expected}=inventory.candidate;
const tgz='.tmp/reliability-'+build.slice(0,8)+'/erii0811-tiangong-dsh-'+expected.version+'.tgz';
assert.deepEqual(inspectRelease(tgz),expected);
for (const [name,sha] of Object.entries(inventory.components)) assert.equal(createHash('sha256').update(readFileSync('scripts/'+name)).digest('hex'),sha);
const policy={subject:{build},wrapperSHA256:inventory.components['verify-desktop-exit.ps1'],gpuMode:'skip-dx12-info'};
const record=evidence('desktop-exit');
checkExit(record,policy);
assert.throws(()=>checkExit(record,{...policy,gpuMode:'default'}));
assert.throws(()=>checkExit(JSON.parse(readFileSync('docs/reliability/evidence/desktop-exit-round-4.json')),policy));
const mode=evidence('deployment');
const digest=x=>createHash('sha256').update(x).digest('hex');
assert.equal(digest(readFileSync('docs/reliability/evidence/deployment-round-5.json')),inventory.environment);
assert.equal(record.launcher.environment,inventory.environment);
assert.deepEqual(mode.args,['--disable-gpu-process-for-dx12-info-collection']);
for(const key of ['host','client','artifact']) assert.equal(record.launcher[key],expected[key]);
const checks=evidence('checks'), demo=evidence('rehearsal');
assert.equal(record.launcher.challenge,record.verdict.challenge);
assert.equal(checks.nonce,record.launcher.challenge);
assert.equal(checks.cases.length,inventory.tests);
assert.equal(new Set(checks.cases).size,inventory.tests);
assert.equal(demo.exitSHA256,digest(readFileSync('docs/reliability/evidence/desktop-exit-round-5.json')));
assert.ok(demo.doubleSignatureVerified && demo.productionRejected && demo.rehearsalOnly && !demo.release);
for(const a of record.attempts)for(const x of a.observations.filter(r=>r.step==='mounted')){
  assert.equal(x.panelErrors,0);
  assert.deepEqual(x.themes,['light','dark']);
}
console.log('Archive, package, theme, challenge and rehearsal checks passed. No production approval.');
'@ | node --input-type=module
if($LASTEXITCODE){throw 'observation mismatch'}
@'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash, createPublicKey, verify } from 'node:crypto'
const record = JSON.parse(readFileSync('docs/reliability/evidence/round-5.json','utf8'))
const {config,request,envelope,nativeFaults} = record.finalSignatureExperiment
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const encode = value => Buffer.from(JSON.stringify(value))
const publicDer = Buffer.from(config.publicKey,'base64')
const key = createPublicKey({key:publicDer,format:'der',type:'spki'})
const issuedBy = 'd4e8cf8945d8147f16055a2f2636af86b6d3190c56b5072bd61b604d5322dde4'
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
