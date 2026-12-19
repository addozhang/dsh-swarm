# DSH Swarm — Architecture & Design

`dsh-swarm` is a **100% pure external DeepSeek Harness (DSH) plugin bundle** (Host + Web Client) that turns DSH into a **Multi-Harness Workbench & Super-Agent Swarm Hub** without forking or patching DSH core.

## 1. Core Architectural Principles

1. **Zero Core Fork (Pure External Bundle)**:
   - Ships as a standard npm/linked DSH bundle declaring `dsh.bundle` (`cordis.patch.yml`) and `dsh.client` (`platform: "web"`), plus an opt-in agent-router overlay (`cordis.agent-router.patch.yml`).
   - Emits 5 clean build artifacts:
     - `lib/index.js` (ESM Host plugin)
     - `lib/agent-router.js` (ESM opt-in multi-backend `AgentFactory` router)
     - `lib/client.js` (CJS browser factory wrapped in `window.__ModuleLoader__.load(...)`, externalizing **only** DSH's `PLATFORM_MODULES`)
     - `lib/board-mcp-stdio.js` (standalone zero-dep stdio MCP proxy for baseline ACP agents)
     - `lib/pi-board-ext.js` (standalone zero-dep Pi extension for `pi --mode rpc` / `omp --mode rpc`)
   - Declares `engines.dsh: ">=0.2.1 <1.0.0"` and puts all `@deepseek-ai/*` packages strictly in `peerDependencies` + `devDependencies` (never `dependencies`) so `app-boot`'s linked peer resolver always binds to the running DSH installation's instances.
2. **Hexagonal Anti-Corruption Layer**:
   - `src/core/**`, `src/client/views/**`, `src/client/store.ts`, `src/client/i18n/**`, `src/board-mcp-stdio-entry.ts`, and `src/pi-board-ext-entry.ts` have **ZERO `@deepseek-ai/*` or Cordis imports**.
   - Every DSH interaction is quarantined inside two thin bridge directories:
     - `src/host/dsh-bridge/` (credentials, RPC/WebSocket transport, DSH-native session driver, synthetic `ctx.llm` routes, multi-backend `agent-router`, Coordinator tools bridge, runtime compatibility probe).
     - `src/client/dsh-bridge/` (UI primitive wrappers with HTML fallbacks, Connection RPC/WS client, reactive `ctx.locale` bridge, defensive `safeRegisterSlot` with per-slot health tracking).
   - `pnpm compat:check -- /path/to/dsh` statically verifies all 31 DSH contracts (UI slots, client services, `PLATFORM_MODULES`, `appendPluginRecord`, `agent-loop` row) before DSH upgrades.
3. **Three-Tier Harness Extensibility**:
   - **Tier 0 (Built-in Protocol Drivers)**: `acp-stdio` (universal ACP v1 over `@agentclientprotocol/sdk`), `acp-http`, `pi-rpc` (`pi --mode rpc` / `omp --mode rpc` LF-JSONL), and `dsh-native` (in-process `ctx.agents` / `ctx.sessionController`).
   - **Tier 1 (Declarative Presets & ACP Registry)**: Built-in presets (`dsh-native`, `agy`, `opencode`, `omp`, `omp-rpc`, `pi`, `gemini`, `claude-code`, `codex`), non-destructive local PATH scanner, capability-honest CRUD, and 1-click import from the official ACP Registry (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`).
   - **Tier 2 (Cordis Service Extension)**: Exposes `ctx.harnessRegistry` (`registerDriver`, `registerPreset`) so third-party DSH plugins can contribute custom protocols or presets dynamically.

## 2. Protocol, Pool, Permissions & Dual-Head Board Mechanics

- **Warm Process Pool & Multi-Turn Sessions**:
  - Long-lived processes stay warm across repeated `session/prompt` turns (with concurrent-acquire deduplication, idle TTL eviction, crash/exit settlement, and secret redaction on stderr), persisting `(harnessId, externalSessionId)` via `appendPluginRecord` for cross-restart `session/resume` -> `session/load` -> `session/new` fallback.
  - Per-session **Single-Writer Turn Queue** supports serialized `follow_up`, `interrupt_and_reprompt`, and native mid-turn `steer` on `pi-rpc` / `dsh-native`.
- **Category-Based `configOptions` Discovery**:
  - `AcpDriver` matches runtime options by semantic **`option.category`** (`model`, `thought_level`, `mode`) rather than fragile agent-specific `option.id` strings (`effort` vs `thinking` vs `reasoning_effort`).
- **Capability-Honest Permission Model**:
  - Native harness modes (`agy`'s `default | accept-edits | auto | plan`, `opencode`'s `build | plan`, `omp`'s `default | plan`, DSH's native permission presets) stay cleanly separated from **DSH Hub's ACP `session/request_permission` Callback Auto-Responder** (`ask | auto-safe | auto-edit | yolo`), which is shown only for ACP harnesses that actually invoke `session/request_permission`.
- **Dual-Head `BoardServer` (Loopback MCP + REST)**:
  - `BoardServer` binds strictly to `127.0.0.1:0` (ephemeral loopback port), enforces loopback `Host` header validation and SHA-256 + `crypto.timingSafeEqual` per-worker scoped bearer tokens (`dshb_<48 hex>`), and serves both REST (`/api/board/{read,post,artifact,status}`) and Streamable HTTP MCP (`/mcp`).
  - Capability-negotiated per-worker board attachment:
    - `dsh-native`: in-process `agent.ctx.tools.register()` (`board_read`, `board_post`, `publish_artifact`, `swarm_status`).
    - ACP with `mcpCapabilities.http === true` (`opencode`, `omp`): Streamable HTTP `{ type: 'http' }` in `session/new.mcpServers`.
    - Baseline ACP without HTTP MCP (`agy acp`): bundled `lib/board-mcp-stdio.js` stdio-to-HTTP MCP proxy in `session/new.mcpServers`.
    - `pi-rpc` (`pi`, `omp-rpc`): isolated worker subprocess spawned with `-e <path>/lib/pi-board-ext.js` and scoped board env vars.
- **Storage & Workspace Isolation**:
  - Persistence uses Node 24+ built-in `node:sqlite` (`DatabaseSync`, WAL + `busy_timeout`, zero native C++ addons).
  - `WorktreeManager` isolates parallel workers under `$DSH_HOME/swarm-worktrees/<swarmId>/<workerId>` with strict Git ref validation, path containment checks, dirty-tree warnings (never stashes/discards uncommitted user changes), and graceful degradation to `inherit` on non-git repos.
- **Transport & Security**:
  - Host RPC via `ctx.connection.rpc.handle('/swarm', ...)` + WebSocket push via `ctx.webServer.registerUpgrade({ path: '/api/swarm/ws', ... })` (`auth: 'required'`, `maxPayload: 64 KiB`), strictly enforcing `peer?.principal.kind === 'owner'` (`403` / `swarm/forbidden` otherwise) and tearing down sockets on `peer.signal` abort.
  - Secrets are stored exclusively via `ctx.credentials` (`CredentialRef`) and never written to SQLite or browser payloads.

## 3. Delivered Milestones

- **M1 — Harness Registry, Drivers & Settings UI (Completed)**:
  - Bundle scaffold, `node:sqlite` storage, `WorktreeManager`, `AcpDriver`, `PiRpcDriver`, `DshNativeDriver`, `PermissionBroker`, `HarnessRegistry` + ACP Registry import, DSH Host/Client anti-corruption bridges, `compat:check`, and capability-honest **Settings > Harnesses** + **Team Presets** UI.
- **M2 — Multi-Backend Agent Router & Composer Selector (Completed)**:
  - Opt-in `cordis.agent-router.patch.yml` (`SwarmAgentRouter` capturing stock `AgentLoop` inside a Cordis `ctx.isolate('agents')` child realm + `ExternalHarnessAgent` emitting canonical V4 Session events), `SyntheticHarnessLlmBridge` syncing DSH's native `ModelSelect`, and native ghost-styled Composer Harness/Super-Agent selector + centered Super-Agent dock.
- **M3 — Super-Agent Hub, Dual-Head Board MCP, Control Tower & Full i18n (Completed)**:
  - `BoardServer`, `lib/board-mcp-stdio.js`, `lib/pi-board-ext.js`, `SwarmOrchestrator` (heterogeneous worker lifecycle + `@mention`/`@all` wakeup engine + `[done]` completion transitions), `CoordinatorToolsBridge` (8 coordinator tools + system prompt), per-session 3-pane **Swarm Dashboard** (`conversation.view`), right-sidebar **Worker Drilldown** (`dsh-resource://swarm-worker/**`), Dynamic Island activity integration, **Global Control Tower** with interactive SVG **Topology Graph** (`swarm.overview`), full Light & Dark theme token parity, and instant live **English (`en`) / Simplified Chinese (`zh`)** i18n via `ctx.locale`.
