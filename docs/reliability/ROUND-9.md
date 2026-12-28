# 第九轮 · 生产发布只读预检

## GitHub 公开测试版

[GitHub 公开测试版](https://github.com/erii0811/TianGong/releases/tag/dsh-v0.2.0-alpha.2)已于 2026-12-26 15:24:59 UTC 发布。标签 `dsh-v0.2.0-alpha.2` 对应[源码提交](https://github.com/erii0811/TianGong/commit/f0e8f97023095b5f100ea94695d0c6253e1222b0)。仅推送测试版标签，未移动分支、覆盖旧标签或发布 npm 包。第八轮生产验收仍暂缓。

- 从公开链接重新下载[安装包](https://github.com/erii0811/TianGong/releases/download/dsh-v0.2.0-alpha.2/erii0811-tiangong-dsh-0.2.0-alpha.2.tgz)与[校验文件](https://github.com/erii0811/TianGong/releases/download/dsh-v0.2.0-alpha.2/erii0811-tiangong-dsh-0.2.0-alpha.2.tgz.sha256)。安装包共 1,015,246 字节，SHA-256 为 `6244ac1564ffed7e81ddb6bd478449a560e0b953f8e7aaa608c62aaf1f58ae50`。与[续验清单](evidence/owner/candidate.json)一致，108 个解压文件逐项校验通过。标签源码独立构建的 Host、Client 与回读包一致。
- 初次将测试配置与安装目录都放在仓库内时，面板显示原有 alpha.1。本地留有同名旧构建。改在仓库外新建独立配置及解压目录后，实机面板显示 alpha.2。首次冷启观察未捕获样式挂载事件，独立浏览器复查确认仅一份样式，用量与记忆面板可打开。观察器先就绪后再做两轮启停，双主题渲染通过，每次停用后工具、槽位、样式均归零，投影注销，探针接口不可用。
- DSH 0.3.0-rc.1 从本地目录安装后，CLI 移除命令清除了依赖与启用登记，仍留有目录链接。复查无注册或加载，核对链接目标后仅解除本次测试链接，再次确认无注册。未修改日常 profile。
- 安装包不含 Windows 受管启动脚本，单实例防护见[部署说明](DEPLOYMENT.md#受管入口)。以下保留公开测试版之前的预检记录。

## 生产发布状态

[第七轮续验](ROUND-7-OWNER.md)保留原有 alpha.2 制品，更新启动工具和验收套件。渠道记录仍为首次预检时的历史状态。实际发布前必须按获准目的地重新核查。

2026-12-26 · [第八轮决定](ROUND-8.md) · [渠道核对记录](evidence/channels-round-7.json)

**生产版未发布。** 第八轮暂缓，尚无生产双签、消费终态、当前撤销状态及对应制品的生产发布授权。首次预检只读比对已有渠道，未在日常 profile 安装。

## 同一版本已有其他制品

| 对象 | tgz SHA-256 | 结论 |
| --- | --- | --- |
| [GitHub 已发布 alpha.1](https://github.com/erii0811/TianGong/releases/tag/dsh-v0.2.0-alpha.1) | `1e2ad265b4ed50d5abd22998070e1d9a2efca6a4d68f05ff50e11da4eaab098a` | 预发布标签指向 `64f1349`。本地旧包和 [GitHub 附件摘要](https://github.com/erii0811/TianGong/releases/expanded_assets/dsh-v0.2.0-alpha.1) 一致，解包目录 97 个文件逐字节匹配 |
| [第六轮 alpha.1](evidence/candidate-round-6.json) | `09062592ef76de9b3c1ab3ab4f1b4aac8696fb82c5738216769880672ad83f78` | 版本相同，字节不同，禁止覆盖或冒充旧版 |
| [第七轮 alpha.2](evidence/candidate-round-7.json) | `6244ac1564ffed7e81ddb6bd478449a560e0b953f8e7aaa608c62aaf1f58ae50` | 新建的本地预验候选，未冻结、未预留版本，未建立发布标签 |

GitHub REST 查询遇到访问频率限制。随后核对公开发布页、附件摘要和远端标签。公开仓库中 `refs/tags/dsh-v0.2.0-*` 当时只列出 alpha.0 和 alpha.1。alpha.2 发布页及 npm 公共包元数据查询均返回 HTTP 404。这些结果不能证明版本可用、可写、没有私有草稿或已获授权。目标渠道和标签仍未指定。

## 获准发布前后

1. 所有者在生产验收通过后另行授权准确的 `@erii0811/tiangong-dsh` 版本、tgz 摘要、目的渠道和标签。核对控制端留存的请求、两份签名、消费记录中的证据摘要及生效的撤销信息。不得再次消费或通过删除终态重新验签。时限、信任或制品变更时回到[第八轮](ROUND-8.md)。
2. 临发前从获准渠道重新读取版本、标签和附件状态。发现同版本或目标不一致即停止。仅发送授权原字节，不重新打包、不改名转稳定版。上传超时先查远端，不盲目重复。
3. 从目标渠道回读版本、标签、附件和摘要。用回读包在全新隔离 profile 安装、启用、停用和卸载，核对工具、路由、槽位、样式、进程和原始摘要。异常时暂停后续动作，仅在批准范围内回退。

上述生产流程尚未执行。公开测试版的上传与回读记录见本页首节。
