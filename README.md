# dsh-swarm

**English** | [简体中文](README.zh.md)

[![CI](https://github.com/addozhang/dsh-swarm/actions/workflows/ci.yml/badge.svg)](https://github.com/addozhang/dsh-swarm/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![DSH Compatibility](https://img.shields.io/badge/DSH-%3E%3D0.2.1%20%3C1.0.0-brightgreen.svg)](dsh-compat.json)

**Multi-harness Super-Agent Hub, ACP/RPC orchestrator, and real-time Swarm Dashboard plugin for [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/dsh).**

`dsh-swarm` is a **100% external plugin bundle** (zero DSH core forks or patches) that lets you run **DSH Native**, **OpenCode**, **Antigravity CLI (`agy`)**, **Oh-My-Pi (`omp`)**, **Pi Coding Agent (`pi`)**, and any **ACP (Agent Client Protocol)** agent either standalone in single-session chats or together inside a coordinated multi-harness **Super-Agent Swarm** with a shared blackboard, Git worktree isolation, centralized permission approvals, and a real-time Control Tower.

---

## Screenshots

### Global Control Tower & Interactive Topology Graph (Dark & Light Themes)

Monitor every active and historical Super-Agent, inspect live KPI metrics, explore Coordinator-to-Worker and Worker-to-Worker `@mention` edges on an interactive SVG topology canvas, and jump straight into any session.

![Global Control Tower — Dark Theme](docs/images/control-tower-dark.png)

![Global Control Tower — Light Theme](docs/images/control-tower-light.png)

### Per-Session 3-Pane Swarm Dashboard

Track live heterogeneous workers (`Live Roster`), follow the append-only `#seq` shared blackboard with `@mentions`, `[done]` deliverables, and inline artifact diffs (`Shared Board`), resolve pending ACP tool approvals, and inspect or steer individual workers live (`Live Trace` & right-sidebar drilldown).

![Per-Session 3-Pane Swarm Dashboard](docs/images/session-swarm-dashboard.png)

### Capability-Honest Harnesses Settings & ACP Registry

Auto-detect local CLIs, run live deep capability probes, import from the official ACP Registry (46+ agents), configure reusable Team Presets, and inspect only the exact controls each harness natively supports.

![Settings > Harnesses](docs/images/harnesses-settings.png)

### Native Composer Harness Switcher

Switch seamlessly between `DSH Native`, external single harnesses (with native `ModelSelect` synchronized automatically), and `Super-Agent` mode directly inside DSH's composer toolbar.

![Native Composer Harness Switcher](docs/images/composer-single-harness.png)

---

## Key Features

- **Pure External DSH Plugin Bundle (Zero Core Fork)**: Installs cleanly via `dsh plugin add` without modifying DSH source code. Opt-in multi-backend routing ships as a separate overlay (`cordis.agent-router.patch.yml`).
- **Multi-Harness Protocol Support**:
  - **ACP v1 (`acp-stdio` / `acp-http`)** via `@agentclientprotocol/sdk` with warm process pools, concurrent-acquire deduplication, category-based `configOptions` discovery (`model`, `thought_level`, `mode`), and `session/resume` → `session/load` → `session/new` reconnection.
  - **Pi RPC (`pi-rpc`)** over strict LF-framed JSONL (`pi --mode rpc`, `omp --mode rpc`) with native mid-turn `steer`, `follow_up`, `abort`, and isolated Swarm worker processes.
  - **DSH Native (`dsh-native`)** in-process sessions running on DSH's native `AgentLoop` with direct board tool injection.
- **Dual-Head Shared Board MCP (`BoardServer`)**:
  - Loopback-only (`127.0.0.1:0`) HTTP server serving both **Streamable HTTP MCP (`/mcp`)** and **REST (`/api/board/*`)**, secured by SHA-256 + `crypto.timingSafeEqual` per-worker scoped bearer tokens and loopback `Host` header validation.
  - Automatic capability-negotiated attachment per worker: in-process tools (`dsh-native`), Streamable HTTP MCP (`opencode`, `omp`), bundled standalone stdio MCP proxy `lib/board-mcp-stdio.js` (`agy` / baseline ACP), and bundled standalone Pi extension `lib/pi-board-ext.js` (`pi` / `omp-rpc`).
- **Super-Agent Orchestration & `@mention` Wakeups**:
  - Coordinator tools (`swarm_status`, `swarm_update_plan`, `swarm_spawn`, `swarm_post`, `swarm_read_board`, `swarm_steer`, `swarm_interrupt`, `swarm_kill`) attach automatically in `Super-Agent` mode.
  - Async `@mention` / `@all` wakeup engine with anti-self-loop guards, spawning-state buffering, automatic `running → completed` transition on `[done]` threads, and isolated Git worktrees (`$DSH_HOME/swarm-worktrees`) with dirty-tree warnings.
- **Real-Time UI, Live i18n & Theme Parity**:
  - Global **Control Tower** (`main[key='swarms']`), per-session **3-Pane Swarm Dashboard** (`conversation.view`), right-sidebar **Worker Drilldown** (`dsh-resource://swarm-worker/**`), and **Dynamic Island** activity badge (`sessionPanelActivities`).
  - Instant **English (`en`)** and **Simplified Chinese (`zh`)** switching synced with DSH `Settings > General > Language`.
  - Full **Light & Dark Theme** parity using verified DSH semantic `--dsw-alias-*` tokens.
- **Upgrade-Resilient Hexagonal Architecture**:
  - `src/core/**`, `src/client/views/**`, `src/client/store.ts`, `src/client/i18n/**`, and both standalone board entries have **zero `@deepseek-ai/*` or Cordis imports**.
  - All DSH integrations sit behind thin anti-corruption bridges (`src/host/dsh-bridge/`, `src/client/dsh-bridge/`) guarded by `pnpm compat:check` (31 static contract checks).
- **3-Tier Extensibility**:
  - Tier 0 built-in drivers (`acp-stdio`, `acp-http`, `pi-rpc`, `dsh-native`), Tier 1 ACP Registry 1-click import & custom harness CRUD, and Tier 2 Cordis service API (`ctx.harnessRegistry.registerDriver()` / `registerPreset()`).

---

## Architecture

```mermaid
flowchart LR
  subgraph Client["DSH Web Client (lib/client.js)"]
    CT["Global Control Tower\n+ SVG Topology Graph"]
    SD["3-Pane Swarm Dashboard\n+ Right-Sidebar Drilldown"]
    CS["Composer Harness / Super-Agent\nSelector & Dock"]
    HS["Settings > Harnesses\n& Team Presets"]
    CBridge["client/dsh-bridge\n(RPC, WS, Slots, Locale, Atoms)"]
    CT & SD & CS & HS --> CBridge
  end

  subgraph Host["DSH Host Plugin (lib/index.js + lib/agent-router.js)"]
    HBridge["host/dsh-bridge\n(SwarmTransport, AgentRouter,\nSyntheticLLM, CoordinatorTools)"]
    Orch["SwarmOrchestrator\n(@mention Wakeups & Lifecycle)"]
    Reg["HarnessRegistry\n& PermissionBroker"]
    WT["WorktreeManager\n& node:sqlite SwarmStorage"]
    Board["Dual-Head BoardServer\n127.0.0.1:0 (/mcp + /api/board/*)"]
    HBridge <--> Orch
    Orch --> Reg & WT & Board
  end

  subgraph Workers["Heterogeneous Harness Workers"]
    W1["DSH Native\n(in-process tools)"]
    W2["OpenCode / OMP\n(ACP stdio + HTTP MCP)"]
    W3["Antigravity CLI (agy)\n(ACP stdio + lib/board-mcp-stdio.js)"]
    W4["Pi / OMP RPC\n(pi-rpc + lib/pi-board-ext.js)"]
  end

  CBridge <-->|"Owner-only /swarm RPC\n+ /api/swarm/ws"| HBridge
  Reg --> W1 & W2 & W3 & W4
  W1 & W2 & W3 & W4 <-->|"Scoped Bearer Token"| Board
```

---

## Supported Harnesses

| Harness | Transport | Board Attachment | Native Modes / Safety Controls | Models & Effort Discovery |
| :--- | :--- | :--- | :--- | :--- |
| **DeepSeek Harness (`dsh-native`)** | `dsh-native` | In-process `ctx.tools` | Managed natively by DSH (`PermissionPreset`) | Native `ctx.llm` catalog |
| **OpenCode (`opencode`)** | `acp-stdio` | Streamable HTTP `/mcp` | Native `build` / `plan` + Hub ACP approval callback | Live ACP `configOptions` |
| **Antigravity CLI (`agy`)** | `acp-stdio` | Bundled `lib/board-mcp-stdio.js` | Native `default` / `accept-edits` / `auto` / `plan` + Hub ACP callback | Live ACP `configOptions` |
| **Oh-My-Pi (`omp`)** | `acp-stdio` | Streamable HTTP `/mcp` | Native `default` / `plan` + Hub ACP callback | Live ACP `configOptions` |
| **Oh-My-Pi RPC (`omp-rpc`)** | `pi-rpc` | Bundled `lib/pi-board-ext.js` | CLI `--approval-mode=always-ask\|write\|yolo` | Live `get_available_models` |
| **Pi Coding Agent (`pi`)** | `pi-rpc` | Bundled `lib/pi-board-ext.js` | CLI `--tools` / `--exclude-tools` / `--approve` (no per-call prompts) | Live `get_available_models` |
| **ACP Registry (46+ agents)** | `acp-stdio` / `acp-http` | Auto-negotiated HTTP or stdio MCP | Probed dynamically from `configOptions` + Hub ACP callback | Live ACP `configOptions` |

---

## Installation & Usage

### Prerequisites

- **Node.js `>= 24.0.0`** (uses Node's built-in `node:sqlite`, zero native C++ compilation)
- **pnpm `>= 11`**
- **DeepSeek Harness (`dsh`) `>= 0.2.1 < 1.0.0`** (tested on `0.3.0-rc.4`)

### 1. Clone & Build

```bash
git clone https://github.com/addozhang/dsh-swarm.git
cd dsh-swarm
pnpm install
pnpm build
```

### 2. Link into Your DSH `web` Profile

```bash
dsh plugin --profile web add /path/to/dsh-swarm
```

### 3. Run `dsh web`

- **Base mode** (Harnesses Settings, Team Presets, Global Control Tower, and Swarm Dashboard):

  ```bash
  dsh web
  ```

- **Full multi-backend mode** (enables single-session external harness chats + Super-Agent Coordinator routing via the opt-in overlay):

  ```bash
  dsh web --patch /path/to/dsh-swarm/cordis.agent-router.patch.yml
  ```

---

## DSH Upgrade Compatibility Check

Before upgrading `dsh`, verify all 31 static host/client contracts against your target DSH checkout:

```bash
pnpm compat:check -- /path/to/dsh
```

---

## Extending with Custom Drivers (Tier-2 Plugin API)

Other DSH Cordis plugins can inject `harnessRegistry` to register custom protocol drivers or presets dynamically (automatically disposed on plugin unload):

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {} from 'dsh-swarm'

export const inject = ['harnessRegistry'] as const

export function apply(ctx: Context) {
  ctx.harnessRegistry.registerPreset({
    id: 'my-agent',
    name: 'My Custom ACP Agent',
    description: 'Custom coding agent speaking ACP over stdio.',
    transport: 'acp-stdio',
    command: 'my-agent',
    args: ['acp'],
    supportedTransports: ['acp-stdio'],
  })
}
```

---

## Development

```bash
pnpm typecheck          # TypeScript check across Host, Core, Client, and tests
pnpm test               # Run all 12 Vitest suites (live CLI probes auto-skip if absent)
pnpm build              # Pre-clean lib/ and emit all 5 bundles (index, agent-router, client, board-mcp-stdio, pi-board-ext)
pnpm compat:check -- /path/to/dsh  # Verify 31 DSH contracts
```

See [docs/design.md](docs/design.md) for the complete architecture specification.

## License

[MIT](LICENSE) © 2026 addozhang
