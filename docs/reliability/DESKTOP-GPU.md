# Windows Desktop 强停与 GPU 进程对照

[第四轮结果与决策](ROUND-4.md) · [原始对照](evidence/desktop-controls-round-4.json) · [独立验收](evidence/desktop-exit-round-4.json) · [发行签认](RELEASE-SIGNING.md)

## 复现条件

固定 Windows 上的 DeepSeek Harness 0.3.0-rc.1，Electron 44.11.5，Chromium 152.0.7977.169。只在同一仓库的隔离副本中启动新实例。每次使用单独的 DSH_HOME、HOME、userData、日志及只用于观测的原生测试插件，禁止外联和付费模型。该观察插件在所有组中保持相同。因此可以判断天工是否为必要条件，不能推论其他机器、所有驱动或毫无观察插件的宿主。

| 组别 | 依赖声明和目录链接 | bundles 选中 | 实际槽位 / 工具 / 投影 |
| --- | --- | --- | --- |
| absent | 均无 | 否 | 0 / 0 / 无 |
| disabled | 均有 | 否 | 0 / 0 / 无 |
| enabled | 均有 | 是 | 10 / 10 / 有 |

三组均不热切换。每次等待至少 135 秒，只通过启动时持有的主进程句柄强停。独立 PowerShell 进程核对可执行文件、启动时间、父子关系及独有的用户数据目录，持续持有各个 GPU 子进程的句柄。记录相对时刻、累计 CPU 时间和参数类别，不导出命令行、路径、用户名或设备编号。周期采样约 500 毫秒，进程起止取自系统句柄，短于采样周期的进程可能不进入时间线。再由启动器核对全局进程增量、协议关联与临时目录。途中出现其他实例时需作为干扰单列。

## 归因

默认参数下三组都有两个 GPU 进程。启动后约 300 毫秒出现的进程在强停后约 22 毫秒内自行退出。另一个进程在第 120 秒出现，同时携带 `--use-gl=disabled` 与 GPU 厂商、设备参数。超过 5 秒即判失败。三组中它都超过 10 秒仍存活，独立观察器才用二次核验过的专属句柄终止。结论限于超过门槛，无法由此推断会永久存活。

核对本机运行时版本和该版源码，可把问题定位到宿主的 DX12 设备能力采集路径。

1. Chromium 在 Windows 上[延迟 120 秒请求 DX12 与设备性能信息](https://github.com/chromium/chromium/blob/152.0.7977.169/content/browser/gpu/gpu_data_manager_impl_private.cc#L669-L738)，并单独启动信息采集进程。
2. 该进程有[禁用 GL 和适配器参数](https://github.com/chromium/chromium/blob/152.0.7977.169/content/browser/gpu/gpu_process_host.cc#L1348-L1365)，与三组迟到进程一致。常规 GPU 进程没有该特征。
3. 正常路径在回调后检查采集结果并[由宿主请求结束采集进程](https://github.com/chromium/chromium/blob/152.0.7977.169/content/browser/gpu/gpu_data_manager_impl_private.cc#L1073-L1091)。直接强停主进程会中断这条收尾路径。没有线程栈证据定位某个驱动调用，不能声称已找到驱动内部故障。
4. 干预只使用[该版定义的采集开关](https://github.com/chromium/chromium/blob/152.0.7977.169/gpu/config/gpu_switches.cc#L43-L45)。仍核验常规 GPU 子进程存在、实际进入工作区、工具和槽位状态正确。观察到常规进程不能证明每一帧都由硬件光栅化。

## 如何复跑

使用离线预置的独立 Windows 实验目录。其下 `plugin` 为无 .git、构建产物和依赖齐备的受审副本，`tmp` 为真实空目录。先把当前实验进程的 HOME、USERPROFILE、DSH_HOME、APPDATA、LOCALAPPDATA 指向隔离目录，TEMP、TMP 和 TMPDIR 均设为上述 tmp。所有实验串行执行。默认要求没有其他 Desktop 实例。确需保留已存在的实例时，在确认宿主支持独立实例的隔离实验机上加 `-IsolatedInstance`，既有实例不能成为操作对象。

```powershell
# PowerShell 7。$desktop 是受控的原版宿主安装目录。
$check = '.\scripts\verify-desktop-exit.ps1'
foreach ($arm in 'absent','disabled','enabled') {
  & $check -Desktop $desktop -Control $arm
  $LASTEXITCODE
}
foreach ($arm in 'absent','disabled','enabled') {
  & $check -Desktop $desktop -Control $arm -GpuMode skip-dx12-info -NoAssist
  if ($LASTEXITCODE -ne 0) { throw 'control failed' }
}
& $check -Desktop $desktop -Soak -GpuMode skip-dx12-info -NoAssist
if ($LASTEXITCODE -ne 0) { throw 'soak failed' }
```

每次分别保存标准输出和退出码。首组三个命令为诊断，仅在父进程已退出 10 秒且绑定关系全部成立时允许处理本次实验的 GPU 残留，处理过即失败。验收命令必须传 `-NoAssist`，观察器在此模式没有清理动作。如出现超时，保留失败并暂停后续实验，人工核实隔离进程。禁止按进程名批量终止、强停进程树、禁用 GPU 或替换渲染后端。

## 部署选择与回退

`default` 对应未更改的宿主。若目标要求原样启动，须等宿主方修复采集进程在父进程异常退出时的生命周期，再按默认策略复测。可向宿主维护方提交本页脱敏复现。尚未对外发送。

`skip-dx12-info` 只适用于管理员明确批准的 Windows 启动策略。独立验收方须在目标环境验证启动入口、重启与更新后仍向主进程传入唯一额外参数 `--disable-gpu-process-for-dx12-info-collection`。这会失去该次 DirectX 能力和设备性能信息采集，可能影响诊断与能力判断。升级后重新核对开关是否有效。未覆盖入口、宿主版本、策略或环境变化均须作废旧签认。回退时撤下参数、撤销旧策略再复测。天工不改宿主、注册表、快捷方式、驱动或日常 profile，不在插件内接管宿主进程。
