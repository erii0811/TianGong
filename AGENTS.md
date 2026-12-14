# AGENTS.md — `@erii0811/tiangong-dsh` 开发协作指南

本仓库是 **天工（TianGong）** 面向 **DeepSeek Harness (`>=0.3.0-rc.1 <0.4.0`)** 原生重写的插件分支（`GPL-3.0-only`）。请先阅读 [docs/PLAN-dsh.md](docs/PLAN-dsh.md)、[docs/p0-findings.md](docs/p0-findings.md) 与 [docs/REUSE.md](docs/REUSE.md)。

## 1. 核心架构原则

- **原生重写，而非移植**：所有宿主集成必须使用 DSH 原生 Cordis 服务与客户端槽位，不得引入 Antigravity 专属机制（Sidecar、CDP、`hooks.json`、`plugin.json` 等）。
- **Host / Client 职责分离**：
  - `src/dsh/host/` 负责计算、文件系统读写、DSH 服务挂载与 RPC 响应。
  - `src/dsh/client/` 仅负责 UI 渲染，不直接读盘、不折叠原始会话日志，通过 `callTiangongRpc` 与 Host 通信。
- **会话日志唯一真相**：遵守 DSH「会话日志是唯一真相」原则，**禁止**向 DSH session 追加自定义事件类型；记忆持久化独立存放在 `<workspace>/.tiangong-dsh/memory/` 与 `~/.dsh/tiangong/memory/`。

## 2. 目录边界与上游白名单纪律

- **`src/upstream/`（严禁手工修改）**：从上游 `jlxzl/TianGong` 原样同步的 13 个零第三方依赖模块，受 `docs/REUSE.md` SHA-256 账本约束。任何行为适配必须在 `src/dsh/` 外包实现。需要核验或同步上游时运行：
  - `npm run verify:upstream`
  - `npm run sync:upstream`
- **`src/dsh/`**：DSH 原生实现目录（`shared/`、`rpc/`、`host/`、`client/`）。

## 3. DSH 插件硬性约束

1. **禁止声明 DSH 运行时依赖**：`package.json` 的任何依赖段都**不得**出现 `@deepseek-ai/dsh-*`（DSH 运行时通过模块局部 Symbol 检索服务，重复安装实体包会破坏查找）。构建时 Host 将 `@deepseek-ai/*` 外部化，Client 将 `react`、`react-dom`、`@deepseek-ai/*` 外部化。
2. **Client React 与加载器兼容**：
   - 使用 `React.createElement`（不写 JSX），兼容 DSH 运行时 React 18/19。
   - `scripts/build.mjs` 会将 Client 产物包裹在 `window.__ModuleLoader__.load({ id: "@erii0811/tiangong-dsh", factory })` 中。
   - **严禁**使用 `innerHTML` / `dangerouslySetInnerHTML`，**严禁**直接读取或篡改宿主 DOM（仅允许挂载/清理自身 `<style id="tiangong-dsh-styles">`）。
3. **主题变量与样式规范**：Client CSS 必须 100% 绑定 DSH `--dsw-alias-*` 主题变量，并使用 `.tg-dsh-` 类名前缀；数字指标使用 `font-variant-numeric: tabular-nums`；禁止硬编码固定浅/深色 hex 色值。
4. **Cordis 生命周期零残留**：所有路由、工具、`systemPrompt.section`、投影、Client 槽位与样式注入必须挂载在 `ctx.effect` 或对应 cleanup 句柄中，插件禁用或卸载时必须逆序完全注销。
5. **安全与隐私底线**：
   - 所有 Host 管理 RPC 必须经 `src/dsh/rpc/carrier.mjs` 注册，强制执行 loopback `Host`/`Origin` 校验。
   - 记忆写入、索引注入与探针回显必须经过 `src/upstream/privacy-redact.mjs` 进行密钥检测拒绝与脱敏。
   - 外部源 `~/.tiangong/memory` 即使开启挂载也只允许只读访问，**严禁**向 `~/.tiangong` 写入或删除文件。
6. **多语言对齐**：`locale/zh-CN.json` 与 `locale/en-US.json` 为扁平 JSON 字典，键集合必须完全一致，并与 `src/dsh/client/i18n.js` 保持同步。

## 4. 验证命令

```bash
npm run build            # 构建 lib/index.js 与 lib/client.js
npm test                 # 运行 node:test 单测
npm run verify:upstream  # 校验 src/upstream/ SHA-256 账本
npm run verify:package   # 校验清单、必需文件、加载器外壳、无敏感 API/凭据与字典对齐
npm run check            # 依次执行以上全部检查
```

- 实机测试请使用隔离 `dsh` profile（如 `dsh plugin --profile tiangong-dev add .`），禁止直接修改用户日常使用的 DSH Desktop profile。
