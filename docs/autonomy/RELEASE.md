# 天工 DSH 发布标准

适用于 0.3.0-rc.2 起的候选。[本轮验收](RELEASE-RESULTS.md) · [官方技能计划](OFFICIAL-SKILLS-PLAN.md) · [自动更新](UPDATE.md) · [受管部署签认](../reliability/RELEASE-SIGNING.md)

## 先确定交付范围

**普通开源发行**交付插件包、校验文件和说明。用户可以手动安装。维护者审查最终制品并决定是否发布。无需准备企业专机、两名真人验收人、第二块硬盘或变更 Windows 入口。

**企业受管部署**额外承诺 Windows 统一入口、权限和独立取证。须先满足公共检查，再由独立控制端按 v3 核验。失败、缺证或到期均停止受管交付，不能改用普通验收对外宣称受管环境合格。

| 验收项 | 开源 RC | 开源稳定版 | 企业受管部署 |
|---|---|---|---|
| 可信来源、干净重建、核对每个归档文件和版本 | 必须 | 必须 | 必须 |
| 完整用例名单、217 项行为反例、48 项故障及 12 个对照、18 项跨卷复核 | 必须 | 必须 | 必须 |
| 真实隔离 Desktop，检查启用、停用、重挂、异常重启、进程和资源 | 必须 | 必须 | 必须 |
| 20 轮热切换和 20 次冷启动 | 按风险 | 必须 | 必须 |
| 升级、回退、再次升级、卸载、数据保护 | 必须 | 必须 | 必须 |
| Windows 实际登录、安装器、入口管控、独立机器审计及验收双签 | 可选 | 可选 | 必须 |
| GitHub 附件元数据、同名校验文件和本地包摘要 | 开源更新必验 | 开源更新必验 | 同时面向普通用户时必验 |
| 更新附件双签与预置可信公钥 | 仅受管更新器要求 | 仅受管更新器要求 | 受管自动更新必验 |
| 维护者对最终版本、摘要、目标和渠道的授权 | 必须 | 必须 | 必须 |

RC 常规执行 `standard`。宿主或插件挂载与卸载方式变化、GPU 启动策略变化、进程泄漏回归或重大版本发布前，选择 `full`。稳定版本号自动要求完整压力记录。单机第二份构建只能证明可复现，不能证明人员独立。物理双盘按需额外验证。安全围栏、工具审批、独立代码审查、高风险工程实机证明、隐私与回滚要求不随发行类型改变。

## 普通发行的只读复核

在可信源码的隔离副本 A 中运行。每个副本独占实验目录、HOME、USERPROFILE、DSH_HOME、APPDATA、LOCALAPPDATA 和 TEMP。Desktop 实验用 `<lab>/plugin` 与同级 `tmp`。禁止覆盖已链接日常环境的 lib 或把实验密钥作为信任根。以下参数全部为绝对路径，摘要用管理员或维护者在冻结时记录的 64 位小写十六进制。检查原始文件，不能用上轮摘要拼接。

```powershell
npm run verify:open -- $archive $approvedSha256 $rebuiltRoot $rebuiltArchive $reports standard
npm run verify:open -- $archive $approvedSha256 $rebuiltRoot $rebuiltArchive $reports full
```

两条命令按所需档位选一条。`$rebuiltRoot` 是独立重建的副本 B 根目录。检查器核对不同目录、构建输入、锁文件、两个 tgz 原字节、解包文件、Host 与 Client。维护者需另查两次构建的来源和日志。该工具不执行来件脚本，不产生授权。退出 0 及 `readyForReview=true` 仅表示进入人工审阅。即使通过，`enterpriseVerified`、`updateVerified`、`release` 仍为 false。结果中的输入摘要用于追查，不能在同一机器上证明独立身份。

### 准备原始记录

1. 两份源码都执行 `npm ci --offline --ignore-scripts`、`npm run build` 和 `npm pack --ignore-scripts --pack-destination <独立输出目录>`。固定候选。所有检查须退出 0，任何一步失败都要保留失败材料并对修复后的候选重跑。
2. 在副本 B 运行 `npm run check` 得到 `check.log`。保持 Node 的具名 spec 输出和 UTF-8，去掉终端颜色。核对 [release-suite.json](../../scripts/release-suite.json) 固定的全部标题摘要及 106 行继承矩阵。增删测试时逐一审核变更后更新名单，禁止在验收过程中从待验日志自行生成预期值。计算口径与[签认策略](../reliability/RELEASE-SIGNING.md)的 casesSHA256 相同。
3. 在 A 执行 `node scripts/check-behaviors.mjs --report <reports/behaviors.json>`、`node scripts/verify-faults.mjs`、`node scripts/verify-board-volumes.mjs <临时目录A> <临时目录B>`。后两项标准输出存为 `faults.json`、`volumes.json`。跨卷可用同一磁盘的两个分区，不加严格物理盘参数。
4. 按[部署清单](../reliability/DEPLOYMENT.md)用 `desktop-deployment.mjs inventory` 生成 `deployment.json`。固定摘要并在实验目录 stage、verify。在 A 运行 `scripts/verify-desktop-exit.ps1 -Desktop $desktop -GpuMode skip-dx12-info -NoAssist`。有既存实例时只有在 userData 与 DSH_HOME 确认隔离后才追加 `-IsolatedInstance`。标准模式直接保存 `smoke.jsonl`。完整模式使用已固定归档、部署与随机挑战，加 `-Soak -Challenge $nonce` 保存 `soak.jsonl`，另一次仅加 `-Cold20` 保存 `cold.jsonl`。保留原始行序，包括观察器终态。零残留的结论限定在实际验证的启动参数下，原生默认启动受[已知宿主问题](../reliability/ROUND-4.md)影响。
5. 在另一份同指纹的空白实验环境放置 `plugin`、`tmp` 和 `reports/deployment.json`。运行 `node docs/autonomy/official-p7-upgrade.mjs $desktop $rc3 $archive $approvedSha256 $deploymentSha256` 保存 `upgrade.json`。基线为已核对的 0.2.0-rc.3。检查七个阶段的原生安装记录、文件树、记忆读回、停用状态、协议以及卸载后槽位和 RPC。
6. 用 `node docs/autonomy/open-negative.mjs $archive $approvedSha256 $rebuiltRoot $rebuiltArchive $reports full` 在临时副本检查证据缺失和篡改。常规 RC 改用 `standard`。稳定版还会删除冷启动记录中的一次观测，模拟辅助清理，并验证短测参数不能跳过长测。每次只改临时副本，测试结束后重新核对原始证据。
7. 对变更领域运行针对性测试。官方技能变更按 [P7](OFFICIAL-SKILLS-P7.md) 重跑受影响的原生场景。更新控制器变更要运行下节实验。在转交前将清单、日志、原始观测及失败记录保存在可信位置。工作树、归档、观察器或宿主有变化时重新冻结受影响的验证。

## 更新投放与恢复

自动更新为独立可选功能。用户需先在同一 profile 安装一种独立控制器。开源版只接受固定 GitHub 仓库的公开发行，要求 GitHub 附件摘要、同名校验文件和实际包内容一致。受管版继续强制使用两把不同的可信公钥验签，核对有效期，验证失败时停止。信任方式在构建时固定，安装开源控制器需要单独选择。两种模式都核对仓库、版本、渠道、包名、长度、摘要、兼容性、Host 版本和安装身份。更新事务中暂停工具，跨越切换或回退的旧批准失效。

在独立 Windows 副本运行 `node docs/autonomy/open-update-lab.mjs $desktop $rc3 $archive $approvedSha256 github`，并将最后一个参数改成 `signed` 复跑。实验采用真实 DSH Web Host 和插件管理器，模拟发行响应，受管模式使用一次性测试密钥。开源模式验证 CLI 首次安装、逐文件接管和异常布局拒绝。两组均覆盖成功安装与重启、安装回执丢失、卸载后退出与断网恢复。每个场景检查 5 个数据文件。公网实测另行记录。

开源投放在草稿中准备 `.tgz` 与 `.tgz.sha256`，核对仓库、标签、发布状态、文件名和两个附件的 GitHub 摘要。受管投放按[更新附件流程](UPDATE.md)另行组装两份独立签名，使用 `npm run verify:update` 核验。缺签时受管更新器拒绝安装。控制器单独构建和部署。发布后从公开链接重新下载附件核对，在独立 profile 实测。

## 企业附加验收与授权

在经管理员独立部署的可信工具目录，使用 `node "$tool" verify "$tgz" "$records" "$proof"`。受控安装也可使用对应的 `npm run verify:enterprise -- $tgz $records $proof`。严禁从候选工作区执行生产验签。核验者必须核对普通完整档与企业策略中的同一包、构建、用例清单和环境。企业 v3 仍要求八个主体、17 项真实事件、机器审计签名、九份观测与两名验收主体。独立控制端核验时效、撤销与一次消费，详见[操作手册](../reliability/RELEASE-SIGNING.md)。

最后由维护者明确授权具体版本、摘要、仓库和投放渠道。任何验收工具都不会代替授权或自动上传。禁止在授权前推送标签、创建公开 Release、部署生产策略、触发用户更新，或将 RC 回执改名作为稳定版证据。
