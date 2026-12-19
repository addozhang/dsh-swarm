# dsh-swarm

[English](README.md) | **简体中文**

[![CI](https://github.com/addozhang/dsh-swarm/actions/workflows/ci.yml/badge.svg)](https://github.com/addozhang/dsh-swarm/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![DSH Compatibility](https://img.shields.io/badge/DSH-%3E%3D0.2.1%20%3C1.0.0-brightgreen.svg)](dsh-compat.json)

**面向 [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/dsh) 的多引擎超级智能体中枢、ACP/RPC 编排器与实时集群协作看板插件。**

`dsh-swarm` 是一个 **100% 纯外部插件包**（零 DSH 内核修改），让你在 DSH 中将 **DSH Native**、**OpenCode**、**Antigravity CLI (`agy`)**、**Oh-My-Pi (`omp`)**、**Pi Coding Agent (`pi`)** 以及任意 **ACP (Agent Client Protocol)** 智能体既作为单会话执行引擎独立运行，也可以组合进多引擎 **超级智能体集群 (Super-Agent Swarm)** —— 提供共享黑板、Git Worktree 隔离、集中权限审批与实时全局控制塔。

---

## 界面预览

### 全局控制塔与交互式拓扑图（深色 / 浅色主题）

全局监控所有运行中与历史超级智能体，查看实时 KPI 指标，在交互式 SVG 拓扑画布中直观观察「协调者 ↔ 成员」与「成员 ↔ 成员 `@mention`」交互连线，并一键跳转进入对应会话。

![全局控制塔 — 深色主题](docs/images/control-tower-dark.png)

![全局控制塔 — 浅色主题](docs/images/control-tower-light.png)

### 会话级三栏集群看板

实时跟踪异构引擎成员状态（`成员列表`）、查看带 `@mention`、`[done]` 交付标记与可展开 Diff 的 `#seq` 共享黑板（`共享黑板`）、集中处理待审批 ACP 权限请求，并对单个成员进行实时轨迹观察、介入引导（`实时轨迹`）或右侧边栏分屏钻取。

![会话级三栏集群看板](docs/images/session-swarm-dashboard.png)

### 能力感知的执行引擎设置与 ACP Registry

自动扫描本机 CLI、一键实时深度探测能力与模型列表、从官方 ACP Registry（46+ 智能体）一键导入、管理可复用的团队预设（Team Presets），并根据各引擎实际支持的协议能力诚实展示对应配置项。

![设置 > 执行引擎](docs/images/harnesses-settings.png)

### 原生输入框引擎切换器

直接在 DSH 输入框工具栏内无缝切换 `DSH`、外部单引擎（自动同步右侧原生 `ModelSelect`）与 `Super-Agent` 集群模式。

![原生输入框引擎切换器](docs/images/composer-single-harness.png)

---

## 核心特性

- **零内核侵入的纯外部 DSH 插件包**：通过 `dsh plugin add` 直接安装，无需 Fork 或修改 DSH 源码；多后端会话路由以可选叠加补丁（`cordis.agent-router.patch.yml`）方式按需启用。
- **多协议异构引擎驱动**：
  - **ACP v1 (`acp-stdio` / `acp-http`)**：基于 `@agentclientprotocol/sdk`，内置常驻进程池、并发启动去重、按语义 `category`（`model`、`thought_level`、`mode`）动态发现 `configOptions`，以及 `session/resume` → `session/load` → `session/new` 断点续接。
  - **Pi RPC (`pi-rpc`)**：严格按 LF 分帧的 JSONL 协议（支持 `pi --mode rpc` 与 `omp --mode rpc`），支持会话中原生 `steer`、`follow_up`、`abort` 及隔离的集群成员子进程。
  - **DSH Native (`dsh-native`)**：复用 DSH 进程内原生 `AgentLoop`，直接注入进程内共享黑板工具。
- **双模式共享黑板 MCP 服务 (`BoardServer`)**：
  - 仅绑定本机回环地址（`127.0.0.1:0`），同时提供 **Streamable HTTP MCP (`/mcp`)** 与 **REST (`/api/board/*`)**，采用 SHA-256 + `crypto.timingSafeEqual` 按成员签发 Bearer Token，并校验回环 `Host` 头防 DNS 重绑定。
  - 按引擎能力自动协商挂载方式：进程内工具（`dsh-native`）、Streamable HTTP MCP（`opencode`、`omp`）、内置独立 stdio MCP 代理 `lib/board-mcp-stdio.js`（`agy` 及基础 ACP 引擎）、内置独立 Pi 扩展 `lib/pi-board-ext.js`（`pi` / `omp-rpc`）。
- **超级智能体编排与 `@mention` 唤醒**：
  - `Super-Agent` 模式下自动挂载 8 个协调者工具（`swarm_status`、`swarm_update_plan`、`swarm_spawn`、`swarm_post`、`swarm_read_board`、`swarm_steer`、`swarm_interrupt`、`swarm_kill`）。
  - 异步 `@mention` / `@all` 唤醒引擎，具备防自循环保护、启动中消息缓冲、任务全部 `[done]` 自动流转 `running → completed`，以及基于 `$DSH_HOME/swarm-worktrees` 的 Git Worktree 隔离（含脏工作区提醒，绝不自动 stash/覆盖未提交更改）。
- **实时看板、完整中英双语与深浅主题一致**：
  - 集成全局**控制塔**（`main[key='swarms']`）、会话级**三栏集群看板**（`conversation.view`）、右侧边栏**成员钻取**（`dsh-resource://swarm-worker/**`）及灵动岛活动指示（`sessionPanelActivities`）。
  - 完整接入 DSH `ctx.locale`，在 DSH `设置 > 通用 > 语言` 切换 **中文 / English** 时即时热更新。
  - 全面采用 DSH 官方 `--dsw-alias-*` 语义色板，完美适配浅色与深色主题。
- **抗升级的六边形隔离架构**：
  - `src/core/**`、`src/client/views/**`、`src/client/store.ts`、`src/client/i18n/**` 及两个独立黑板入口 **零 `@deepseek-ai/*` 或 Cordis 依赖**。
  - 所有 DSH 交互隔离在薄防腐层（`src/host/dsh-bridge/`、`src/client/dsh-bridge/`）中，并可通过 `pnpm compat:check` 一键校验 31 项 DSH 契约。
- **三层扩展体系**：
  - 第 0 层内置协议驱动、第 1 层 ACP Registry 一键导入与自定义表单、第 2 层 Cordis 扩展服务（`ctx.harnessRegistry.registerDriver()` / `registerPreset()`）。

---

## 架构总览

```mermaid
flowchart LR
  subgraph Client["DSH Web 客户端 (lib/client.js)"]
    CT["全局控制塔\n+ SVG 交互拓扑图"]
    SD["三栏集群看板\n+ 右侧边栏成员钻取"]
    CS["输入框引擎 / 超级智能体\n切换器与悬浮栏"]
    HS["设置 > 执行引擎\n与团队预设"]
    CBridge["client/dsh-bridge\n(RPC、WS、Slots、Locale、Atoms)"]
    CT & SD & CS & HS --> CBridge
  end

  subgraph Host["DSH Host 插件 (lib/index.js + lib/agent-router.js)"]
    HBridge["host/dsh-bridge\n(SwarmTransport、AgentRouter、\nSyntheticLLM、CoordinatorTools)"]
    Orch["SwarmOrchestrator\n(@mention 唤醒与生命周期)"]
    Reg["HarnessRegistry\n& PermissionBroker"]
    WT["WorktreeManager\n& node:sqlite SwarmStorage"]
    Board["双模式 BoardServer\n127.0.0.1:0 (/mcp + /api/board/*)"]
    HBridge <--> Orch
    Orch --> Reg & WT & Board
  end

  subgraph Workers["异构智能体成员"]
    W1["DSH Native\n(进程内工具)"]
    W2["OpenCode / OMP\n(ACP stdio + HTTP MCP)"]
    W3["Antigravity CLI (agy)\n(ACP stdio + lib/board-mcp-stdio.js)"]
    W4["Pi / OMP RPC\n(pi-rpc + lib/pi-board-ext.js)"]
  end

  CBridge <-->|"仅 Owner 可访问 /swarm RPC\n+ /api/swarm/ws"| HBridge
  Reg --> W1 & W2 & W3 & W4
  W1 & W2 & W3 & W4 <-->|"成员级 Bearer Token"| Board
```

---

## 支持的智能体引擎

| 引擎 | 传输协议 | 共享黑板接入方式 | 原生模式 / 权限控制 | 模型与思考强度发现 |
| :--- | :--- | :--- | :--- | :--- |
| **DeepSeek Harness (`dsh-native`)** | `dsh-native` | 进程内 `ctx.tools` | 由 DSH 原生权限预设管理 | 原生 `ctx.llm` 目录 |
| **OpenCode (`opencode`)** | `acp-stdio` | Streamable HTTP `/mcp` | 原生 `build` / `plan` + Hub ACP 审批回调 | 实时 ACP `configOptions` |
| **Antigravity CLI (`agy`)** | `acp-stdio` | 内置 `lib/board-mcp-stdio.js` | 原生 `default` / `accept-edits` / `auto` / `plan` + Hub ACP 回调 | 实时 ACP `configOptions` |
| **Oh-My-Pi (`omp`)** | `acp-stdio` | Streamable HTTP `/mcp` | 原生 `default` / `plan` + Hub ACP 回调 | 实时 ACP `configOptions` |
| **Oh-My-Pi RPC (`omp-rpc`)** | `pi-rpc` | 内置 `lib/pi-board-ext.js` | CLI 参数 `--approval-mode=always-ask\|write\|yolo` | 实时 `get_available_models` |
| **Pi Coding Agent (`pi`)** | `pi-rpc` | 内置 `lib/pi-board-ext.js` | CLI 参数 `--tools` / `--exclude-tools` / `--approve`（无逐次弹窗） | 实时 `get_available_models` |
| **ACP Registry（46+ 智能体）** | `acp-stdio` / `acp-http` | 自动协商 HTTP 或 stdio MCP | 动态探测 `configOptions` + Hub ACP 审批回调 | 实时 ACP `configOptions` |

---

## 安装与使用

### 环境要求

- **Node.js `>= 24.0.0`**（使用内置 `node:sqlite`，零 C++ 原生编译依赖）
- **pnpm `>= 11`**
- **DeepSeek Harness (`dsh`) `>= 0.2.1 < 1.0.0`**（已实测 `0.3.0-rc.4`）

### 1. 克隆并构建

```bash
git clone https://github.com/addozhang/dsh-swarm.git
cd dsh-swarm
pnpm install
pnpm build
```

### 2. 链接到 DSH `web` Profile

```bash
dsh plugin --profile web add /path/to/dsh-swarm
```

### 3. 启动 `dsh web`

- **基础模式**（包含执行引擎设置、团队预设、全局控制塔与集群看板）：

  ```bash
  dsh web
  ```

- **完整多后端模式**（通过可选叠加补丁开启单会话外部引擎聊天与超级智能体编排路由）：

  ```bash
  dsh web --patch /path/to/dsh-swarm/cordis.agent-router.patch.yml
  ```

---

## DSH 升级兼容性校验

在升级 DSH 前，可对目标 DSH 仓库静态校验全部 31 项 Host/Client 契约：

```bash
pnpm compat:check -- /path/to/dsh
```

---

## 二次开发与自定义引擎扩展（Tier-2）

其他 DSH Cordis 插件可通过注入 `harnessRegistry` 动态注册自定义协议驱动或引擎预设（随插件卸载自动清理）：

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {} from 'dsh-swarm'

export const inject = ['harnessRegistry'] as const

export function apply(ctx: Context) {
  ctx.harnessRegistry.registerPreset({
    id: 'my-agent',
    name: 'My Custom ACP Agent',
    description: '基于 ACP stdio 的自定义编程智能体。',
    transport: 'acp-stdio',
    command: 'my-agent',
    args: ['acp'],
    supportedTransports: ['acp-stdio'],
  })
}
```

---

## 开发命令

```bash
pnpm typecheck                     # 全仓库 TypeScript 类型检查
pnpm test                          # 运行全部 12 组 Vitest 测试（无本机 CLI 时自动跳过实时探测）
pnpm build                         # 清理并构建全部 5 个产物
pnpm compat:check -- /path/to/dsh  # 校验 31 项 DSH 契约
```

更多架构细节请参阅 [docs/design.md](docs/design.md)。

## 开源协议

[MIT](LICENSE) © 2026 addozhang
