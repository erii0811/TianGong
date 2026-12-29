# 天工 DSH 自动更新

## 使用方式

在天工设置中选择稳定版或 RC，可关闭更新、立即检查或刷新本地状态。首次接入需要部署受管基线和独立更新控制器。仅安装原天工插件不会自动接管日常 profile。控制器只负责天工主包，自身更新需要管理员另行核准。

- 控制器随 DSH 启动，通常在 5 秒后检查，此后每 24 小时检查。宿主关闭期间没有驻留进程。发布到发现最长通常相隔一天，可手动提前检查。
- 使用 [GitHub Releases API](https://docs.github.com/en/rest/releases/releases#list-releases) 首批 100 项，固定仓库 [erii0811/TianGong](https://github.com/erii0811/TianGong/releases)。只推送 Git 提交或标签不会触发。无 GitHub 令牌，不上传版本、工作区、会话或文件内容。整轮网络超时 30 秒。遇到[请求限流](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)持久化等待时间，至少一分钟，遵守较晚的重置时间和 Retry-After。其他失败可手动重试。
- 稳定版只看 `dsh-vX.Y.Z`。RC 还接受标为预发布的 `dsh-vX.Y.Z-rc.N`。按数字比较，正式版高于同版本 RC。忽略草稿和 alpha。返回稳定渠道时保留当前版本，直到出现更高的稳定版。切换渠道和关闭自动更新都会取消待安装包。
- 只处理所选渠道最新的更高版本。缺少指定附件、签名或兼容性时停止，不自动改用更旧版本。已有仅含 tgz 和 sha256 的发行不能自动安装。
- 未配置、忙碌、限流、失败、回滚和需要恢复均可在设置页查看。管理 RPC 经 loopback Host/Origin 校验。只能读取状态、确认更改开关和渠道、确认检查。没有指定 URL、密钥、文件路径或任意安装的 RPC。

## 首次受管部署

Windows DSH 0.3.0-rc.1 的本地 link 安装无法通过 `updateBundle(name,version)` 直接替换。对本地目录重复安装会返回 already-installed。独立 Cordis 控制器通过公开的 pluginManager 顺序卸载、安装、读回和核验，主包被卸载时控制器仍在。客户端只渲染设置和调用 RPC。

1. 在隔离 profile 中先按现有部署流程，用经独立核准的发行包和摘要部署独立、完整、只读的基线目录。参见 [desktop-deployment.mjs](../../scripts/desktop-deployment.mjs)。基线须包含本次新增的运行时就绪握手，旧版需要一次经核准的引导升级。开发检出、含未提交文件或额外文件的目录、非绝对 link、存在自定义覆盖的安装不能被接管。
2. 为每个 profile 单独准备空的本地状态目录和控制器输出路径，放在工作区、基线目录、外部天工目录以外。用系统 ACL 保护基线、包、控制器和公钥策略，只有目标宿主账户可写该 profile 的状态目录，隔离不受信任账户。不得让不同 profile 共享状态目录。控制器不创建用户、改 ACL 或代替生产权限审核。
3. 将两位独立负责人提供的 Ed25519 SPKI 公钥写进本地策略。示例中的路径、摘要和公钥均为占位符。使用绝对、规范、大小写匹配的本地路径。公钥内容应包含完整 PEM 首尾行和换行。

```json
{
  "channel": "stable",
  "root": "D:\\TianGongLab\\state",
  "initial": {
    "path": "D:\\TianGongLab\\baseline",
    "archive": "D:\\TianGongLab\\baseline.tgz",
    "sha256": "<已核准的64位小写摘要>"
  },
  "keys": {
    "issuer": "<发行方公钥 PEM>",
    "approver": "<审批方公钥 PEM>"
  }
}
```

4. 在源码目录运行以下示例。仅针对专用测试 profile。首次启用通过 DSH 原生插件管理执行。控制器是针对该机器和 profile 的本地构建，勿将它或策略上传到 GitHub。先核对安装路径和基线版本，再启用。构建命令不会写入 profile。

```powershell
npm run build:updates -- D:\TianGongLab\policy.json D:\TianGongLab\controller
dsh plugin --profile tiangong-update-lab add D:\TianGongLab\baseline --offline --ignore-scripts
dsh plugin --profile tiangong-update-lab add D:\TianGongLab\controller --offline --ignore-scripts
```

## 发布附件和签认

按[发布标准](RELEASE.md)先复核目标包，企业受管部署另行验收。手动包可以独立交付。启用自动更新必须提供下列两份可信签名，并另行取得发布授权。更换版本或归档字节后重新验收，旧的签名、回执和临时密钥不得复用。

1. 用最终 npm 包的已核准 SHA-256 和 UTC 过期时间（Unix 毫秒，最长 90 天）生成待签文件。包名固定为 `erii0811-tiangong-dsh-X.Y.Z.tgz` 或带 RC 后缀的同名包。
2. 发行方和审批方分别核对仓库、包名、版本、标签、文件名、长度、摘要和有效期。各自在独立环境使用自己的 Ed25519 私钥对原始 UTF-8 字节签名，禁止再格式化或补换行。两个签名分别保存为标准 Base64 文本。`public.json` 仅含 issuer、approver 两个公钥字段。
3. 组装时复核实际包、精确字节和两个签名。输出文件必须尚不存在。正式授权后由发布者将该 tgz 和 `tiangong-update.json` 一起附到对应 Release。保留原有校验附件。

```powershell
npm run prepare:update -- statement $archive $approvedSha256 $expiryMs statement.json
npm run prepare:update -- assemble $archive statement.json public.json issuer.sig approver.sig tiangong-update.json
npm run verify:update -- $archive $approvedSha256 tiangong-update.json $trustedPublicJson $installedVersion $channel
```

最后一步只读核验待投放文件。$trustedPublicJson 必须从目标控制器的可信策略独立取得，$installedVersion 使用实际已安装版本，$channel 使用 stable 或 rc。验证范围包括两把不同的公钥、完整签名、版本递增、渠道、过期时间、文件名、包原字节与批准摘要。通过仅表示该附件适合指定的来源版本与渠道。没有真实签名时保留手动安装路径，不能把演练附件上传到发行页。

更新声明限定为 `tiangong-dsh-update-v1`，生成字段顺序和校验见 [prepare-update.mjs](../../scripts/prepare-update.mjs) 与 [feed.mjs](../../src/dsh/update/feed.mjs)。两把不同的签名公钥只能证明两份签名有效，人员独立性和生产授权需要现有独立签认流程保证。没有在线下载信任根或自动轮换密钥的路径。

## 切换和恢复

1. 只下载固定发行仓库的附件，限制跳转、大小和时限。先验双签，再核包长、SHA-256、包名、版本、入口、DSH 兼容性和 Cordis 补丁。沿用发行验收工具的受限 USTAR 解析器，拒绝链接、危险路径、运行时依赖和安装脚本。包上限 16 MiB，解压上限 64 MiB。
2. 只在专用目录内创建按摘要分开的版本快照，已存在的相同摘要必须重新核验才能复用。通过 SQLite 独占事务防止同一状态目录被并发接管。下载后的等待不占用网络。每分钟检查一次 Agent、收件箱、天工管理 RPC 和托管开发服务器是否空闲。缺少就绪握手、热重载或有效安装身份时停止切换。
3. 卸载前记录事务，同步阻止新增工具调用和天工管理写入，再次核对空闲状态、签名时效与目录。安装后核对原生管理器结果、安装路径、启用状态和实际 Host 版本，只有安全围栏注册成功的主包才应答。切换完成后解除暂停。等待审批的工具若跨过切换或回滚，迟到的旧批准失效，须重新发起。
4. 安装异常、回执丢失、握手失败或切换中断时恢复上次已接受版本。恢复时不联网。回滚成功后隔离同一故障摘要，后续需要修复包。恢复只能操作本事务绑定的目录。发现未知替换、旧包损坏或不能确认恢复成功时保留日志，暂停工具并等待复核。保留 profile、状态目录和旧包，先核对安装来源、权限与摘要，恢复原已核准目录后重启。不要删除日志、强行清锁或从任意目录重装。

控制器不修改用户工作树、会话日志、记忆、设置、技能或外部天工目录。代码回滚不能撤销新版执行过的业务数据迁移。带不可逆迁移的版本须另行设计备份与兼容策略，不能直接签入该自动更新渠道。旧快照和中断时的 staging 目录保留供审计，未做自动清理。状态目录须保持可用空间。需要停止自动检查时先在设置中关闭，等切换结束再用原生管理器停用控制器。

## 验证记录

见 [隔离实测与源码摘要](UPDATE-TEST.json)。在隔离源码副本运行 `npm run check` 得到 860 项通过、零跳过，14 个上游模块与 997 个字典键校验通过。单跑 `node --test test/update-*.test.mjs` 得到 35 项通过。测试副本、宿主演练副本和工作区的 18 个源码、测试与配置文件一致。归档中的版本仅供本轮离线演练，不能代替已冻结的同名候选。

| 场景 | 实测结果 |
| --- | --- |
| Windows DSH Desktop 0.3.0-rc.1 所带 CLI，隔离 Web profile | 直接指定版本升级返回 invalid-spec，重复安装返回 already-installed，原生先移除再安装可以热切换 |
| 独立控制器成品 | 通过原生 CLI 单独安装，主包和控制器均启用，启动后检查时间已写入日志 |
| 离线签名附件和真实插件管理器 | 以临时密钥制作合成发行响应，安装 rc.9901 后模拟回执丢失，恢复 rc.2。再安装 rc.9902，安装记录与 Host 握手一致 |
| 进程中断 | 在卸载已生效后立即退出隔离宿主，重启恢复 rc.2，网络请求为零 |
| 数据保护 | 全局记忆、技能、项目记忆、未完成事项、设置共五个哨兵文件 SHA-256 均未变化。未读取日常 profile 的业务内容 |
| 公开发行源 | 首次读取发现 rc.1 只有 tgz 和 sha256。后续 GitHub 匿名额度耗尽，403 时未下载或安装。限流恢复使用模拟时钟和响应头验证 |

以上只覆盖真实宿主服务和离线签名投放。未验生产密钥、独立人员审批、公网双签附件投放、日常桌面界面热切换或跨版本业务数据迁移。本节为历史记录。0.3.0 的受控更新实验见[稳定版验收记录](RELEASE-RESULTS.md)。本次 GitHub 发行仅提供手动安装包和校验文件。
