# 上游白名单复用登记表（`src/upstream/`）

- 上游仓库：<https://github.com/jlxzl/TianGong>
- 上游基准 Ref：`upstream/main`
- 上游基准 Commit：`9444d2f6027adc501c60f37faa71268e2d85b97a`
- 许可证：`GPL-3.0-only`（完整继承上游版权与许可声明，随包分发源码）
- 维护纪律：`src/upstream/` 内文件**严禁手工修改**；行为适配一律写在 `src/dsh/`。升级上游时运行 `npm run sync:upstream`，校验完整性运行 `npm run verify:upstream`。

| 本地路径 | 上游路径 | SHA-256 | 体积 | 复用原因 |
|---|---|---|---|---|
| `src/upstream/atomic-fs.mjs` | `src/core/atomic-fs.mjs` | `61ecca9d7441cda94566e16bd3fd2746a82d6df88628f0e6df06054acb62cb12` | 16 KB | 原子写盘（atomicWriteFileSync）与跨进程文件锁（withFileLockSync） |
| `src/upstream/checked-json.mjs` | `src/core/checked-json.mjs` | `f2c2366cb6e58f913f274341b075a59af5172d2707c4b68c784b503849290030` | 3 KB | 重复键检测与严格 JSON 解析（tiangong-home 传递依赖） |
| `src/upstream/error-fingerprint.mjs` | `src/core/error-fingerprint.mjs` | `9183cf21c5e887488c74f88fa50b7dd070b07f15d54f573bfdfffae69668bbdd` | 14 KB | 报错归一化、噪声剥离与错误信号识别（M1 报错类触发提醒） |
| `src/upstream/evolution-contract.mjs` | `src/core/evolution-contract.mjs` | `35618cad8171f38c63644b5694d8531b8d57dd11f8d54b4562f309163eef0205` | 12 KB | 记忆类型、送达优先级常量与配额契约（memory-delivery-format 传递依赖） |
| `src/upstream/managed-temp.mjs` | `src/core/managed-temp.mjs` | `85124ecefb20f0fccf4875595542b67edb9f1fb7358a57aad8c63d380c67a49d` | 4 KB | 受管临时文件与目录所有权校验辅助（atomic-fs v0.28.0 传递依赖） |
| `src/upstream/memory-delivery-format.mjs` | `src/core/memory-delivery-format.mjs` | `b11b2bee41893b52b8fc42110d28d038d1acaa107b3e18bee68a5175e4ddc5d7` | 55 KB | 首轮记忆索引优先级排序、任务相关度加权、token 估算、截断与脱敏格式化 |
| `src/upstream/memory-file-guard.mjs` | `src/core/memory-file-guard.mjs` | `7357520cca69e86ae95eba70e38b09847ec43c3acb49d43ef40e9d046070a7a0` | 6 KB | 人工编辑记忆文件安全守卫与脱敏备份辅助 |
| `src/upstream/memory-files.mjs` | `src/core/memory-files.mjs` | `55a28d364d4d79e9a39723f7270644bfa3fb94c7c35cf3899adca1b028e015cd` | 21 KB | Markdown YAML Frontmatter 编解码、内容哈希与 MEMORY.md 索引维护 |
| `src/upstream/path-glob.mjs` | `src/core/path-glob.mjs` | `2b85978c6af4fdd76be276d58549b3ba3781bcc8e74210dc3d3f11a83ff89dad` | 4 KB | 零依赖路径 glob 匹配引擎（M1 路径类触发提醒） |
| `src/upstream/privacy-redact.mjs` | `src/core/privacy-redact.mjs` | `13e65c4a011df30c92396e3c17aa80491f93303dbc9db67b5b8bec43c7d25ff0` | 98 KB | 凭据识别（findCredentials）与多级脱敏（redactCredentials*） |
| `src/upstream/repo-memory-key.mjs` | `src/core/repo-memory-key.mjs` | `167fbff8f1e97fc46c99dcb5940b38bab4617469f09f84ee5700eba2e4da6a49` | 1 KB | 仓库级记忆键辅助函数 |
| `src/upstream/text-file-encoding.mjs` | `src/core/text-file-encoding.mjs` | `edb2d66826583d9b7967de7cc74d1f7612b990062811c4e52540caae59d0d826` | 28 KB | 严格 UTF-8 / BOM 解码与异常编码检测（memory-file-guard 传递依赖） |
| `src/upstream/tiangong-home.mjs` | `src/core/tiangong-home.mjs` | `33c7297eadffcd91cbf410b6648a0479e87be9c9cc6250fc3ed0de0ad384a997` | 27 KB | ~/.tiangong 只读路径解析与受管路径安全判定（M1 只读挂载外部源） |
| `src/upstream/workspace-key.mjs` | `src/core/workspace-key.mjs` | `4f4851f048b9c807f85b333ab047af1d37b2ef5af7c7eeb112cd728f66b9024a` | 9 KB | 工作区路径归一化、Windows 盘符大小写还原与 Git worktree 主仓折叠 |
