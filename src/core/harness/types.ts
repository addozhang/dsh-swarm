/**
 * Frozen shared contracts for `dsh-swarm` (M1–M3).
 *
 * ARCHITECTURAL INVARIANT:
 * This file and everything under `src/core/` MUST have ZERO `@deepseek-ai/*` or Cordis imports.
 * All DSH-specific integration lives behind `src/host/dsh-bridge/` and `src/client/dsh-bridge/`.
 */

/** Wire transport / protocol used to communicate with a harness runtime. */
export type HarnessTransport = 'acp-stdio' | 'acp-http' | 'pi-rpc' | 'dsh-native' | (string & {})

/** Universal two-layer permission policy evaluated against normalized ACP `ToolKind`. */
export type PermissionPolicy = 'ask' | 'auto-safe' | 'auto-edit' | 'yolo'

/** Workspace isolation policy for a worker session. */
export type WorktreePolicy = 'inherit' | 'share' | 'branch'

/** Standardized ACP tool classification used for portable permission evaluation. */
export type ToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other'

/** Semantic category for an ACP `configOption` (discover by category, never hardcode `option.id`). */
export type ConfigOptionCategory = 'model' | 'thought_level' | 'mode' | (string & {})

/** One selectable value inside a `ConfigOption`. */
export interface ConfigOptionChoice {
  readonly value: string
  readonly name: string
  readonly description?: string
  readonly group?: string
}

/** Normalized ACP/RPC runtime configuration option (model, reasoning effort, mode, etc.). */
export interface ConfigOption {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly category?: ConfigOptionCategory
  readonly type: 'select' | 'boolean' | 'string'
  readonly currentValue?: string
  readonly options: readonly ConfigOptionChoice[]
}

/** Authentication method advertised by an ACP agent during `initialize`. */
export interface AuthMethodInfo {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** Normalized capability matrix discovered during `probe()`. */
export interface HarnessCapabilities {
  readonly multiTurn: boolean
  readonly loadSession: boolean
  readonly resumeSession: boolean
  readonly listSessions: boolean
  readonly forkSession: boolean
  readonly closeSession: boolean
  readonly nativeSteer: boolean
  readonly inProcess?: boolean
  readonly mcpStdio: boolean
  readonly mcpHttp: boolean
  readonly mcpSse: boolean
  readonly images: boolean
  readonly embeddedContext: boolean
  readonly additionalDirectories: boolean
}

/** Tier-1 declarative preset descriptor (built-in or registered by third-party plugins). */
export interface HarnessPresetDescriptor {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly transport: HarnessTransport
  readonly command?: string
  readonly args?: readonly string[]
  readonly url?: string
  readonly detectBinaries?: readonly string[]
  readonly versionArgs?: readonly string[]
  readonly homepage?: string
  readonly builtIn?: boolean
  readonly supportedTransports?: readonly HarnessTransport[]
  readonly cliHints?: readonly string[]
  readonly safetyNote?: string
  readonly defaultPermissionPolicy?: PermissionPolicy
  readonly defaultWorktreePolicy?: WorktreePolicy
}

/** One environment variable entry on a harness config; secrets store `credentialRef`, never raw values. */
export interface HarnessEnvEntry {
  readonly key: string
  readonly value?: string
  readonly credentialRef?: string
}

/** Persisted configuration for one harness instance. */
export interface HarnessConfig {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly presetId?: string
  readonly builtIn?: boolean
  readonly enabled: boolean
  readonly transport: HarnessTransport
  readonly command?: string
  readonly args: readonly string[]
  readonly url?: string
  readonly env: readonly HarnessEnvEntry[]
  readonly defaultModel?: string
  readonly defaultEffort?: string
  readonly defaultMode?: string
  readonly defaultPermissionPolicy: PermissionPolicy
  readonly defaultWorktreePolicy: WorktreePolicy
  readonly injectBoardMcp: boolean
  readonly maxConcurrency: number
  readonly idleTtlMs: number
  readonly updatedAt: string
}

/** Operational status of a harness derived from local detection + latest probe. */
export type HarnessStatus = 'ready' | 'unauthenticated' | 'missing' | 'error' | 'unknown'

/** Result of a live read-only `probe()` against a harness binary or endpoint. */
export interface HarnessProbeResult {
  readonly harnessId: string
  readonly status: HarnessStatus
  readonly probedAt: string
  readonly binaryPath?: string
  readonly version?: string
  readonly agentName?: string
  readonly agentVersion?: string
  readonly protocolVersion?: number
  readonly capabilities: HarnessCapabilities
  readonly authMethods: readonly AuthMethodInfo[]
  readonly configOptions: readonly ConfigOption[]
  readonly error?: string
  readonly stderr?: string
  readonly latencyMs?: number
}

/** Combined view of a harness served to Settings UI and Composer pickers. */
export interface HarnessSummary {
  readonly config: HarnessConfig
  readonly probe?: HarnessProbeResult
  readonly detectedBinaryPath?: string
  readonly detectedVersion?: string
  readonly status: HarnessStatus
  readonly supportedTransports?: readonly HarnessTransport[]
  readonly cliHints?: readonly string[]
  readonly safetyNote?: string
}

/** One result from non-destructive local PATH scanning. */
export interface LocalScanEntry {
  readonly presetId: string
  readonly binaryName: string
  readonly binaryPath?: string
  readonly version?: string
  readonly found: boolean
}

/** Agent entry parsed from the official ACP Registry JSON. */
export interface AcpRegistryAgent {
  readonly id: string
  readonly name: string
  readonly version?: string
  readonly description?: string
  readonly repository?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly transport: HarnessTransport
  readonly icon?: string
}

/** One participant slot in a reusable Swarm Team Preset. */
export interface TeamParticipantConfig {
  readonly id: string
  readonly harnessId: string
  readonly roleName: string
  readonly rolePrompt?: string
  readonly count: number
  readonly model?: string
  readonly effort?: string
  readonly permissionPolicy?: PermissionPolicy
  readonly worktreePolicy?: WorktreePolicy
}

/** Session execution mode selected in the Hero/Composer harness switcher. */
export type SessionEngineMode = 'single' | 'super-agent'

/** Per-session engine configuration persisted in SQLite and mirrored to DSH session plugin records. */
export interface SessionEngineConfig {
  readonly mode: SessionEngineMode
  readonly harnessId?: string
  readonly modelId?: string
  readonly effortId?: string
  readonly modeId?: string
  readonly permissionPolicy?: PermissionPolicy
  readonly coordinatorHarnessId?: string
  readonly coordinatorModelId?: string
  readonly participants?: readonly TeamParticipantConfig[]
  readonly teamPresetId?: string
  readonly updatedAt?: number
}

/** Reusable Swarm Team configuration (Coordinator + participant checklist). */
export interface TeamPreset {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly coordinatorHarnessId: string
  readonly coordinatorModel?: string
  readonly participants: readonly TeamParticipantConfig[]
  readonly updatedAt: string
}

/** One selectable option in an ACP/RPC permission prompt. */
export interface PermissionOption {
  readonly optionId: string
  readonly name: string
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'
}

/** Resolution of a pending permission request. */
export type PermissionDecision =
  | { readonly outcome: 'selected'; readonly optionId: string }
  | { readonly outcome: 'cancelled'; readonly reason?: string }

/** Pending permission request emitted by a worker session. */
export interface PermissionRequest {
  readonly requestId: string
  readonly harnessId: string
  readonly sessionId: string
  readonly workerId?: string
  readonly toolCallId?: string
  readonly title: string
  readonly toolKind: ToolKind
  readonly rawInput?: unknown
  readonly options: readonly PermissionOption[]
  readonly createdAt: string
}

/** Normalized token usage & context occupancy reported by a harness turn or session (tokens only; no currency/cost). */
export interface TokenUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly thoughtTokens?: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
  readonly totalTokens?: number
  readonly contextUsed?: number
  readonly contextSize?: number
}

/** Unified event stream normalized from ACP `session/update`, Pi JSONL, and DSH native events. */
export type NormalizedAgentEvent =
  | { readonly type: 'thought_chunk'; readonly text: string; readonly timestamp: string }
  | { readonly type: 'message_chunk'; readonly text: string; readonly timestamp: string }
  | {
      readonly type: 'tool_call'
      readonly toolCallId: string
      readonly title: string
      readonly kind: ToolKind
      readonly status: 'pending' | 'in_progress' | 'completed' | 'failed'
      readonly rawInput?: unknown
      readonly locations?: readonly string[]
      readonly timestamp: string
    }
  | {
      readonly type: 'tool_call_update'
      readonly toolCallId: string
      readonly title?: string
      readonly kind?: ToolKind
      readonly status?: 'pending' | 'in_progress' | 'completed' | 'failed'
      readonly rawOutput?: unknown
      readonly diff?: string
      readonly timestamp: string
    }
  | {
      readonly type: 'plan'
      readonly entries: readonly { readonly content: string; readonly status: string; readonly priority?: string }[]
      readonly timestamp: string
    }
  | { readonly type: 'config_options_updated'; readonly configOptions: readonly ConfigOption[]; readonly timestamp: string }
  | { readonly type: 'permission_requested'; readonly request: PermissionRequest; readonly timestamp: string }
  | { readonly type: 'permission_resolved'; readonly requestId: string; readonly decision: PermissionDecision; readonly timestamp: string }
  | { readonly type: 'usage_update'; readonly usage: TokenUsage; readonly timestamp: string | number }
  | { readonly type: 'turn_start'; readonly turnId?: string; readonly timestamp: string }
  | { readonly type: 'turn_end'; readonly stopReason: string; readonly error?: string; readonly usage?: TokenUsage; readonly timestamp: string }
  | { readonly type: 'error'; readonly message: string; readonly timestamp: string }

/** MCP server attachment descriptor passed into ACP `session/new` or Pi extension. */
export type McpServerSpec =
  | {
      readonly type: 'stdio'
      readonly name: string
      readonly command: string
      readonly args: readonly string[]
      readonly env?: Readonly<Record<string, string>>
    }
  | {
      readonly type: 'http'
      readonly name: string
      readonly url: string
      readonly headers?: Readonly<Record<string, string>>
    }

/** Parameters for opening or resuming a stateful harness session. */
export interface OpenSessionRequest {
  readonly config: HarnessConfig
  readonly cwd: string
  /** Existing external session ID to resume (M1 name; equivalent to `resumeExternalSessionId`). */
  readonly resumeSessionId?: string
  /** Existing external session ID to resume (M2 alias; drivers accept either field). */
  readonly resumeExternalSessionId?: string
  readonly env?: Readonly<Record<string, string>>
  /** Additional CLI arguments appended for this session (e.g. Pi `-e <ext>` board extension). */
  readonly extraArgs?: readonly string[]
  /** Additional per-session environment variables (e.g. scoped Swarm board bearer token). */
  readonly extraEnv?: Readonly<Record<string, string>>
  readonly mcpServers?: readonly McpServerSpec[]
  /** Preferred model ID override (M1 name; equivalent to `modelId`). */
  readonly model?: string
  /** Preferred model ID override (M2 alias). */
  readonly modelId?: string
  /** Preferred reasoning/thinking effort override (M1 name; equivalent to `effortId`). */
  readonly effort?: string
  /** Preferred reasoning/thinking effort override (M2 alias). */
  readonly effortId?: string
  /** Preferred agent mode override (M1 name; equivalent to `modeId`). */
  readonly mode?: string
  /** Preferred agent mode override (M2 alias). */
  readonly modeId?: string
  readonly permissionPolicy?: PermissionPolicy
  readonly onEvent?: (event: NormalizedAgentEvent) => void
  readonly onPermissionRequest?: (request: PermissionRequest) => Promise<PermissionDecision>
}

/** Terminal result of one prompt turn on a `HarnessSessionHandle`. */
export interface PromptTurnResult {
  readonly stopReason: 'end_turn' | 'max_tokens' | 'refusal' | 'cancelled' | 'error' | (string & {})
  readonly text: string
  readonly error?: string
  readonly usage?: TokenUsage
}

/** Live stateful multi-turn session handle owned by a `HarnessDriver`. */
export interface HarnessSessionHandle {
  readonly sessionId: string
  readonly harnessId: string
  readonly cwd: string
  configOptions(): readonly ConfigOption[]
  prompt(text: string, signal?: AbortSignal): Promise<PromptTurnResult>
  steer(text: string, mode?: 'steer' | 'follow_up' | 'interrupt_and_reprompt'): Promise<void>
  cancel(): Promise<void>
  setConfigOption(categoryOrId: string, value: string): Promise<readonly ConfigOption[]>
  close(): Promise<void>
}

/** Options passed to `HarnessDriver.probe()`. */
export interface ProbeOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  /** When true, also attempts an ephemeral `session/new` -> `session/close` to capture `configOptions`. */
  readonly deep?: boolean
}

/** Pluggable protocol driver (Tier-0 built-in or Tier-2 plugin-registered). */
export interface HarnessDriver {
  readonly transport: HarnessTransport
  probe(config: HarnessConfig, options?: ProbeOptions): Promise<HarnessProbeResult>
  openSession(request: OpenSessionRequest): Promise<HarnessSessionHandle>
  dispose(): Promise<void>
}

/** Persistence port injected into `HarnessRegistry` (implemented by `SwarmStorage`). */
export interface StoragePort {
  listHarnesses(): HarnessConfig[]
  getHarness(id: string): HarnessConfig | undefined
  saveHarness(config: HarnessConfig): void
  deleteHarness(id: string): boolean
  getProbeCache(harnessId: string): HarnessProbeResult | undefined
  listProbeCaches(): HarnessProbeResult[]
  saveProbeCache(result: HarnessProbeResult): void
  deleteProbeCache(harnessId: string): void
  listTeamPresets(): TeamPreset[]
  getTeamPreset(id: string): TeamPreset | undefined
  saveTeamPreset(preset: TeamPreset): void
  deleteTeamPreset(id: string): boolean
  getSessionConfig(sessionId: string): SessionEngineConfig | null
  saveSessionConfig(sessionId: string, config: SessionEngineConfig): void
  deleteSessionConfig(sessionId: string): boolean
  close(): void
}

/** Safe metadata about one credential reference (never exposes secret values). */
export interface CredentialStatus {
  readonly ref: string
  readonly configured: boolean
  readonly source?: string
  readonly writable: boolean
  readonly preview?: string
}

/** Credential store port injected into `HarnessRegistry` (backed by DSH `ctx.credentials`). */
export interface CredentialPort {
  resolve(ref: string): Promise<string | undefined>
  describe(ref: string): Promise<CredentialStatus>
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
}

/** Runtime health status of one DSH anti-corruption bridge. */
export interface CompatBridgeStatus {
  readonly name: string
  readonly side: 'host' | 'client'
  readonly status: 'active' | 'degraded' | 'unavailable'
  readonly detail?: string
}

/** Overall compatibility snapshot exposed to Settings UI. */
export interface CompatReport {
  readonly pluginVersion: string
  readonly dshVersion?: string
  readonly supportedRange: string
  readonly bridges: readonly CompatBridgeStatus[]
}

/** Input payload for upserting a harness (timestamps managed by registry). */
export type HarnessConfigInput = Omit<HarnessConfig, 'updatedAt'>

/** Input payload for upserting a team preset (timestamps managed by registry). */
export type TeamPresetInput = Omit<TeamPreset, 'updatedAt'>

/** Overall lifecycle status of a multi-harness Swarm run. */
export type SwarmStatus = 'idle' | 'running' | 'paused' | 'completed' | 'failed' | 'stopped'

/** Live operational state of one worker inside a Swarm. */
export type SwarmWorkerState =
  | 'spawning'
  | 'working'
  | 'waiting_permission'
  | 'waiting'
  | 'stopped'
  | 'error'
  | 'killed'

/** One planned workstream / thread tracked in the Swarm overview. */
export interface SwarmThread {
  readonly id: string
  readonly title: string
  readonly goal: string
  readonly workerNames: readonly string[]
  readonly status: 'pending' | 'in_progress' | 'done'
}

/** Deliverable artifact published by a worker or coordinator onto the shared board. */
export interface SwarmArtifact {
  readonly id: string
  readonly path: string
  readonly summary: string
  readonly diff?: string
  readonly createdAt: number
  readonly author: string
}

/** One append-only message on the shared Swarm blackboard. */
export interface BoardMessage {
  readonly seq: number
  readonly swarmId: string
  readonly sender: string
  readonly mentions: readonly string[]
  readonly text: string
  readonly artifacts: readonly SwarmArtifact[]
  readonly isDone: boolean
  readonly createdAt: number
}

/** One normalized real-time trace item emitted by a Swarm worker. */
export interface SwarmWorkerTraceItem {
  readonly id: string
  readonly workerId: string
  readonly kind: 'thought' | 'message' | 'tool_call' | 'plan' | 'permission' | 'error' | 'status'
  readonly title?: string
  readonly text?: string
  readonly toolCallId?: string
  readonly toolKind?: ToolKind
  readonly status?: string
  readonly diff?: string
  readonly timestamp: number
}

/** Live snapshot of one worker inside a Swarm. */
export interface SwarmWorkerSnapshot {
  readonly id: string
  readonly swarmId: string
  readonly name: string
  readonly role: string
  readonly harnessId: string
  readonly harnessName: string
  readonly transport: HarnessTransport
  readonly state: SwarmWorkerState
  readonly model?: string
  readonly effort?: string
  readonly permissionPolicy?: PermissionPolicy
  readonly worktreePolicy: WorktreePolicy
  readonly cwd: string
  readonly isWorktree: boolean
  readonly worktreeBranch?: string
  readonly worktreeWarning?: string
  readonly externalSessionId?: string
  readonly lastMessageSeq: number
  readonly startedAt: number
  readonly updatedAt: number
  readonly turnCount: number
  readonly usage?: TokenUsage
  readonly error?: string
  readonly pendingPermissionCount: number
}

/** Full live snapshot of one Swarm run served to Dashboard UIs. */
export interface SwarmSnapshot {
  readonly id: string
  readonly sessionId: string
  readonly title: string
  readonly goal: string
  readonly status: SwarmStatus
  readonly coordinatorHarnessId: string
  readonly sourceCwd: string
  readonly threads: readonly SwarmThread[]
  readonly workers: readonly SwarmWorkerSnapshot[]
  readonly pendingPermissions: readonly PermissionRequest[]
  readonly boardHead: number
  readonly usage?: TokenUsage
  readonly createdAt: number
  readonly updatedAt: number
}

/** Request payload to dynamically spawn a worker inside an active Swarm. */
export interface SpawnWorkerRequest {
  readonly swarmId: string
  readonly name: string
  readonly role: string
  readonly harnessId: string
  readonly brief: string
  readonly worktreePolicy?: WorktreePolicy
  readonly permissionPolicy?: PermissionPolicy
  readonly modelId?: string
  readonly effortId?: string
}

/** Semantic edge category in the interactive Swarm interaction topology graph. */
export type SwarmEdgeKind = 'coordinator-worker' | 'worker-worker' | 'human-worker'

/** Aggregated communication edge derived from shared-board `@mention` traffic. */
export interface SwarmInteractionEdge {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly kind: SwarmEdgeKind
  readonly count: number
  readonly doneCount: number
  readonly active: boolean
}

/** Per-Swarm summary with derived interaction topology for the Global Control Tower. */
export interface SwarmOverviewEntry {
  readonly swarm: SwarmSnapshot
  readonly messageCount: number
  readonly doneCount: number
  readonly totalTokens: number
  readonly edges: readonly SwarmInteractionEdge[]
}

/** Fleet-wide aggregate counters across all active and historical Swarms. */
export interface SwarmOverviewTotals {
  readonly totalSwarms: number
  readonly activeSwarms: number
  readonly completedSwarms: number
  readonly totalWorkers: number
  readonly workingWorkers: number
  readonly waitingWorkers: number
  readonly pendingPermissions: number
  readonly totalMessages: number
  readonly totalDone: number
  readonly totalTokens: number
  readonly workersByHarness: Readonly<Record<string, number>>
  readonly tokensByHarness: Readonly<Record<string, number>>
}

/** Response payload for the `swarm.overview` Control Tower RPC. */
export interface SwarmOverviewResponse {
  readonly totals: SwarmOverviewTotals
  readonly entries: readonly SwarmOverviewEntry[]
}

/** Typed RPC request map served over `ctx.connection.rpc.handle('/swarm', ...)`. */
export interface SwarmRpcRequestMap {
  'harnesses.list': Record<string, never>
  'harnesses.scan': Record<string, never>
  'harnesses.upsert': { readonly config: HarnessConfigInput }
  'harnesses.delete': { readonly id: string }
  'harnesses.probe': { readonly id: string; readonly deep?: boolean }
  'harnesses.registry.fetch': { readonly refresh?: boolean }
  'harnesses.registry.import': { readonly agentId: string; readonly probe?: boolean }
  'presets.list': Record<string, never>
  'presets.upsert': { readonly preset: TeamPresetInput }
  'presets.delete': { readonly id: string }
  'compat.status': Record<string, never>
  'credentials.describe': { readonly refs: readonly string[] }
  'credentials.set': { readonly ref: string; readonly value: string }
  'credentials.unset': { readonly ref: string }
  'session.config.get': { readonly sessionId: string }
  'session.config.set': { readonly sessionId: string; readonly config: SessionEngineConfig }
  'session.models.list': { readonly harnessId: string; readonly refresh?: boolean }
  'swarm.list': Record<string, never>
  'swarm.get': { readonly swarmId?: string; readonly sessionId?: string }
  'swarm.start': {
    readonly sessionId: string
    readonly title?: string
    readonly goal: string
    readonly cwd?: string
    readonly config?: SessionEngineConfig
  }
  'swarm.stop': { readonly swarmId: string }
  'swarm.worker.spawn': SpawnWorkerRequest
  'swarm.worker.steer': {
    readonly swarmId: string
    readonly workerId: string
    readonly text: string
    readonly mode?: 'steer' | 'follow_up' | 'interrupt_and_reprompt'
  }
  'swarm.worker.stop': { readonly swarmId: string; readonly workerId: string }
  'swarm.worker.kill': {
    readonly swarmId: string
    readonly workerId: string
    readonly cleanupWorktree?: boolean
  }
  'swarm.worker.diff': { readonly swarmId: string; readonly workerId: string }
  'swarm.board.post': {
    readonly swarmId: string
    readonly text: string
    readonly sender?: string
    readonly artifacts?: readonly SwarmArtifact[]
  }
  'swarm.permission.resolve': {
    readonly requestId: string
    readonly decision: PermissionDecision
  }
  'swarm.overview': Record<string, never>
}

/** Typed RPC response map served over `ctx.connection.rpc.handle('/swarm', ...)`. */
export interface SwarmRpcResponseMap {
  'harnesses.list': { readonly harnesses: HarnessSummary[] }
  'harnesses.scan': { readonly scanned: LocalScanEntry[]; readonly harnesses: HarnessSummary[] }
  'harnesses.upsert': { readonly harness: HarnessSummary }
  'harnesses.delete': { readonly deleted: boolean }
  'harnesses.probe': { readonly probe: HarnessProbeResult; readonly harness: HarnessSummary }
  'harnesses.registry.fetch': {
    readonly agents: AcpRegistryAgent[]
    readonly fetchedAt: string
    readonly error?: string
  }
  'harnesses.registry.import': { readonly harness: HarnessSummary; readonly probe?: HarnessProbeResult }
  'presets.list': { readonly presets: TeamPreset[] }
  'presets.upsert': { readonly preset: TeamPreset }
  'presets.delete': { readonly deleted: boolean }
  'compat.status': { readonly compat: CompatReport }
  'credentials.describe': { readonly statuses: Record<string, CredentialStatus> }
  'credentials.set': { readonly status: CredentialStatus }
  'credentials.unset': { readonly status: CredentialStatus }
  'session.config.get': { readonly config: SessionEngineConfig | null }
  'session.config.set': { readonly config: SessionEngineConfig }
  'session.models.list': { readonly configOptions: readonly ConfigOption[]; readonly probedAt?: number }
  'swarm.list': { readonly swarms: SwarmSnapshot[] }
  'swarm.get': {
    readonly swarm: SwarmSnapshot | null
    readonly messages: BoardMessage[]
    readonly traces: Record<string, SwarmWorkerTraceItem[]>
  }
  'swarm.start': { readonly swarm: SwarmSnapshot }
  'swarm.stop': { readonly swarm: SwarmSnapshot }
  'swarm.worker.spawn': { readonly worker: SwarmWorkerSnapshot }
  'swarm.worker.steer': { readonly ok: true }
  'swarm.worker.stop': { readonly ok: true }
  'swarm.worker.kill': { readonly ok: true }
  'swarm.worker.diff': { readonly diff: string; readonly stat: string; readonly worktreePath: string }
  'swarm.board.post': { readonly message: BoardMessage }
  'swarm.permission.resolve': { readonly ok: true }
  'swarm.overview': SwarmOverviewResponse
}

export type SwarmRpcMethod = keyof SwarmRpcRequestMap

/** Real-time push events emitted over `/api/swarm/ws`. */
export type SwarmWsEvent =
  | { readonly type: 'connected'; readonly compat: CompatReport }
  | { readonly type: 'harnesses.changed'; readonly harnesses: HarnessSummary[] }
  | { readonly type: 'harness.probed'; readonly harnessId: string; readonly probe: HarnessProbeResult }
  | { readonly type: 'presets.changed'; readonly presets: TeamPreset[] }
  | { readonly type: 'compat.changed'; readonly compat: CompatReport }
  | { readonly type: 'session-config.updated'; readonly sessionId: string; readonly config: SessionEngineConfig }
  | { readonly type: 'swarm.updated'; readonly swarm: SwarmSnapshot }
  | { readonly type: 'swarm.board.message'; readonly swarmId: string; readonly message: BoardMessage }
  | { readonly type: 'swarm.worker.trace'; readonly swarmId: string; readonly workerId: string; readonly item: SwarmWorkerTraceItem }
  | { readonly type: 'swarm.permission.requested'; readonly swarmId: string; readonly request: PermissionRequest }
  | { readonly type: 'swarm.permission.resolved'; readonly swarmId: string; readonly requestId: string }
  | {
      readonly type: 'agent.event'
      readonly swarmId?: string
      readonly workerId?: string
      readonly sessionId: string
      readonly event: NormalizedAgentEvent
    }
