# `@erii0811/tiangong-dsh` 代码审查自检清单（Review Checklist）

本清单沉淀自多轮对抗盲审与隔离实机联调中实际拦下的高危暗病，供日常开发与 `/review` 审查员逐条核对。

## 1. 安全脱敏与 Bidi / ANSI 切点顺序
- **严禁先剥 Bidi / 控制符 / ANSI 再脱敏**：所有面向 RPC、工具返回值、日志缓冲、提醒与异常消息的文本，必须将原始文本（或把 ANSI/控制符先替换为 `\u200E` 切点后）直接送入 `redactTextForOutput` / `findCredentialsWithBidiCuts`，防止粘连绕过。
- **不回显明文 `env`**：开发服务器配置、`presentCall`、DTO 与错误详情严禁包含 `env` 明文值（仅允许键名 `envKeys`）。

## 2. 写隔离与进程 / SSRF 安全
- **严禁写入遗留天工目录**：任何路径不得向 `~/.tiangong` 或 `<workspace>/.tiangong/` 写入、建目录、加锁或删除文件（`deleteServerConfig` 在 `.tiangong-dsh/launch.json` 缺失时也不得先建空目录）。
- **Windows 命令执行零注入**：`npm`/`npx`/`pnpm`/`yarn` 优先解析真实 JS 入口用 `process.execPath`（`shell: false`）执行；回退 `.cmd`/`.bat` 时严格拒绝 `[&|<>^%!"\r\n\0()]` 与含空白尾反斜杠。
- **Loopback 探针防 SSRF**：TCP 与 HTTP(S) 探针必须拒绝尾点主机/非标准 IP 并注入 `createLoopbackPinnedLookup`（兼容 `{ all: true }`）校验解析结果必属 `127.0.0.0/8` 或 `::1`，禁用重定向且读完状态码立即 `res.destroy()`。
- **子进程启动全异常回收**：`startSingleServer` 任何异常路径（包含非取消类探针异常）均须终止子进程树、清空 `rt.child`/`rt.pid`/`rt.transientEnvKeys` 并落到明确终态（`stopped` / `error`），严禁滞留 `'starting'` 孤儿态；`dependsOn` 顺序启动期间每步需复核配置未删除。

## 3. 会话状态与 Hook 链边界
- **严格区分真实用户输入与插件通知**：`sessionInputTracker` 必须忽略 `source.kind !== 'user'` 与 `source.form === 'notice'` 的消息；真实用户发送非文本/空文本消息时须清零 `latestInput`，防止上一轮 `#allow-danger` / `#skip-review` 跨轮延续。
- **Hook 单调收紧与外层 Fail-Open**：`tools/pre-execute` 严格单调（`cancel`/`deny` > `ask` > `allow`）；所有 `tools/post-execute` 与 `agent/pre-step` 提醒钩子必须先确保执行下游 `next()` 并在外层 `try/catch` Fail-Open。
- **同轮成功清零重复诊断计数**：命令成功后须同步清空 `repeatTracker` 与 `lastRepeatedDetail`，避免同轮无关命令首次失败误触重复失败提示。
- **异步缓存防乱序覆写**：带 TTL 的异步缓存（如余额服务）须具备在途去重、epoch 与单调 `seq`/`fetchedAt` 保护，防止慢请求覆盖新缓存或 `clearCache()` 后回写。

## 4. Cordis 生命周期与客户端 UI 边界
- **初始化失败回滚必置 `disposed = true`**：任何持有延迟 `ctx.inject` 回调的运行时，在 `catch` 回滚首行必须设置 `disposed = true`，防止后到的 `inject` 回调泄漏工具或提示段。
- **React 7 原语与单外部依赖**：`lib/client.js` 顶层仅允许 `require('react')`，仅使用 `Fragment / Component / createElement / useState / useRef / useEffect / useSyncExternalStore`，严禁 `innerHTML` 与硬编码 hex/rgb/hsl 色值。
- **捕获期全局监听礼让宿主**：非模态浮层的 `window` 捕获期 `Escape` 监听须礼让宿主顶层 `[aria-modal="true"]` / `dialog[open]` / 其他 `[role="dialog"]`；捕获期 `scroll` 监听须忽略浮层内部滚动容器；独立滚动容器配置 `overscroll-behavior: contain`；所有按钮类显式声明 `font: inherit` 与 `:focus-visible`。

## 工程证据与数据一致性

- 反复展示同一用户消息后，源码改动量、危险 Git 次数和审查锚点保持不变。预步历史和插件通知不得授予放行权限。
- 用临时 Git 仓库比较暂存版本、工作树、显式路径和全量跟踪提交选项。不得提交或修改日常仓库。
- 在保存和审批排队期间取消，检查无新版本、无新正文。撤销遇到并行置顶、内容变化或文件重建时保留原件。
- 只存在远程会话时禁止将同名本机目录认作当前工作区。切换项目时不得保留指向上一项目的待提交草稿。
- 工具开始后修改文件、变更测试入口、重跑失败或结果被阻断，旧回执均不能作为当前验收依据。重启后校验来源和时间。
- 在独立 DSH 配置中跑通标准预设、真实工具、回执与人工确认。实测后检查控制台、监听清理、日常构建产物哈希及字典键。
