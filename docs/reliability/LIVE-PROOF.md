# 高风险实机证明的签发与复核

适用于 DSH 0.3.0-rc.1 的隔离验收。它只回答“固定的验收方是否为这次候选完成了约定的实测”。独立复核、业务验收和发布授权分别记账。

## 谁控制什么

| 主体 | 可以做 | 明确限制 |
| --- | --- | --- |
| 工作区和模型 | 提交工程计划、测试和复核请求 | 不能提交自选公钥或有效标志。声明 `liveRequired: true` 只能加严 |
| DSH Host 管理员 | 在受控的 Cordis 配置中固定验收方、范围、版本和套件指纹。轮换时停用旧配置并重载 | 配置、插件产物与验收收件目录必须由管理员控制。不得从候选仓库自动导入配置 |
| 验收方 | 从已审查的独立安装加载[签发库](../../scripts/issue-live.mjs)，核对候选和原始观察，在独立进程或密钥服务签名 | 禁止让候选代码访问私钥、签名函数、受信运行器或管理员配置。不得让仓库自行提供通过结论 |
| Host 验证器 | 独立重算工作区、候选、证据和运行产物，验签、记录摘要并复查时效 | 不拥有私钥，不读取外部天工目录，不向 DSH 会话日志追加自定义事件 |
| 使用者 | 查看证据、明确确认验收或拒绝 | 紧急放行和静默不能代替实测。工程验收不会授予发布权 |

信任建立参考 [SLSA 的验证流程](https://slsa.dev/spec/v1.1/verifying-artifacts)。这是插件自己的证明协议，未申请 SLSA 等级。签名与验签使用 [Node.js crypto](https://nodejs.org/docs/latest-v22.x/api/crypto.html) 的 Ed25519 接口，算法参数为 `null`。签名证明持钥方作出的声明。若同一个人或可写入同一宿主的进程能决定全部信任配置，身份字符串不能证明职责分离。

## 初始化和轮换

1. 管理员先核对验收方身份、公开密钥的外部指纹、获准环境、代码审查记录和实际运行套件。公钥使用 Ed25519 SPKI DER 的标准 Base64，`issuer` 为这段 DER 的 SHA-256 小写十六进制。私钥只保留在独立验收端。
2. 从原生注册表取得工作区 ID，使用 Host 的规范化目录调用 [workspaceIdentity](../../src/dsh/engineering/claims.mjs)。它包含注册 ID、路径、设备、文件编号和创建时间。另一个目录即便内容相同也不能直接沿用。独立执行器可由受信采集端将原目录身份与只读快照建立对应，再复算文件及依赖摘要。
3. 在管理员持有的 DSH profile 覆盖层写入下列结构。各个占位符要替换为经复核的值。可以配置最多 64 个独立条目，同一工作区和任务只允许匹配一个。不能在项目内提供自签配置。修改后重载 Host 并重新核验。

```yaml
- id: tiangong-dsh
  config:
    liveAuthority:
      - principal: "<验收主体的稳定身份 SHA-256>"
        workspace: "<工作区身份摘要>"
        task: "<UTF-8 任务 ID 的 SHA-256>"
        publicKey: "<独立验收方 SPKI DER 的 Base64>"
        suite: "<经复核的固定运行器、规则及用例清单的 SHA-256>"
        version: "0.3.0-rc.1"
        scope: "desktop"
        artifact: "<生产候选 tgz 原始字节 SHA-256>"
        environment: "<独立复核的环境清单 SHA-256>"
        gpuMode: "default"
```

4. `host` 的检查项依次为 `entry`、`restart`、`failure`、`cleanup`。`desktop` 还要求 `renderer`、`slots`、`theme`。涉及 `src/dsh/client/` 必须选 Desktop。管理员须将界面、主题等其他跨目录改动列入 Desktop 策略。缺少公钥、范围不合、角色重复、任务多义或证据超时都拒绝通过。
5. 回收时先撤下对应收件文件使实时核验失败，再撤销配置并重载。仅移走文件后重新放回同一份有效证明可以恢复同一合同。永久撤销须移除旧授权并更新策略或密钥，不能依赖临时移走文件。重启不续期。

## 请求和证据格式

在同一工程完成原生测试、只读审查和本地核对。调用既有工程面板的交付核验。首次核验返回 `live.reason = pending`，完整请求在既有 `engineering.audit` 回执的 `live.request`。面板只显示请求摘要。也可由管理员在受控 Host 使用 `workspaceLedger(home,root).read().claims[taskId].live.request` 提取经过认证的请求，不能复制整个账本或它的密钥。只转交该对象，保留字段顺序及整数。

| 请求字段 | 含义 |
| --- | --- |
| `profile, subject, nonce` | 固定协议 `tiangong.dsh.live.v2`、前置证据与配置的绑定摘要、32 字节随机数 |
| `artifact, environment, gpuMode` | 制品、环境与启动策略。Host 用 null，Desktop 必须明确选 `default` 或 `skip-dx12-info`。两种策略不能互认 |
| `issuer, principal, workspace, task` | 固定公钥指纹、签发主体、工作区身份、任务标识摘要 |
| `candidate, sources, generation` | 文件、测试输入和依赖的候选摘要，测试回执与派工来源摘要，主负责人代次 |
| `host, client, version, scope, suite` | 启动时与当前磁盘一致的两个包文件摘要，目标 DSH 版本、实测层级、套件摘要 |
| `issuedAt, expiresAt` | Unix 毫秒。有效期最多 1 小时，且不能晚于审查或测试的到期时间 |

验收方预先固定独立的 `policy`，含上表配置、`candidate`、`host`、`client` 和 `environment`。从可信资产清单和只读采集结果生成这些值。禁止从待签请求直接复制来构造预期值。运行器自行核对环境身份、软件版本及适用范围，测试前后重新采样。必要时核对管理员提供的构建来源。运行器保存原始证据，插件只收脱敏摘要。

```js
// 独立管理端的接口示例。两个回调只能由受信运行器提供。
const envelope = await issueLive(request, policy, runPinnedSuite, signWithCustodian)
```

`runPinnedSuite(nonce)` 返回 `nonce, workspace, task, candidate, host, client, suite, artifact, environment, version, run, checks`。每个检查名映射为 `{passed:true,evidence:<本项原始记录 SHA-256>}`，来源必须独立可查。缺项、重复摘要、失败、范围变化或超过有效期时停止。

Desktop 签发端还须独立固定 `policy.build` 和 `policy.wrapperSHA256`，套件清单包含签发、核验与观察程序。回传 `result.exit` 为[独立签认流程](RELEASE-SIGNING.md)中的完整退出观测。此时 `checks.cleanup.evidence` 为 `sha256(utf8(JSON.stringify(result.exit)))`。两种签发过程调用同一份逐步核验函数。任务签发要求恰好 20 轮、三次强停、全程禁止辅助清理。签发后 `statement.exit` 仅保留观测摘要、轮数、主进程和 GPU 数、辅助和超时次数、原生与强停条件、退出码和模式。Host 的 `statement.exit` 为 null。旧版 v1 按失效处理，应重新申请。独立发行签认还需要第二身份和另外两项检查，不能拿任务回执直接发布。

```text
statement = {profile, request, environment, run, start, end, checks, exit}
request   = sha256(utf8(JSON.stringify(原始请求)))
checks    = [[检查名, "pass", 证据摘要], ...]
signature = base64(Ed25519.sign(utf8(JSON.stringify(statement))))
envelope  = {statement, signature}
```

将不超过 16 KiB 的 UTF-8 JSON 在管理员控制的 `<DSH_HOME>/tiangong/live/` 内以临时文件写完，再原子提交为 `<nonce>.json`。文件必须为普通单链接文件。保留签名字节顺序。密钥、路径、命令、原始输出和访问令牌不进入证明。重新核验后，使用者还须明确确认当前合同。旧证明不能复制给新请求。换包、换人、换代、重新执行测试、审后修改或上游高风险证明失效时，重新核验受影响任务。

[隔离观察器](../../scripts/live-observer.mjs)给出了实际调用样例。它使用同机不同进程、临时密钥和预先固定的合成任务，实测 Desktop 附带的 Host。没有为本插件发行版本签署生产证明。生产签发方必须独立管理运行器，能够核实项目本身及其所声称的环境。
