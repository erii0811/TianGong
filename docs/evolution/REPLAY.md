# 隔离复验与回退

适用本轮 [v2.1.2 对照](../EVOLUTION.md)。构建会写入当前目录的 `lib`。若日常 DSH 正链接开发树，请使用不含 `.git` 的独立副本。下列命令面向新开的 PowerShell 7 进程，运行前将 `$desk` 指向实际安装位置。Windows x64、Node 24.15、Edge 与 Playwright Core 1.66.1 是本次验证环境。

## 准备一次性目录

从工作树根目录运行。宿主安装文件只读。所有包管理、宿主数据、测试配置和临时会话均落在新目录。代码不依赖日常账号。记下 `$lab`，在复核日志前保留该目录。

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$src = (Get-Location).Path
$desk = 'D:\Programs\DeepSeek Harness'
$cli = Join-Path $desk 'resources\runtime\cli\bin\dsh.cmd'
$lab = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("tg-" + [guid]::NewGuid()))).FullName
$plug = Join-Path $lab plugin
$box = Join-Path $lab validation
$ws = Join-Path $box workspace
$env:HOME = $env:USERPROFILE = $box
$env:APPDATA = Join-Path $box 'AppData\Roaming'
$env:LOCALAPPDATA = Join-Path $box 'AppData\Local'
$env:DSH_HOME = Join-Path $box .dsh
$env:TMP = $env:TEMP = Join-Path $lab tmp
$env:npm_config_cache = Join-Path $lab npm-cache
New-Item -ItemType Directory -Path $plug,$ws,$env:DSH_HOME,$env:TMP,$env:APPDATA,$env:LOCALAPPDATA,(Join-Path $lab browser) | Out-Null
foreach ($p in 'src','test','scripts','docs','locale','README.md','LICENSE','icon.svg','package.json','package-lock.json','cordis.patch.yml') {
  Copy-Item -LiteralPath (Join-Path $src $p) -Destination $plug -Recurse
}
Set-Location $plug
npm ci --ignore-scripts
npm install --prefix "$lab/browser" --ignore-scripts --no-save playwright-core@1.66.1
npm run check *> "$lab/check.log"
node scripts/verify-faults.mjs > "$lab/faults.json"
```

`npm run check` 包含构建、单测、上游账本校验与包校验。检查非零退出、失败、跳过和取消项。候选指纹仅包含脚本定义的源文件、测试、构建、字典、清单和两张旧表。发行包另作 SHA-256。仅修改使用说明不影响前者。

## 两种不同的对照

1. 取只读上游裸仓库 `$bare`，将 `$up` 设为独立检出的 `a55a86d6d624c6c08a59580cbed9ca31eb414276`。仅在该副本安装上游锁定依赖。`$before` 表示本次开工前包含未提交文件的快照。没有快照时去掉两条命令中的 `--baseline $before`，此时不能复核原始工作树结果。
2. 在 `$plug` 运行以下命令。两次使用各自的报告。故障运行器在临时副本执行每个单点改错。预期健康断言通过、改错导致指定原因失败、还原后再通过。若上游出现未登记差异，直接比较会非零退出。

```powershell
node scripts/check-inheritance.mjs $bare a55a86d6d624c6c08a59580cbed9ca31eb414276 > "$lab/source.json"
node scripts/compare-context.mjs $up > "$lab/diff.json"
node scripts/check-behaviors.mjs --baseline $before --report "$lab/one.json"
node scripts/check-behaviors.mjs --baseline $before --report "$lab/two.json"
node scripts/check-evolution.mjs "$lab/one.json" "$lab/two.json" > "$lab/coverage.json"
```

本轮也在上游副本用 `node --test` 运行 `test/` 下的 `personal-docs`、`task-board`、`live-verification-guard`、`daily-review-guard`、`skill-static-audit`、`repo-watch` 六个 `.test.mjs` 文件。先核查上游测试是否只写临时目录，使用另一份独立 HOME。

## 验证 DSH 原生链路

首次打开七个页签前，需要在隔离环境中登记样例工作区。只有插件的默认路径时，全新 Host 可能生成空的工作区列表，开发服务页将无法进入。下例与 `validate-delivery.mjs` 使用相同的合成登记格式，只在全新的隔离目录写入，检测到已有登记文件就停止。已登记的环境只读核对路径，不重复执行此段。这里不写会话日志。

```powershell
@'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const lab = realpathSync(process.argv[2]);
const home = join(lab, 'validation', '.dsh');
const path = join(lab, 'validation', 'workspace');
assert.equal(realpathSync(process.env.DSH_HOME), home);
assert.equal(realpathSync(process.env.USERPROFILE), join(lab, 'validation'));
assert.equal(realpathSync(path), path);
const dir = join(home, 'storages');
mkdirSync(dir, { recursive: true });
assert.equal(realpathSync(dir), dir);
const id = 'workspace-' + randomUUID(), now = new Date().toISOString();
const data = { unit:{name:'workspace',version:2},
  global:{initialized:true,workspaceIds:[id],archivedSessionIds:[],pinnedSessionIds:[]},
  tables:{workspaces:{[id]:{path,title:'fixture',sessionIds:[],createdAt:now,updatedAt:now}}} };
writeFileSync(join(dir, 'workspace.json'), JSON.stringify(data), {flag:'wx'});
'@ | node --input-type=module - $lab
if ($LASTEXITCODE) { throw 'Workspace fixture rejected' }
```

先建全新的 `tgstage7`。首次挂载要有 Web 界面包。示例仅调整实验目录里的配置。测试输入包括合成日志、离线模型、一个样例源文件和预置的看板、设计、T3 与个人规则文件。宿主内的验证插件由 `validate-host.mjs` 临时装入。

```powershell
& $cli plugin --profile tgstage7 add .
$prof = Join-Path $env:DSH_HOME profiles/tgstage7
$manifest = Join-Path $prof package.json
$m = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
$m.dsh.profile.bundles = @('@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','@erii0811/tiangong-dsh')
$m | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $manifest
$cwd = $ws.Replace('\','/') | ConvertTo-Json -Compress
@"
- id: tiangong-dsh
  config:
    defaultWorkspaceRoot: $cwd
- id: ui-settings-general
  name: "@deepseek-ai/dsh-client-ui-settings-general"
  config:
    welcomeNoticeVersion: 2026-09-28.1
"@ | Set-Content -LiteralPath "$prof/cordis.patch.yml"
@"
- id: session-query-sqlite
  config:
    path: ':memory:'
    openAt: first-search
"@ | Set-Content -LiteralPath "$box/index.yml"
Set-Content -LiteralPath "$ws/fixture.js" -Value "export const sample = 1;" -Encoding utf8NoBOM
node scripts/seed-validation.mjs 10
node scripts/seed-validation.mjs 1000
$run = @('scripts/validate-host.mjs','tgstage7',$desk,'--tokens=15150','--index','--ui','--exercise','--evolution','--resolve-gaps')
node @run *> "$lab/first.log"
$first = Get-Content "$lab/first.log" | Where-Object { $_ -match '^\{"checkpoint":' } | ConvertFrom-Json
if (!$first.checkpoint) { throw 'No checkpoint' }
node @run "--resume=$($first.checkpoint)" *> "$lab/restart.log"
node scripts/check-acceptance.mjs "$lab/check.log" "$lab/first.log" "$lab/restart.log"
$second = Get-Content "$lab/restart.log" | Where-Object { $_ -match '^\{"checkpoint":' } | ConvertFrom-Json
if (!$second.checkpoint) { throw 'No checkpoint' }
node @run "--resume=$($second.checkpoint)" --proof-positive --live-proof *> "$lab/observed.log"
node scripts/validate-delivery.mjs $desk *> "$lab/delivery.log"
```

已有同名合成团队时，首轮用其已有的 `--resume-root=<原始检查点>`，不要另建所有者。本次首轮复用了隔离团队。检查点版本会因历史次数不同而变化。核对第二次恢复的版本是否正好等于第一次写出的版本。运行 `--live-proof` 前要把 TEMP 和 TMP 都指向 `<lab>/tmp`。否则独立故障观察器会拒绝运行，验收应继续显示待验。

在本轮源码上同时传入 `--evolution --resolve-gaps`。新增检查覆盖七页签、热力图的两个指标、按起始目录切换与失效标识、个人规则召回与环境正文隔离、技能失效链接、本地仓库比较、看板计数变化和插件更新请求拒绝。对照上一轮源码时移除 `--resolve-gaps`。首轮和重启必须有各自的检查点。不要将不同构建的日志合并。

### 桌面、设置和卸载

在没有其他 Desktop 进程的前提下，使用独立数据目录验证。待该副本的所有构建结束后再启动桌面循环，保持 `lib` 文件不变。该脚本会主动终止它自行启动的测试实例，以便验证异常退出后的状态。显式参数只用于这次测试，日常启动方式不变。

```powershell
node scripts/desktop-lifecycle.mjs $desk --soak --gpu-mode=skip-dx12-info *> "$lab/lifecycle.log"
npm pack --ignore-scripts --pack-destination $lab
& $cli plugin --profile tgstage7 remove '@erii0811/tiangong-dsh'
```

| 补充操作 | 预期和本轮观察 |
| --- | --- |
| 工程页 | 中文和英文浏览器分别打开工程页。检查 `docs/DESIGN.md`、待办原文、1/2、合法实机命令和只读说明。中文深浅主题无脚本报错，英文以按钮角色定位成功。该检查没有覆盖每个宿主语言选择菜单。 |
| 设置 | 通过已登录的本机 RPC 读取 `settings.get`，用 `settings.update` 切换 `guards.protocolInjectEnabled`，退出重启、恢复并再次重启。三个读值依次为 true、false、true。 |
| 桌面 | 主实例循环 20 次。每次启用有 10 个工具、1 个样式和投影。禁用后工具与样式归零，投影注销。单独验证异常退出后重启和禁用状态启动。使用跳过 DX12 信息采集的测试参数，不能推断默认显卡参数下全天运行无泄漏。 |
| 包 | 用 `dsh plugin --profile tgstage7pack add <本地 tgz 路径>` 建立第二份隔离安装。对比每个文件的 SHA-256，按上面的 Web 配置开启英文工程页并检查真实响应。卸载使用该 profile 的 `remove`。 |
| 清理 | 核对两个 profile 的清单和链接。目录安装在本机 pnpm 下留下一个 junction，确认它只指向实验副本后仅移除链接。重启两份 Host，首页 HTTP 200，probe、settings、engineering 和 memory 四条插件 POST 路由均返回 404。 |

**回退**。不要把试验目录复制进日常 profile。已有用户数据无需迁移。关闭新提示可用设置或移走本轮新增配置。回退前先停止在运行的任务并保留工作区、DSH 数据和原包，再恢复先前的完整包与对应设置。仅在副本核对记忆、检查点、审批和工程状态后使用。不要覆盖或清理外部 `~/.tiangong`。
