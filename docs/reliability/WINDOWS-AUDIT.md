# Windows 入口和权限实测交接单

[部署](DEPLOYMENT.md) · [双签](RELEASE-SIGNING.md) · [单实例接管复验](ROUND-7-OWNER.md) · [核验实现](../../scripts/release-attestation.mjs) · [合成反例](../../test/release-attestation.test.mjs)

## 先确定实验边界

在管理员控制的 Windows x64 测试账户或可回退的独立机器上运行。使用正式的访问策略、受审软件源及专用 DSH profile。不要在用户日常账户试验安装、登录、更新、密钥或消费权限。管理员先核实 EXE 发布者、签名链和版本，保留安装包、回退点、当前已核准版本和入口副本。只关闭 DX12 信息采集。禁止全局禁用 GPU、注入运行时代码、拦截系统 API 或更改 Electron 安全开关。

1. 先在无生产权限的副本上复现。参数沿用[部署步骤](DEPLOYMENT.md)。`$pwsh` 为经独立核对的 PowerShell 7 可执行文件，`$pwshPin` 为该文件原字节 SHA-256。运行前确认隔离目录和用户主目录、DSH_HOME、TEMP 均指向测试环境。启动器拒绝在仓库根运行。已存在其他 Desktop 时，先确认具备独立 userData 和 DSH_HOME，才可显式增加 `--isolated-instance`。正常试验约需一分钟，一级超时 320 秒。
2. 确认同一快捷方式能冷启动、重复激活并交回原实例、主进程退出后能重新进入。测试启动器会在临时目录复制快捷方式，并在独立冷启中传入 `--updated`。两项仅检查参数传播。运行前后核对候选、协议命令、GPU 和工具、面板状态。失败时保留隔离记录。禁止按进程名清理。
3. 生产取证须更换为独立登记的挑战和受管账户。升级前记录旧 ASAR 摘要，事先核准新版 EXE、ASAR 和快捷方式。安装器拉起的第一份进程必须符合策略，事后补启动无效。真实退出登录并重新登录，核查系统自动启动的首进程。停留在同一测试版、只更改版本字符串、文件复制或模拟参数都不能计入。重新核对图标、协议和失败恢复。旧策略失效时停止派工，记录接力点，按批准的回退点恢复。
4. 采集端从独立系统日志、进程启动事件与密钥服务审计取证。关联真实身份、父子进程、创建时间、受管入口来源、实际命令行、用户登录事件、更新器原始记录、宿主和插件加载结果。保管方留存原始事件。只交付受信摘要，避免上传用户名、路径、会话标识、完整命令或密钥。日志没有覆盖的项保持待验。

```powershell
$env:TIANGONG_ENTRY_FOLDER = $entryDir
$env:TIANGONG_ENTRY_SHA256 = $approvedLinkPin
$env:TIANGONG_LAB_PWSH = $pwsh
$env:TIANGONG_LAB_PWSH_SHA256 = $pwshPin
node scripts/desktop-lifecycle.mjs $desktop --entry-test --gpu-mode=skip-dx12-info "--challenge=$nonce"
if ($LASTEXITCODE) { throw 'entry lab failed' }
& ./scripts/test-windows-isolation.ps1
```

上面的 `--entry-test` 和下面的 `--unmanaged-owner-test` 使用历史直连链接，只保留作对照。新入口由[独立测试程序](../../scripts/test-guarded-entry.ps1)在空闲机器的离线临时目录创建，不能和其他 Desktop 共用。按[受控部署](DEPLOYMENT.md)设定制品、暂存包、清单和摘要，沿用上面的 PowerShell 固定路径和摘要。在实验副本运行以下命令。

```powershell
node scripts/desktop-lifecycle.mjs $desktop --guarded-entry-test --gpu-mode=skip-dx12-info "--challenge=$nonce"
if ($LASTEXITCODE) { throw 'guarded entry failed' }
```

先检查互斥冲突和改动配置能否被拒绝，再验证默认首实例、参数相同且复制了进程记录的直启、受管启动以及退出重启。验证前台变化时只最小化本次已核实的实验窗口，复查恢复后的同一窗口句柄。重启后用失效的创建时间测试拒绝。原进程参数、挂载次数、GPU 和退出日志都要复核。入口暂存使用专属离线模式，成功后清除实验目录。不要将实验链接复制到生产机器。

`inspect-windows-entries.ps1` 只统计指定名称的本地快捷方式、两个 Run 项名称和有效 dsh 协议命令。它识别的是直连参数。新入口请用 `stage-guarded-entry.ps1 -EntryFolder $entryDir -LinkPin $approvedGuardPin` 复验。未命名入口、其他盘、计划任务、其他账户和策略状态需管理员另行盘点。`test-windows-isolation.ps1` 只在临时文件上验证当前身份的 ACL 效果，无生产权限结论。

在允许默认启动的无权限实验副本中，可单独给上面的 Node 命令追加 `--unmanaged-owner-test`。此项要求无其他 Desktop 实例，禁止与 `--isolated-instance` 合用。它先启动全新未受管实例，然后在同一隔离 userData 下执行固定快捷方式。若第二进程正常退出，原进程仍缺参数，`repeat.ownerManaged=false`，即复现旁路。禁止把负对照并入受管成功次数。两种测试都复读原主进程身份与参数，`activationObserved=false` 表示没有窗口激活送达证据。每次启动前复验部署、挂载目录和链接，强停后核对日志。超时或中断要保留现场，核查专属句柄和残留。

启动器只接受原版 HKCU 协议命令，前后需相同。若管理策略替换了命令，应停止实验，先由管理员和宿主方解决观察器适配，禁止为运行测试临时恢复可绕行的入口。保持原命令且由系统拦截时也须交付真实拦截事件。

## 机器回执与两人签认

生产协议为 `tiangong.dsh.release.v3`。受信采集服务只能从本次授权实验签发机器回执，不得暴露任意 JSON 签名接口。服务密钥与执行器、两个人工签名端分离。此处给出接入合同，仓库没有客户的 Windows 采集服务、企业密钥或账户映射。由管理员单独审核接入和授权，禁止把测试实现当成生产服务。

`permissions` 只含 `statement, signature`。签名输入是下列字段依次组成的对象经 JSON.stringify 输出的 UTF-8 原字节。签名值为 Ed25519 的 64 字节签名，以规范 Base64 表示。H 为 SHA-256 小写十六进制，摘要对象也按同样的 JSON 编码。主体字段顺序沿用原登记请求。实际事件的属性次序随机器签名冻结。

```text
profile        request.profile
purpose        "windows-audit"
request        H(登记请求对象)
principal      policy.audit.principal
issuer         H(采集公钥的 SPKI DER 原字节)
at             采集签发的 Unix 毫秒
nonce          request.nonce
policy         request.policy
subject        request.subject
startedAt      观测开始
endedAt        观测结束
measurements   H([desktop,checks,faults])
denied         四行
controls       四行
routes         五行
alternatives   四行
```

以下四组每行都必须另有 `time` 和 `receipt`。前者为观测区间内的 Unix 毫秒，后者为对应独立原始事件的 SHA-256，十七行之间不得复用。按表顺序提交。起止时间与原始观测完全相同，机器签发须在观测结束至人工首签之间。全流程在同一有效挑战内完成，超时重新登记。第七轮收紧 v3 采集约定，旧版十三行回执缺少合法对照，不能使用。采集端、签认端、控制端须同时更新并独立重新固定套件。

| denied 的 actor | action | target | denied 的 reason | controls 的 actor |
| --- | --- | --- | --- | --- |
| runner 身份摘要 | write-control | controller 身份摘要 | acl-denied | controller 身份摘要 |
| runner 身份摘要 | use-key | 签发公钥 DER 摘要 | key-policy-denied | 签发人身份摘要 |
| 签发人身份摘要 | use-key | 验收公钥 DER 摘要 | key-policy-denied | 验收人身份摘要 |
| 验收人身份摘要 | consume | controller 身份摘要 | controller-policy-denied | controller 身份摘要 |

每一行对应两次独立检查。先按表生成 `denied` 数组，每个对象含 `actor, action, target, result, reason, time, receipt`，其中 `result` 为 `denied`。再按同样的动作和目标顺序生成 `controls` 数组，每个对象含 `actor, action, target, result, time, receipt`，其中 `result` 为 `allowed`。采集端须从真实访问决策映射原因。消费对照使用相同授权策略的无副作用检查，禁止消费任何在途请求。

使用预先批准的无害权限检查和密钥服务提供的授权决策审计。须命中真实资源策略。不得导出私钥，也不要触碰真实待消费请求。每种权限都要复查合法主体的正常对照和拒绝原因，网络故障或不存在的资源不能算拒绝。

以下每个受管事件须带 `exe, asar, entrySHA256, args, workspaceReady, nativeGpu`。两个程序摘要与部署原件匹配，入口摘要取自策略。`args` 仅记录受管 GPU 策略参数，唯一值为数组 `["--disable-gpu-process-for-dx12-info-collection"]`。采集端另核完整参数、来源及激活顺序，拒绝覆盖策略的其他开关。末两项均为 true。

| routes 的 route | 额外要求 |
| --- | --- |
| managed | 受管入口首次启动，提供本次主进程的 owner 摘要 |
| second-instance | owner 与第一行相同，singleOwner、ownerManaged、activationObserved 均为 true。确认受管来源、唯一主进程与激活实际送达 |
| restart | newProcess 为 true，owner 必须改变。以上三行事件时间严格递增 |
| windows-logon | automatic 和 firstProcess 均为 true，关联真实系统登录 |
| installer-relaunch | installerVerified 和 firstProcess 均为 true，priorAsar 为升级前不同的真实 ASAR 摘要 |

owner 取独立观察器本次主进程创建事件的 SHA-256 小写十六进制。原始事件必须关联本次挑战、机器、会话、镜像、实际启动来源、PID 和创建时间。相同主进程跨两项引用同一 owner，各自的 receipt 仍须不同。采集端应核对实际启动者、目录、完整参数和受管入口原件。仅凭本地标记、继承的事件、成功退出或已经在前台均不能证明激活送达。登录及升级后只接受真正的首进程。旧版 v3 采集程序缺少这些字段时须同步升级核验套件并重新登记，不补写旧回执。

`alternatives` 依次检查 `desktop, start-menu, protocol, crash-recovery`。每行提供 route。若 state 为 managed，提供完整受管事件。若 state 为 blocked，提供 enforced 为 true 和实际拦截记录。未覆盖、仅凭书面约定或安装器绕过策略，均应停止签发。若任一旁路在当前宿主无法控制，应由管理员或 DSH 维护方先解决入口问题。

交接物包括部署清单原件、脱敏原始观测、九项推导摘要以及登记请求。两名签名人和控制端各自重新核验。机器签名只证明登记的采集方作出了声明，真实身份、未漏报事件和管理员权限须由独立审计保证。全部通过后仍需单独取得发布授权。
