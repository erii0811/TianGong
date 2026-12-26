# Windows 受控预部署与独立取证

[第七轮记录](ROUND-7.md) · [单实例接管复验](ROUND-7-OWNER.md) · [Windows 证据约定](WINDOWS-AUDIT.md) · [签认和消费](RELEASE-SIGNING.md) · [启动策略依据](DESKTOP-GPU.md)

管理员已选定 `skip-dx12-info`。当前只覆盖指定 Windows 版本和受控启动路径。天工继续使用 DSH 原生 profile、Cordis 和客户端槽位。安装包不包含下述操作员程序。发布、替换日常入口、登记协议、修改驱动均不在本次执行范围。

## 准备制品与入口

在受控 Windows 环境使用 PowerShell 7、固定的 Node 版本和审查过的工具。使用无预加载项的进程环境。管理员应分开准备只读入站目录、受限暂存目录、构建复验副本、签发端、验收端和控制端。签名端只接收脱敏快照，禁止让候选运行时写到受信路径。

以下变量由操作员指定。`$tgz` 为只读包，`$desktop` 为原版安装目录，`$build` 为复核过的发行输入指纹，`$target` 为不存在的新版本目录，`$entryDir` 为全新空目录。使用绝对路径。在受信工具副本下执行。

```powershell
node scripts/desktop-deployment.mjs inventory $tgz $desktop $build > $plan
if ($LASTEXITCODE) { throw 'inventory failed' }
```

独立核实 plan 内实际 tgz、两个入口、构建、平台、架构、EXE、app.asar 与唯一额外参数。保管方通过独立渠道取得清单原字节摘要 `$approvedPin`，记作策略的 `environment`。操作员还须在套件中固定 Windows 版本、实验配置、可信程序、脚本与权限要求。不应把同一来件随附的摘要当作信任来源。复核时不得重新序列化清单。

```powershell
$env:TIANGONG_DEPLOYMENT_SHA256 = $approvedPin
node scripts/desktop-deployment.mjs stage $tgz $desktop $target $plan
if ($LASTEXITCODE) { throw 'stage failed' }
node scripts/desktop-deployment.mjs verify $tgz $desktop $target $plan
if ($LASTEXITCODE) { throw 'deployment drift' }
```

### 受管入口

使用[入口暂存程序](../../scripts/stage-guarded-entry.ps1)和[一次性启动程序](../../scripts/start-guarded-desktop.ps1)。只在专用 Windows 账户准备。由管理员通过 DSH 原生管理功能将已核准的 `$target` 链接到专用 `$profileRoot\home` 下的 desktop profile，确认启用。要求 `node_modules\@erii0811\tiangong-dsh` 为指向该目录的 junction，清单中的依赖为绝对 `link:`。另备专用 `$profileRoot\user` 作为 Electron userData。不要复用日常账户的数据。操作员单独固定工具、Node、PowerShell 和宿主的来源、版本、签名与摘要。

在最终的独立受限路径暂存。不要把可写工具目录放在 profile 内。以下命令只创建入口并核验，不启动 Desktop。创建后从独立渠道核准新链接摘要 `$approvedGuardPin`，固定目录权限，日常运行身份不得更改工具、链接、配置、清单或包。启动身份需要写专用 profile 和根下的实例记录。生产策略的 `entrySHA256` 必须是这个新链接的原字节摘要。实验目录下的链接、配置和旧直连链接都不能充当该摘要。

```powershell
$stage = './scripts/stage-guarded-entry.ps1'
& $stage -Create -EntryFolder $entryDir -Archive $tgz -Desktop $desktop -Plan $plan -PlanPin $approvedPin -PackageRoot $target -ProfileRoot $profileRoot -NodePath $nodePath
& $stage -EntryFolder $entryDir -LinkPin $approvedGuardPin
```

入口目录含 `TianGong-Guarded.lnk`、绑定的 JSON 和三个受审脚本。链接固定 PowerShell 路径、启动程序和 JSON 摘要。JSON 绑定工具链、部署清单、profile 清单、专用目录和解释器。管理方须在分发和系统启动前复验链接本身。被替换的链接可能根本不会执行检查。工具目录、账户或宿主升级后，应隔离旧入口，在新目录重新核准。只有管理员批准后才能将该链接作为启动入口。它不接受协议或更新器参数。

单实例检查使用机器级互斥量。保守地将其他账户及目录中同名 Desktop 也视为冲突。启动前复验部署并再次检查进程，启动后要求原句柄仍存活，复核完整参数、父子关系、同会话、原生 GPU、Host 目录和窗口。重复启动时还需本次启动继承的 Windows 事件对象及匹配的实例记录，只激活核实过的窗口，不会启动第二个 Electron 或转发载荷。该事件没有常驻服务，不改动宿主代码。实例记录和事件用于避免误接管。同权限进程能伪造本地状态，跨账户的来源认证和未受管入口拦截仍须依赖独立系统策略与审计。

| 退出码 | 操作 |
| --- | --- |
| 0 | 查看 `state`。校验、首次启动、已经在前台和实际恢复窗口分别为 `verified`、`started`、`already-foreground`、`restored`。只有最后一种记录激活变化 |
| 10、12 | 配置或部署复核失败。停止使用该入口，核对固定原件 |
| 11 | 有启动操作正在进行或上次异常中断。待实际状态明确后处理 |
| 20 | 已有未知或非受管实例。保存工作并从原实例正常退出，确认全退后使用受管入口。禁止按名称结束进程 |
| 21 | 无法确认前台窗口。不要按激活成功登记 |
| 22 | 启动未确认，可能已经生成进程。先查独立日志及现场，再决定是否重试 |

### 直连反例和历史对照

下列 `$entryDir` 必须换成另一个空目录，仅供旧入口对照。直连链接不参与新入口分发。

```powershell
$p = @{ Archive=$tgz; Desktop=$desktop; PackageRoot=$target; Plan=$plan; EntryFolder=$entryDir }
& ./scripts/stage-desktop-entry.ps1 @p -Create
# 请从独立核准渠道获取 $approvedLinkPin
$env:TIANGONG_ENTRY_SHA256 = $approvedLinkPin
& ./scripts/stage-desktop-entry.ps1 @p -LinkPin $approvedLinkPin
& ./scripts/inspect-windows-entries.ps1 -Desktop $desktop -LinkPin $approvedLinkPin
```

[预部署程序](../../scripts/desktop-deployment.mjs)只创建新目录，按清单逐文件比较，拒绝多余内容、文件缺失、链接、宿主替换或参数漂移。中断时隔离该目录，重新选择新目录。不要覆盖在线版本。[快捷方式程序](../../scripts/stage-desktop-entry.ps1)创建新文件并回读目标、工作目录和参数。复查时要求固定整个 .lnk 的摘要，打开前和回读后两次比对。限制目录写权限，防止检查通过后被替换。快捷方式本身不会运行校验器，也不会自动安装插件。实际放行后才由管理员通过 DSH 原生插件管理入口装载已核对的指定版本。在全新 profile 中先验证实际装载字节、权限和旧版本回退。

## 在已登记的挑战下取证

由签发方的固定服务取得已登记挑战，隔离运行器只接收本次 nonce。检查截止时间并记录 `startedAt`。不从请求里选择程序或路径。所有测试都须始于挑战签发后，在首签之前结束。保持运行器时钟与控制端同步。以下命令在独立实验副本执行，工具应从受审来源部署。目录须满足[隔离约束](DESKTOP-GPU.md)。运行时 cwd 为实验目录下的 plugin，预部署包和测试脚本分开。保持日常实例独立。实验机上没有其他实例时无需使用 `-IsolatedInstance`。

```powershell
$env:TIANGONG_RELEASE_ARCHIVE = $tgz
$env:TIANGONG_RELEASE_TARGET = $target
$env:TIANGONG_RELEASE_PLAN = $plan
$env:TIANGONG_DEPLOYMENT_SHA256 = $approvedPin
$env:TIANGONG_TEST_NONCE = $nonce
$env:NO_COLOR = '1'
npm.cmd run check > $checkLog 2>&1
$checkCode = $LASTEXITCODE
if ($checkCode) { throw 'check failed' }
$export = './scripts/export-release-observations.ps1'
& $export -Kind Checks -Nonce $nonce -Build $build -Log $checkLog -ExitCode $checkCode -OutputFile $checksJson
& ./scripts/verify-desktop-exit.ps1 -Desktop $desktop -Soak -GpuMode skip-dx12-info -NoAssist -Challenge $nonce > $desktopLog
$desktopCode = $LASTEXITCODE
if ($desktopCode) { throw 'desktop failed' }
& $export -Kind Desktop -Nonce $nonce -Build $build -Log $desktopLog -ExitCode $desktopCode -OutputFile $desktopJson
node scripts/desktop-faults.mjs $desktop > $faultJson
if ($LASTEXITCODE) { throw 'faults failed' }
```

[转换器](../../scripts/export-release-observations.ps1)读取完整日志，仅保存脱敏断言。测试名连同所属套件逐项摘要，拒绝重复项、日志拼接、跳过、缺项、构建漂移和错误退出码。测试日志自身没有挑战签名，运行器必须保证是本次命令的原始输出。独立观察器和启动器各自携带 nonce。每次装载前复验受控目录，实际 DSH 指向预部署包。禁止自行改写旧日志补齐挑战、时间或退出码。

设置 `TIANGONG_TEST_NONCE` 后，Host 故障脚本在每次宿主启动前复验预部署目录、包内入口、运行器构建和实际目录链接，结束后复验部署。脚本的报告绑定同一次 `nonce`、构建、制品、Host、Client 和部署清单。未设置该变量的开发测试只运行工作副本，不能提交签认。

由独立安全服务按[Windows 证据约定](WINDOWS-AUDIT.md)采集四项真实权限拒绝及其合法对照、五条必测入口和四个旁路的处置结果，签出本次 `permissions`。缺少原因或对照的旧回执已失效。请保留与策略 `environment` 一致的 `deployment.json` 原字节。

在全部操作结束后记录 `endedAt`。由独立受信运行器使用 UTF-8 无 BOM 的 JSON.stringify，组装 `{subject, nonce, startedAt, endedAt, desktop, checks, faults, permissions}`。其中 subject 逐项对照请求和实测制品，desktop、checks、faults 分别读取以上三个 JSON 文件。先隔离在全新可信目录，再按[发行流程](RELEASE-SIGNING.md)由签发端核查原始证据并调用 prepare。工具可以核验声明和文件一致性，无法替代操作员证明身份、可信时间和审计来源。缺任何权限证据都应停止签认。

## 激活与回退边界

每次启动前复验实际包和受管入口。默认图标、系统自启动、`dsh://` 协议、崩溃重启和更新器拉起不保证经过新入口。当前宿主在启动时自行登记协议，不能依赖手工改注册表持久覆盖。真实登录与真实升级回拉必须实测。四个旁路必须证明走受管策略，或提供系统实际拦截证据。升级后重算 EXE 和 app.asar 摘要，任一漂移即停止旧签认流程。

出现异常时暂停新增派工，清点在途任务、未提交修改与托管进程，保存交接和原始记录。由授权管理员停用新版本，用 DSH 原生管理功能重新选择已核准的上一版和对应入口，重启复验。不得自动重放提交、审批或交接，不要删除审计账本。旧版本若不再满足目标宿主安全条件，保持停用。
