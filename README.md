# 天工 DSH（`@erii0811/tiangong-dsh`）

面向 **DeepSeek Harness (`>=0.3.0-rc.1 <0.4.0`)** 原生重写的天工插件包，提供双根目录 Markdown 记忆管理、按需上下文召回与单会话/跨会话用量洞察能力。

- **许可证**：`GPL-3.0-only`（完整文本见 [LICENSE](LICENSE)）
- **上游致谢**：本项目为 [jlxzl/TianGong](https://github.com/jlxzl/TianGong)（Antigravity 插件）面向 DeepSeek Harness 原生扩展点的独立重写分支（`erii0811/TianGong#dsh`），仅复用其与宿主无关的 13 个核心模块源码（见 [docs/REUSE.md](docs/REUSE.md)）。

## 里程碑与当前状态

当前版本为 `0.1.0-alpha.0`（**M0 底座阶段**）：

| 阶段 | 状态 | 内容摘要 |
| --- | --- | --- |
| **M0** | 进行中 | 纯净 DSH Bundle 结构、13 个上游白名单模块零修改复用、Loopback 安全 RPC 载体（`/api/tiangong-dsh/probe`）、Host/Client 最小探针与构建校验管线 |
| **M1** | 计划中 | 双根目录 Markdown 记忆（`<workspace>/.tiangong-dsh/memory` & `~/.dsh/tiangong/memory`）、5 个 `memory_*` 工具、首轮 `systemPrompt.section` 冻结索引、报错/路径/关键词触发提醒、可选只读挂载 `~/.tiangong/memory`、记忆管理界面 |
| **M2** | 计划中 | 复用 DSH 原生 `tokenUsage` / `contextPressure` / `contextBreakdown` / `sessionStats` 与自定义 `tiangongUsage` 投影，交付主面板「用量洞察」（`1d/7d/30d`、SVG 热力图、模型分布、跨会话排行）、右侧「上下文」页签与对话轮次条 |

> **明确边界**：本仓库**不移植** Antigravity 专属能力（配额守卫、3P 模型池、多账号隔离、CDP/Sidecar、Swarm 编排/接力、Google Flow 生图等），也不向 `~/.tiangong` 写入任何数据。

## 目录结构

```text
.
├── package.json              # DSH bundle 清单与导出声明（. / ./client / ./locale/*.json）
├── cordis.patch.yml          # Cordis bundle 激活补丁
├── icon.svg                  # 插件图标（基于 assets/logo.svg 延伸设计）
├── locale/
│   ├── zh-CN.json            # 简体中文词典（与 en-US 键集合严格对齐）
│   └── en-US.json            # 英文词典
├── docs/
│   ├── DETAIL.md             # DSH 插件详情页中英说明
│   ├── preview.svg           # 适配浅/深色模式的预览矢量图
│   ├── REUSE.md              # 13 个上游白名单模块 SHA-256 复用登记表
│   ├── PLAN-dsh.md           # 原生重写整体架构与阶段规划
│   └── p0-findings.md        # DSH 0.3.0-rc.1 实时契约验证结论
├── scripts/
│   ├── build.mjs             # esbuild 构建 Host (lib/index.js) 与 Client (lib/client.js)
│   ├── verify-package.mjs    # 包清单、必需文件、Client 外壳、安全边界与字典对齐校验
│   └── sync-upstream.mjs     # 上游白名单模块同步与 SHA-256 校验（--check）
├── src/
│   ├── upstream/             # 13 个零修改上游核心模块（GPL-3.0-only）
│   └── dsh/
│       ├── shared/           # Host/Client 共享常量与轻量 Schema 工具
│       ├── rpc/              # Loopback 安全 RPC 载体与各通道处理器
│       ├── host/             # DSH Host Cordis 插件入口
│       └── client/           # DSH Client 入口、i18n、样式（--dsw-alias-*）与槽位组件
└── test/                     # Node 内置 node:test 自动化测试
```

## 构建、校验与测试

要求 Node.js `>=22.19`（推荐与 DSH 一致的 Node 24.x）。

```bash
# 1. 安装构建依赖（esbuild）
npm install

# 2. 构建 Host 与 Client 产物（输出到 lib/index.js 与 lib/client.js）
npm run build

# 3. 运行自动化单测
npm test

# 4. 校验 src/upstream/ 与 docs/REUSE.md SHA-256 一致性
npm run verify:upstream

# 5. 校验包结构、Client 加载器外壳、无 innerHTML/明文凭据与多语言字典对齐
npm run verify:package

# 或一步执行全套检查
npm run check
```

## 在隔离 DSH 环境中试装验证

建议始终使用独立的 `dsh` profile 进行本地验证，避免污染日常 `desktop` profile：

```bash
dsh plugin --profile tiangong-dev add .
```

启动隔离 `dsh web` 后，可在左侧栏「天工」图标进入主面板查看 M0 Host 探针连通性与脱敏自检结果。

## 版权与致谢

- Copyright (C) `jlxzl/TianGong` contributors & `erii0811`
- 本项目遵循 **GNU General Public License v3.0 only (`GPL-3.0-only`)** 开源分发。完整源码（含 `src/upstream/` 白名单模块）与许可文本均随包附带；基于本代码库修改或再分发时须继续遵循 GPL-3.0 条款并保留上游版权与出处声明。
