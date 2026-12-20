/**
 * Pluggable Multi-Backend `AgentFactory` router (`SwarmAgentRouter`) and
 * external-harness `Agent` wrapper (`ExternalHarnessAgent` / `RoutableAgent`).
 *
 * Isolated strictly inside `src/host/dsh-bridge/`:
 * - Captures native `AgentLoop`'s `AgentFactory` via Cordis `ctx.isolate('agents')`
 *   so native DSH sessions preserve 100% original behavior with zero `setFactory` collisions.
 * - Routes sessions whose `SessionEngineConfig` selects `mode === 'single'` and an external
 *   harness (`harnessId !== 'dsh-native'`) to `ExternalHarnessRunner`, emitting durable V4
 *   `SessionEvent`s, live `agent/assistant-stream` deltas, `agent/status` transitions,
 *   `plugin:dsh-swarm/external-session` resume bindings, and `approval/request` permission prompts.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  Agent,
  AgentCancelCause,
  AgentFactory,
  AgentHandle,
  AgentOptions,
  AgentRegistry,
  AgentStatus,
  AssistantStreamFrame,
  CancelOptions,
  CreateAgentFromDataOptions,
  CreateAgentOptions,
  Inbox,
  InboxTarget,
  Model,
  ModelSelection,
  ResumeAgentOptions,
  SessionStartSource,
} from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  AssistantStreamAccumulator,
  LlmAttemptId,
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  type ContentBlock,
  type ReasoningEffortId,
  type StreamChunk,
  type TokenUsage,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type {
  EpochHeader,
  RequestContext,
  RequestHeaderReason,
  Session,
  SessionEvent,
  TurnEndReason,
} from '@deepseek-ai/dsh-session'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { evaluatePermission, type PermissionBroker } from '../../core/harness/permissions.ts'
import type { HarnessRegistry } from '../../core/harness/registry.ts'
import type {
  HarnessConfig,
  HarnessSessionHandle,
  NormalizedAgentEvent,
  PermissionDecision,
  PermissionPolicy,
  PermissionRequest,
  PromptTurnResult,
  SessionEngineConfig,
  StoragePort,
} from '../../core/harness/types.ts'
import type { SwarmOrchestrator } from '../../core/swarm/orchestrator.ts'
import {
  harnessProviderId,
  parseHarnessProviderId,
  resolveSyntheticModelSelection,
} from './synthetic-llm.ts'

/** Plugin record type for persisting session engine config inside DSH Session logs. */
export const ENGINE_CONFIG_RECORD_TYPE = 'plugin:dsh-swarm/engine-config' as const
/** Plugin record type for persisting external ACP/Pi session bindings for cold resume. */
export const EXTERNAL_SESSION_RECORD_TYPE = 'plugin:dsh-swarm/external-session' as const

/** Durable binding saved in the DSH Session log so reload/resume reconnects to the exact ACP/Pi session. */
export interface ExternalSessionBinding {
  readonly harnessId: string
  readonly externalSessionId: string
  readonly updatedAt: number
}

interface SessionStoreRecordModule {
  appendPluginRecord?: (session: Session, type: string, data: unknown) => number
  pluginRecordOf?: (event: SessionEvent) => { readonly type: string; readonly data: unknown } | undefined
}

let sessionStoreModulePromise: Promise<SessionStoreRecordModule> | undefined

async function loadSessionStoreModule(): Promise<SessionStoreRecordModule> {
  if (sessionStoreModulePromise === undefined) {
    sessionStoreModulePromise = import(/* @vite-ignore */ '@deepseek-ai/dsh-session-store' as string)
      .then((mod: unknown) => (mod ?? {}) as SessionStoreRecordModule)
      .catch(() => ({}))
  }
  return sessionStoreModulePromise
}

/**
 * Safely append an ignorable plugin record to a DSH Session via `@deepseek-ai/dsh-session-store`.
 * Falls back silently if the session-store helper is unavailable (e.g. unit-test mocks).
 */
export async function appendSwarmPluginRecord(
  session: Session,
  type: typeof ENGINE_CONFIG_RECORD_TYPE | typeof EXTERNAL_SESSION_RECORD_TYPE,
  data: unknown,
  overrideAppender?: (session: Session, type: string, data: unknown) => void,
): Promise<boolean> {
  if (overrideAppender !== undefined) {
    overrideAppender(session, type, data)
    return true
  }
  const mod = await loadSessionStoreModule()
  if (typeof mod.appendPluginRecord !== 'function') return false
  try {
    mod.appendPluginRecord(session, type, data)
    return true
  } catch {
    return false
  }
}

/**
 * Read the latest matching ignorable plugin record from a Session's committed events.
 */
export function readLatestPluginRecord<T>(session: Session, recordType: string): T | undefined {
  let events: readonly SessionEvent[]
  try {
    // oxlint-disable-next-line typescript/no-deprecated -- Synchronous snapshot read during routing/resume.
    events = session.snapshotEvents()
  } catch {
    return undefined
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event === undefined) continue
    const rec = event as { readonly type?: string; readonly ignorable?: boolean; readonly data?: unknown }
    if (rec.ignorable === true && rec.type === recordType && rec.data !== undefined) {
      return rec.data as T
    }
  }
  return undefined
}

/**
 * Resolve the effective `SessionEngineConfig` for a Session.
 *
 * Precedence:
 * 1. `storage.getSessionConfig(sessionId)` (live Hero/Composer setting in SQLite)
 * 2. Latest `'plugin:dsh-swarm/engine-config'` record in Session log
 * 3. `session.header.agentPreset` matching `'harness:<id>'`
 */
export function resolveSessionEngineConfig(
  storage: StoragePort,
  sessionId: string,
  session?: Session,
  presetOverride?: string,
): SessionEngineConfig | null {
  const fromDb = storage.getSessionConfig(sessionId)
  if (fromDb !== null) return fromDb

  if (session !== undefined) {
    const fromLog = readLatestPluginRecord<SessionEngineConfig>(session, ENGINE_CONFIG_RECORD_TYPE)
    if (fromLog !== undefined && typeof fromLog.mode === 'string') {
      return fromLog
    }
  }

  const preset = presetOverride ?? session?.header.agentPreset
  if (typeof preset === 'string' && preset.startsWith('harness:') && preset.length > 'harness:'.length) {
    return {
      mode: 'single',
      harnessId: preset.slice('harness:'.length),
    }
  }

  return null
}

function isExternalSingleMode(config: SessionEngineConfig | null): config is SessionEngineConfig & { readonly harnessId: string } {
  return (
    config !== null
    && config.mode === 'single'
    && typeof config.harnessId === 'string'
    && config.harnessId.length > 0
    && config.harnessId !== 'dsh-native'
  )
}

/**
 * Resolve the external harness execution config for a session, supporting both
 * `mode === 'single'` with an external harness and `mode === 'super-agent'` with
 * an external Coordinator harness (`coordinatorHarnessId !== 'dsh-native'`).
 */
function resolveExternalExecutionConfig(
  config: SessionEngineConfig | null,
): (SessionEngineConfig & { readonly harnessId: string }) | null {
  if (isExternalSingleMode(config)) return config
  if (
    config !== null
    && config.mode === 'super-agent'
    && typeof config.coordinatorHarnessId === 'string'
    && config.coordinatorHarnessId.length > 0
    && config.coordinatorHarnessId !== 'dsh-native'
  ) {
    return {
      ...config,
      harnessId: config.coordinatorHarnessId,
      ...(config.coordinatorModelId !== undefined ? { modelId: config.coordinatorModelId } : {}),
    }
  }
  return null
}

function extractUserText(message: UserMessage): string {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function mapStopReasonToTurnEnd(
  stopReason: string,
  errorText?: string,
  cancelCause?: AgentCancelCause,
): TurnEndReason {
  switch (stopReason) {
    case 'end_turn':
    case 'completed':
      return { kind: 'completed' }
    case 'max_tokens':
    case 'max-tokens':
      return { kind: 'max-tokens' }
    case 'refusal':
    case 'blocked':
      return { kind: 'blocked' }
    case 'cancelled':
    case 'aborted':
      return { kind: 'aborted', reason: cancelCause ?? { kind: 'user' } }
    default:
      return {
        kind: 'error',
        error: {
          code: 'UNKNOWN',
          message: errorText ?? `External harness ended with stopReason "${stopReason}"`,
        },
      }
  }
}

function mapApprovalOutcomeToDecision(
  outcome: ApprovalOutcome,
  options: PermissionRequest['options'],
): PermissionDecision {
  if (outcome === 'allowed-once') {
    const pick =
      options.find((o) => o.kind === 'allow_once')
      ?? options.find((o) => o.kind === 'allow_always')
    if (pick) return { outcome: 'selected', optionId: pick.optionId }
  }
  if (outcome === 'rejected') {
    const pick =
      options.find((o) => o.kind === 'reject_once')
      ?? options.find((o) => o.kind === 'reject_always')
    if (pick) return { outcome: 'selected', optionId: pick.optionId }
    return { outcome: 'cancelled', reason: 'Rejected by user' }
  }
  return { outcome: 'cancelled', reason: `Approval outcome: ${outcome}` }
}

function isSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Extract exact provider-reported `TokenUsage` from a `PromptTurnResult` and map
 * harness/ACP fields (`cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens`) into
 * DSH's canonical V4 `assistant/message` `TokenUsage` shape (`inputTokens`, `outputTokens`,
 * `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `totalTokens`) so both
 * DSH's `tokenUsage` projection (`StatsPills`) and `deriveTurnTokenUsage` (`TurnUsagePanel`)
 * attribute single-harness turns accurately without fabricating counts.
 */
function extractTurnTokenUsage(result: PromptTurnResult): TokenUsage | undefined {
  const candidate = result.usage as Record<string, unknown> | undefined
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') return undefined
  const inputTokens = candidate['inputTokens']
  const outputTokens = candidate['outputTokens']
  if (!isSafeNonNegativeInt(inputTokens) || !isSafeNonNegativeInt(outputTokens)) return undefined

  const rawCacheRead = candidate['cacheReadTokens'] ?? candidate['cachedReadTokens']
  const rawCacheWrite = candidate['cacheWriteTokens'] ?? candidate['cachedWriteTokens']
  const rawReasoning = candidate['reasoningTokens'] ?? candidate['thoughtTokens']
  const rawTotalTokens = candidate['totalTokens']

  const cacheReadTokens = isSafeNonNegativeInt(rawCacheRead) ? rawCacheRead : undefined
  const cacheWriteTokens = isSafeNonNegativeInt(rawCacheWrite) ? rawCacheWrite : undefined
  const reasoningTokens =
    isSafeNonNegativeInt(rawReasoning) && rawReasoning <= outputTokens ? rawReasoning : undefined

  const knownPrompt = inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
  if (!Number.isSafeInteger(knownPrompt)) return undefined

  let totalTokens: number
  if (isSafeNonNegativeInt(rawTotalTokens)) {
    const exactPrompt = rawTotalTokens - outputTokens
    const bothCachePresent = cacheReadTokens !== undefined && cacheWriteTokens !== undefined
    if (
      isSafeNonNegativeInt(exactPrompt)
      && exactPrompt >= knownPrompt
      && (!bothCachePresent || exactPrompt === knownPrompt)
    ) {
      totalTokens = rawTotalTokens
    } else {
      const derived = knownPrompt + outputTokens
      if (!Number.isSafeInteger(derived)) return undefined
      totalTokens = derived
    }
  } else {
    const derived = knownPrompt + outputTokens
    if (!Number.isSafeInteger(derived)) return undefined
    totalTokens = derived
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  }
}

const SURFACE_EVENT_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

function hasPriorSurfaceEvent(session: Session): boolean {
  try {
    // oxlint-disable-next-line typescript/no-deprecated -- Synchronous check before first turn surface append.
    const events = session.snapshotEvents()
    return events.some((ev) => SURFACE_EVENT_TYPES.has(ev.type))
  } catch {
    return false
  }
}

function sameModelSelection(
  left: Readonly<ModelSelection> | undefined,
  right: Readonly<ModelSelection> | undefined,
): boolean {
  return left === right || (
    left !== undefined
    && right !== undefined
    && left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort
  )
}

/** Dependencies injected into `ExternalHarnessAgent` / `SwarmAgentRouter`. */
export interface SwarmAgentRouterDeps {
  readonly storage: StoragePort
  readonly registry: HarnessRegistry
  readonly permissionBroker?: PermissionBroker
  readonly orchestrator?: SwarmOrchestrator
  readonly syncCoordinatorTools?: (agent: Agent) => void
  readonly ensureSyntheticModel?: (harnessId: string, modelId: string) => void
  readonly appendRecord?: (session: Session, type: string, data: unknown) => void
  readonly onExternalEvent?: (sessionId: string, event: NormalizedAgentEvent) => void
}

/**
 * Implements DSH's `Agent` interface by dynamically delegating between a native
 * `ReactLoopAgent` and an external ACP/Pi `HarnessSessionHandle` according to the
 * Session's current `SessionEngineConfig`.
 *
 * Wrapping the native `Agent` preserves exact `Session`, `Scope`, `Inbox`,
 * `ModelSelection`, and `SessionController` semantics while allowing users to switch
 * engines in `EmptyHero` or `Composer` even after a blank DSH Session is already live.
 */
export class ExternalHarnessAgent implements Agent {
  private externalStatus: AgentStatus = 'idle'
  private externalHandle: HarnessSessionHandle | undefined
  private externalHarnessId: string | undefined
  private activeTurnPromise: Promise<void> | undefined
  private activeTurnAbort: AbortController | undefined
  private activeCancelCause: AgentCancelCause | undefined
  private readonly pendingExternalQueue: Array<{ message: UserMessage; config: SessionEngineConfig & { readonly harnessId: string } }> = []
  private attemptCounter = 0
  private streamRevision = 0
  private externalModelSelection: ModelSelection | undefined
  private externalRequestHeaderLogged = false
  private activeEventSink: ((event: NormalizedAgentEvent) => void) | undefined
  private activePermissionHandler: ((request: PermissionRequest) => Promise<PermissionDecision>) | undefined
  private disposed = false

  readonly model: Model

  constructor(
    private readonly nativeAgent: Agent,
    private readonly rootAgents: AgentRegistry,
    private readonly deps: SwarmAgentRouterDeps,
  ) {
    this.model = {
      current: (): Readonly<ModelSelection> | undefined => {
        const cfg = this.currentEngineConfig()
        if (isExternalSingleMode(cfg)) {
          if (this.externalModelSelection !== undefined) {
            return { ...this.externalModelSelection }
          }
          return this.resolveExternalModelSelection(cfg)
        }
        return this.nativeAgent.model.current()
      },
      select: (selection: Readonly<ModelSelection>): void => {
        const targetHarnessId = parseHarnessProviderId(selection.provider)
        if (targetHarnessId !== undefined) {
          this.deps.ensureSyntheticModel?.(targetHarnessId, selection.model)
          this.externalModelSelection = { ...selection }
        } else {
          this.externalModelSelection = undefined
        }

        this.nativeAgent.model.select(selection)

        if (targetHarnessId === undefined) return

        const cfg = this.currentEngineConfig()
        const nextModelId = selection.model !== 'default' ? selection.model : undefined
        const nextEffortId = selection.reasoningEffort !== undefined ? String(selection.reasoningEffort) : undefined

        if (isExternalSingleMode(cfg) && cfg.harnessId === targetHarnessId) {
          if (cfg.modelId !== nextModelId || cfg.effortId !== nextEffortId) {
            const { modelId: _prevModel, effortId: _prevEffort, ...restCfg } = cfg
            const updated: SessionEngineConfig = {
              ...restCfg,
              ...(nextModelId !== undefined ? { modelId: nextModelId } : {}),
              ...(nextEffortId !== undefined ? { effortId: nextEffortId } : {}),
              updatedAt: Date.now(),
            }
            this.deps.storage.saveSessionConfig(String(this.id), updated)
          }
          if (this.externalHandle !== undefined && this.externalHarnessId === targetHarnessId) {
            if (nextModelId !== undefined) {
              void this.externalHandle.setConfigOption('model', nextModelId).catch(() => {})
            }
            if (nextEffortId !== undefined) {
              void this.externalHandle.setConfigOption('thought_level', nextEffortId).catch(() => {})
            }
          }
        } else if (this.deps.storage.getHarness(targetHarnessId) !== undefined) {
          const { modelId: _prevModel, effortId: _prevEffort, ...restCfg } = cfg ?? {}
          const updated: SessionEngineConfig = {
            ...restCfg,
            mode: 'single',
            harnessId: targetHarnessId,
            ...(nextModelId !== undefined ? { modelId: nextModelId } : {}),
            ...(nextEffortId !== undefined ? { effortId: nextEffortId } : {}),
            updatedAt: Date.now(),
          }
          this.deps.storage.saveSessionConfig(String(this.id), updated)
        }
      },
    }

    this.syncInitialExternalModelSelection()
  }

  get id() {
    return this.nativeAgent.id
  }

  get options(): AgentOptions {
    return this.nativeAgent.options
  }

  get session(): Session {
    return this.nativeAgent.session
  }

  get inbox(): Inbox {
    return this.nativeAgent.inbox
  }

  get ctx(): Context {
    return this.nativeAgent.ctx
  }

  get status(): AgentStatus {
    return this.externalStatus === 'running' ? 'running' : this.nativeAgent.status
  }

  private currentEngineConfig(): SessionEngineConfig | null {
    return resolveSessionEngineConfig(this.deps.storage, String(this.id), this.session)
  }

  private resolveExternalModelSelection(
    config: SessionEngineConfig & { readonly harnessId: string },
  ): ModelSelection {
    const summary = typeof this.deps.registry.getHarness === 'function'
      ? this.deps.registry.getHarness(config.harnessId)
      : undefined
    const harnessRecord: HarnessConfig | undefined =
      summary?.config
      ?? this.deps.storage.getHarness(config.harnessId)
      ?? undefined
    const probe = summary?.probe ?? this.deps.storage.getProbeCache(config.harnessId) ?? undefined

    const resolved = harnessRecord !== undefined
      ? resolveSyntheticModelSelection(harnessRecord, config, probe)
      : {
          provider: harnessProviderId(config.harnessId),
          model: config.modelId?.trim() || 'default',
          ...(config.effortId?.trim() ? { reasoningEffort: config.effortId.trim() } : {}),
        }

    this.deps.ensureSyntheticModel?.(config.harnessId, resolved.model)
    return {
      provider: resolved.provider,
      model: resolved.model,
      ...(resolved.reasoningEffort !== undefined
        ? { reasoningEffort: brandString<ReasoningEffortId>(resolved.reasoningEffort) }
        : {}),
    }
  }

  private refineSelectionFromHandle(
    config: SessionEngineConfig & { readonly harnessId: string },
    baseSelection: ModelSelection,
    handle: HarnessSessionHandle,
  ): ModelSelection {
    const options = typeof handle.configOptions === 'function' ? handle.configOptions() : []
    if (options.length === 0) return baseSelection

    const modelOption =
      options.find((opt) => opt.category === 'model')
      ?? options.find((opt) => /model/i.test(opt.id))
    const effortOption =
      options.find((opt) => opt.category === 'thought_level')
      ?? options.find((opt) => /^(effort|thinking|reasoning|reasoning_effort|thought_level)$/i.test(opt.id))

    const explicitModel = config.modelId?.trim()
    const liveModel = modelOption?.currentValue?.trim()
    const resolvedModel =
      (explicitModel && explicitModel !== 'default' ? explicitModel : undefined)
      ?? (liveModel && liveModel.length > 0 ? liveModel : undefined)
      ?? baseSelection.model

    const explicitEffort = config.effortId?.trim()
    const liveEffort = effortOption?.currentValue?.trim()
    const resolvedEffortStr =
      (explicitEffort && explicitEffort.length > 0 ? explicitEffort : undefined)
      ?? (liveEffort && liveEffort.length > 0 ? liveEffort : undefined)
      ?? (baseSelection.reasoningEffort !== undefined ? String(baseSelection.reasoningEffort) : undefined)

    const validEffort =
      resolvedEffortStr !== undefined
      && (effortOption === undefined
        || effortOption.options.length === 0
        || effortOption.options.some((opt) => opt.value === resolvedEffortStr))
        ? brandString<ReasoningEffortId>(resolvedEffortStr)
        : baseSelection.reasoningEffort

    const refined: ModelSelection = {
      provider: baseSelection.provider,
      model: resolvedModel,
      ...(validEffort !== undefined ? { reasoningEffort: validEffort } : {}),
    }
    this.deps.ensureSyntheticModel?.(config.harnessId, refined.model)
    return refined
  }

  /**
   * Persist `model/selection` through `nativeAgent.model.select()` so DSH's
   * `modelSelection` projection and right-hand `ModelSelect` reflect the active
   * external harness immediately on create, resume, and live switches.
   */
  private syncExternalModelSelection(selection: Readonly<ModelSelection>): void {
    this.externalModelSelection = { ...selection }
    try {
      this.nativeAgent.model.select(selection)
    } catch {
      // Non-fatal if session is not writable yet; request/header will also record the route.
    }
  }

  private syncInitialExternalModelSelection(): void {
    const cfg = this.currentEngineConfig()
    if (cfg?.mode === 'super-agent') {
      this.deps.syncCoordinatorTools?.(this.nativeAgent)
    }
    const externalCfg = resolveExternalExecutionConfig(cfg)
    if (externalCfg === null) return
    const selection = this.resolveExternalModelSelection(externalCfg)
    this.syncExternalModelSelection(selection)
  }

  private prepareSuperAgentSession(message: UserMessage, cfg: SessionEngineConfig | null): void {
    if (cfg?.mode !== 'super-agent') return
    this.deps.syncCoordinatorTools?.(this.nativeAgent)
    const promptText = extractUserText(message).trim()
    if (this.deps.orchestrator !== undefined && promptText.length > 0) {
      void this.deps.orchestrator
        .ensureSwarmForSession({
          sessionId: String(this.id),
          goal: promptText,
          cwd: this.session.header.cwd ?? process.cwd(),
          config: cfg,
          spawnParticipants: false,
        })
        .catch(() => {})
    }
  }

  private readLatestRequestHeader(): EpochHeader | undefined {
    if (typeof this.session.requestHeader === 'function') {
      return this.session.requestHeader()
    }
    try {
      // oxlint-disable-next-line typescript/no-deprecated -- Fallback for mock sessions in tests.
      const events = this.session.snapshotEvents()
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]
        if (ev?.type === 'request/header') {
          return (ev.data as { header?: EpochHeader }).header
        }
      }
    } catch {
      // Ignore snapshot failures.
    }
    return undefined
  }

  private readLatestRequestContext(): RequestContext | undefined {
    if (typeof this.session.requestContext === 'function') {
      return this.session.requestContext()
    }
    try {
      // oxlint-disable-next-line typescript/no-deprecated -- Fallback for mock sessions in tests.
      const events = this.session.snapshotEvents()
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]
        if (ev?.type === 'request/context') {
          return ev.data as RequestContext
        }
      }
    } catch {
      // Ignore snapshot failures.
    }
    return undefined
  }

  /**
   * Append canonical V4 `request/header` and `request/context` records before dispatching
   * an external harness prompt so DSH's `modelSelection` projection (`lastUsed`), turn-tail
   * route attribution, and reload restoration stay identical to native `AgentLoop`.
   */
  private recordExternalRequestEnvelope(selection: Readonly<ModelSelection>): void {
    const header: EpochHeader = {
      config: {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort !== undefined
          ? { reasoningEffort: selection.reasoningEffort }
          : {}),
      },
    }
    const baseline = this.readLatestRequestHeader()
    const sameConfig =
      baseline !== undefined
      && baseline.config.provider === header.config.provider
      && baseline.config.model === header.config.model
      && baseline.config.reasoningEffort === header.config.reasoningEffort

    if (!this.externalRequestHeaderLogged) {
      const reason: RequestHeaderReason = baseline === undefined ? 'initial' : 'resume'
      this.session.append('request/header', { header, reason })
      this.externalRequestHeaderLogged = true
    } else if (!sameConfig) {
      this.session.append('request/header', { header, reason: 'change' })
    }

    const previousContext = this.readLatestRequestContext()
    if (
      previousContext?.provider !== selection.provider
      || previousContext?.model !== selection.model
    ) {
      this.session.append('request/context', {
        provider: selection.provider,
        model: selection.model,
      })
    }
  }

  private emitStatus(status: AgentStatus): void {
    if (this.externalStatus === status) return
    this.externalStatus = status
    this.ctx.emit('agent/status', { agent: this, status })
  }

  private emitStreamFrame(frame: AssistantStreamFrame): void {
    this.ctx.emit('agent/assistant-stream', { agent: this, frame })
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    const cfg = this.currentEngineConfig()
    if (wakeup) {
      this.prepareSuperAgentSession(message, cfg)
    }
    const externalCfg = resolveExternalExecutionConfig(cfg)
    if (externalCfg === null) {
      this.nativeAgent.send(message, target, wakeup)
      return
    }
    if (!wakeup) {
      this.nativeAgent.send(message, target, false)
      return
    }
    if (target === 'next-step') {
      this.enqueueExternal(message, externalCfg, 'steer')
    } else {
      this.enqueueExternal(message, externalCfg, 'followup')
    }
  }

  followup(message: UserMessage): void {
    const cfg = this.currentEngineConfig()
    this.prepareSuperAgentSession(message, cfg)
    const externalCfg = resolveExternalExecutionConfig(cfg)
    if (externalCfg === null) {
      this.nativeAgent.followup(message)
      return
    }
    this.enqueueExternal(message, externalCfg, 'followup')
  }

  steer(message: UserMessage): void {
    const cfg = this.currentEngineConfig()
    this.prepareSuperAgentSession(message, cfg)
    const externalCfg = resolveExternalExecutionConfig(cfg)
    if (externalCfg === null) {
      this.nativeAgent.steer(message)
      return
    }
    this.enqueueExternal(message, externalCfg, 'steer')
  }

  inject(message: UserMessage): void {
    this.nativeAgent.inject(message)
  }

  cancel(cause: AgentCancelCause, options?: CancelOptions): void {
    if (this.activeTurnPromise !== undefined) {
      this.activeCancelCause = cause
      if (options?.keepInbox !== true) {
        this.pendingExternalQueue.length = 0
      }
      this.activeTurnAbort?.abort(cause)
      if (this.externalHandle !== undefined) {
        void this.externalHandle.cancel().catch(() => {})
      }
    }
    this.nativeAgent.cancel(cause, options)
  }

  async whenIdle(): Promise<void> {
    while (this.activeTurnPromise !== undefined) {
      await this.activeTurnPromise
    }
    await this.nativeAgent.whenIdle()
  }

  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.nativeAgent.runMaintenance(task)
  }

  /** Close any active external harness session handle cleanly on Agent disposal. */
  async closeExternal(): Promise<void> {
    this.disposed = true
    this.pendingExternalQueue.length = 0
    this.activeCancelCause = { kind: 'disposed' }
    this.activeTurnAbort?.abort(this.activeCancelCause)
    const handle = this.externalHandle
    this.externalHandle = undefined
    this.externalHarnessId = undefined
    if (handle !== undefined) {
      await handle.cancel().catch(() => {})
      await handle.close().catch(() => {})
    }
    if (this.activeTurnPromise !== undefined) {
      await this.activeTurnPromise.catch(() => {})
    }
  }

  private enqueueExternal(
    message: UserMessage,
    config: SessionEngineConfig & { readonly harnessId: string },
    mode: 'followup' | 'steer',
  ): void {
    if (this.disposed) return

    // If a turn is already active on the same external harness and caller sent `steer`,
    // only call live `externalHandle.steer()` when the harness supports native mid-turn steer
    // (`pi-rpc` / `dsh-native`). For ACP harnesses (`acp-stdio`/`acp-http`), route through
    // `pendingExternalQueue` so every prompt executes inside `runSingleExternalTurn()` with full V4 logging.
    const harnessRecord = this.deps.storage.getHarness(config.harnessId)
    const supportsNativeSteer =
      harnessRecord?.transport === 'pi-rpc' || harnessRecord?.transport === 'dsh-native'
    if (
      mode === 'steer'
      && supportsNativeSteer
      && this.activeTurnPromise !== undefined
      && this.externalHandle !== undefined
      && this.externalHarnessId === config.harnessId
    ) {
      const text = extractUserText(message)
      this.session.append('user/message', message, { surfaceOp: 'append' })
      void this.externalHandle.steer(text, 'steer').catch(() => {
        if (this.disposed) return
        this.pendingExternalQueue.push({ message, config })
        if (this.activeTurnPromise === undefined) {
          this.activeTurnPromise = this.drainExternalQueue().finally(() => {
            this.activeTurnPromise = undefined
          })
        }
      })
      return
    }

    this.pendingExternalQueue.push({ message, config })
    if (this.activeTurnPromise === undefined) {
      this.activeTurnPromise = this.drainExternalQueue().finally(() => {
        this.activeTurnPromise = undefined
      })
    }
  }

  private async drainExternalQueue(): Promise<void> {
    while (this.pendingExternalQueue.length > 0 && !this.disposed) {
      const next = this.pendingExternalQueue.shift()
      if (next === undefined) break
      await this.runSingleExternalTurn(next.message, next.config)
    }
  }

  private async ensureExternalHandle(
    config: SessionEngineConfig & { readonly harnessId: string },
  ): Promise<HarnessSessionHandle> {
    if (this.externalHandle !== undefined && this.externalHarnessId === config.harnessId) {
      return this.externalHandle
    }

    if (this.externalHandle !== undefined) {
      const previous = this.externalHandle
      this.externalHandle = undefined
      this.externalHarnessId = undefined
      await previous.close().catch(() => {})
    }

    const existingBinding = readLatestPluginRecord<ExternalSessionBinding>(
      this.session,
      EXTERNAL_SESSION_RECORD_TYPE,
    )
    const resumeExternalSessionId =
      existingBinding !== undefined && existingBinding.harnessId === config.harnessId
        ? existingBinding.externalSessionId
        : undefined

    const explicitModelId =
      config.modelId !== undefined && config.modelId.trim() !== '' && config.modelId.trim() !== 'default'
        ? config.modelId.trim()
        : undefined
    const cwd = this.session.header.cwd ?? process.cwd()
    const handle = await this.deps.registry.openSession(config.harnessId, {
      cwd,
      ...(resumeExternalSessionId !== undefined
        ? { resumeSessionId: resumeExternalSessionId, resumeExternalSessionId }
        : {}),
      ...(explicitModelId !== undefined ? { model: explicitModelId, modelId: explicitModelId } : {}),
      ...(config.effortId !== undefined ? { effort: config.effortId, effortId: config.effortId } : {}),
      ...(config.modeId !== undefined ? { mode: config.modeId, modeId: config.modeId } : {}),
      ...(config.permissionPolicy !== undefined ? { permissionPolicy: config.permissionPolicy } : {}),
      onEvent: (event) => {
        this.activeEventSink?.(event)
      },
      onPermissionRequest: (req) => {
        if (this.activePermissionHandler !== undefined) {
          return this.activePermissionHandler(req)
        }
        return Promise.resolve({ outcome: 'cancelled', reason: 'No active turn for permission request' })
      },
    })

    this.externalHandle = handle
    this.externalHarnessId = config.harnessId

    if (
      existingBinding === undefined
      || existingBinding.harnessId !== config.harnessId
      || existingBinding.externalSessionId !== handle.sessionId
    ) {
      const binding: ExternalSessionBinding = {
        harnessId: config.harnessId,
        externalSessionId: handle.sessionId,
        updatedAt: Date.now(),
      }
      await appendSwarmPluginRecord(
        this.session,
        EXTERNAL_SESSION_RECORD_TYPE,
        binding,
        this.deps.appendRecord,
      )
    }

    return handle
  }

  private async handlePermissionRequest(
    policy: PermissionPolicy,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionDecision> {
    const decision = evaluatePermission(policy, request.toolKind, request.options)
    if (decision.action === 'auto') {
      return decision.decision
    }

    // Bridge to DSH's native `approval/request` waterfall so Web UI shows an interactive approval card.
    const approvalReq: ApprovalRequest = {
      agent: this,
      toolName: request.title,
      ...(request.toolCallId !== undefined ? { callId: ToolCallId(request.toolCallId) } : {}),
      reason: `External harness "${request.harnessId}" requested ${request.toolKind}: ${request.title}`,
      signal,
    }
    try {
      const outcome = await this.ctx.waterfall(
        'approval/request',
        approvalReq,
        () => Promise.resolve<ApprovalOutcome>('unavailable'),
      )
      if (outcome !== 'unavailable') {
        return mapApprovalOutcomeToDecision(outcome, request.options)
      }
    } catch {
      // Fall through to PermissionBroker if approval waterfall is absent or threw.
    }

    if (this.deps.permissionBroker !== undefined) {
      return this.deps.permissionBroker.request(
        {
          harnessId: request.harnessId,
          sessionId: request.sessionId,
          ...(request.workerId !== undefined ? { workerId: request.workerId } : {}),
          ...(request.toolCallId !== undefined ? { toolCallId: request.toolCallId } : {}),
          title: request.title,
          toolKind: request.toolKind,
          ...(request.rawInput !== undefined ? { rawInput: request.rawInput } : {}),
          options: request.options,
        },
        policy,
        { signal },
      )
    }
    return { outcome: 'cancelled', reason: 'No interactive approval handler available' }
  }

  private async runSingleExternalTurn(
    message: UserMessage,
    config: SessionEngineConfig & { readonly harnessId: string },
  ): Promise<void> {
    const abortController = new AbortController()
    this.activeTurnAbort = abortController
    this.activeCancelCause = undefined

    const turn = this.rootAgents.turnBoundaryOf(this.session).lastTurn + 1
    const step = 1
    let effectiveSelection = this.resolveExternalModelSelection(config)
    this.syncExternalModelSelection(effectiveSelection)

    const attemptId = LlmAttemptId(`${this.id}-ext-${++this.attemptCounter}`)
    const accumulator = new AssistantStreamAccumulator()
    let liveStarted = false
    let chunkIndex = 0
    let nextBlockIndex = 0
    let thoughtBlockIndex: number | undefined
    let textBlockIndex: number | undefined
    let textBuffer = ''
    let thoughtBuffer = ''
    const seenToolCalls = new Set<string>()
    const settledToolResults = new Set<string>()

    const ensureStreamStarted = (): void => {
      if (liveStarted) return
      liveStarted = true
      this.emitStreamFrame({
        type: 'start',
        attemptId,
        revision: ++this.streamRevision,
        turn,
        step,
      })
    }

    const pushChunk = (chunk: StreamChunk): void => {
      ensureStreamStarted()
      const time = Date.now()
      accumulator.push({ time, chunk })
      this.emitStreamFrame({
        type: 'chunk',
        attemptId,
        revision: ++this.streamRevision,
        index: chunkIndex++,
        time,
        chunk,
      })
    }

    const pushThoughtDelta = (text: string): void => {
      if (thoughtBlockIndex === undefined) {
        thoughtBlockIndex = nextBlockIndex++
        pushChunk({ type: 'block-start', index: thoughtBlockIndex, blockType: 'reasoning' })
      }
      thoughtBuffer += text
      pushChunk({ type: 'reasoning-delta', index: thoughtBlockIndex, text })
    }

    const pushTextDelta = (text: string): void => {
      if (textBlockIndex === undefined) {
        textBlockIndex = nextBlockIndex++
        pushChunk({ type: 'block-start', index: textBlockIndex, blockType: 'text' })
      }
      textBuffer += text
      pushChunk({ type: 'text-delta', index: textBlockIndex, text })
    }

    const onEvent = (event: NormalizedAgentEvent): void => {
      this.deps.onExternalEvent?.(String(this.id), event)
      switch (event.type) {
        case 'thought_chunk':
          if (event.text.length > 0) {
            pushThoughtDelta(event.text)
          }
          break
        case 'message_chunk':
          if (event.text.length > 0) {
            pushTextDelta(event.text)
          }
          break
        case 'tool_call': {
          if (seenToolCalls.has(event.toolCallId)) break
          seenToolCalls.add(event.toolCallId)
          let argsJson = '{}'
          try {
            argsJson = JSON.stringify(event.rawInput ?? {})
          } catch {
            argsJson = '{}'
          }
          this.session.append('tool/call', {
            turn,
            step,
            callId: ToolCallId(event.toolCallId),
            name: event.title,
            arguments: argsJson,
          })
          break
        }
        case 'tool_call_update': {
          if (
            (event.status === 'completed' || event.status === 'failed')
            && !settledToolResults.has(event.toolCallId)
          ) {
            if (!seenToolCalls.has(event.toolCallId)) {
              seenToolCalls.add(event.toolCallId)
              this.session.append('tool/call', {
                turn,
                step,
                callId: ToolCallId(event.toolCallId),
                name: event.title ?? 'tool',
                arguments: '{}',
              })
            }
            settledToolResults.add(event.toolCallId)
            const outputText =
              typeof event.rawOutput === 'string'
                ? event.rawOutput
                : event.rawOutput !== undefined
                  ? JSON.stringify(event.rawOutput)
                  : event.diff ?? ''
            this.session.append(
              'tool/result',
              {
                turn,
                step,
                message: createToolResultMessage({
                  callId: ToolCallId(event.toolCallId),
                  content: [{ type: 'text', text: outputText }],
                  isError: event.status === 'failed',
                }),
              },
              { surfaceOp: 'append' },
            )
          }
          break
        }
        default:
          break
      }
    }

    const harnessRecord = this.deps.storage.getHarness(config.harnessId)
    const effectivePolicy: PermissionPolicy =
      config.permissionPolicy ?? harnessRecord?.defaultPermissionPolicy ?? 'auto-safe'

    this.emitStatus('running')
    // Match native AgentLoop ordering: `step/start` precedes surface messages so DSH ui-chat
    // classifies Step-1 human input as `groupTree: 'exchange'`, keeping TurnProcess (`Completed in Xs`)
    // placement and multi-turn folding identical to DSH Native.
    const needsProtectedSystemHead = !hasPriorSurfaceEvent(this.session)
    this.session.append('turn/start', { turn })
    this.session.append('step/start', { turn, step })
    if (needsProtectedSystemHead) {
      // Establish a hidden V4 protected first surface head (`system/message` at surface index 0)
      // so later switching this session to DSH Native / Super-Agent never fails V4 validation with
      // "system/message requires a protected first surface head".
      this.session.append(
        'system/message',
        {
          turn,
          step,
          message: createSystemMessage(''),
        },
        { surfaceOp: 'append' },
      )
    }
    this.session.append('user/message', message, { surfaceOp: 'append' })

    let turnEnd: TurnEndReason = { kind: 'completed' }
    this.activeEventSink = onEvent
    this.activePermissionHandler = (req) =>
      this.handlePermissionRequest(effectivePolicy, req, abortController.signal)

    try {
      const result = await this.rootAgents.withInitiator(this, async () => {
        const handle = await this.ensureExternalHandle(config)
        const refinedSelection = this.refineSelectionFromHandle(config, effectiveSelection, handle)
        if (!sameModelSelection(refinedSelection, effectiveSelection)) {
          effectiveSelection = refinedSelection
          this.syncExternalModelSelection(effectiveSelection)
        }
        this.recordExternalRequestEnvelope(effectiveSelection)

        const promptText = extractUserText(message)
        return handle.prompt(promptText, abortController.signal)
      })

      const finalText = textBuffer.length > 0 ? textBuffer : result.text
      if (textBuffer.length === 0 && result.text.length > 0) {
        pushTextDelta(result.text)
      }

      const contentBlocks: ContentBlock[] = []
      if (thoughtBuffer.length > 0) {
        const block: ContentBlock = { type: 'reasoning', text: thoughtBuffer }
        contentBlocks.push(block)
        if (thoughtBlockIndex !== undefined) {
          pushChunk({ type: 'block-end', index: thoughtBlockIndex, block })
        }
      }
      if (finalText.length > 0 || contentBlocks.length === 0) {
        const block: ContentBlock = { type: 'text', text: finalText }
        contentBlocks.push(block)
        if (textBlockIndex !== undefined) {
          pushChunk({ type: 'block-end', index: textBlockIndex, block })
        }
      }

      const assistantMsg = createAssistantMessage({
        content: contentBlocks,
        source: {
          provider: effectiveSelection.provider,
          model: effectiveSelection.model,
        },
      })

      const isInterrupted =
        abortController.signal.aborted
        || result.stopReason === 'cancelled'
        || result.stopReason === 'aborted'
      const usage = extractTurnTokenUsage(result)

      const committed = this.session.append(
        'assistant/message',
        {
          turn,
          step,
          message: assistantMsg,
          ...(usage !== undefined ? { usage } : {}),
          stream: [...accumulator.snapshot()],
          ...(isInterrupted ? { interrupted: true as const } : {}),
        },
        { surfaceOp: 'append' },
      )

      if (liveStarted) {
        this.emitStreamFrame({
          type: 'end',
          attemptId,
          revision: ++this.streamRevision,
          index: chunkIndex,
          outcome: {
            kind: 'committed',
            eventType: 'assistant/message',
            seq: committed.seq,
          },
        })
      }

      turnEnd = mapStopReasonToTurnEnd(
        abortController.signal.aborted ? 'cancelled' : result.stopReason,
        result.error,
        this.activeCancelCause,
      )
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      if (liveStarted) {
        const attemptEvent = this.session.append('assistant/attempt', {
          turn,
          step,
          stream: [...accumulator.snapshot()],
        })
        this.emitStreamFrame({
          type: 'end',
          attemptId,
          revision: ++this.streamRevision,
          index: chunkIndex,
          outcome: {
            kind: 'committed',
            eventType: 'assistant/attempt',
            seq: attemptEvent.seq,
          },
        })
      }
      turnEnd = abortController.signal.aborted
        ? { kind: 'aborted', reason: this.activeCancelCause ?? { kind: 'user' } }
        : {
            kind: 'error',
            error: {
              code: 'UNKNOWN',
              message: errorMessage,
            },
          }
      this.ctx.emit('agent/error', {
        agent: this,
        turn,
        step,
        error: error instanceof Error ? error : new Error(errorMessage),
      })
    } finally {
      this.activeEventSink = undefined
      this.activePermissionHandler = undefined
      try {
        this.session.append('step/end', { turn, step })
        this.session.append('turn/end', { turn, reason: turnEnd })
      } catch {
        // Session may already be disposed/closed; always clear active turn state and restore idle status.
      }
      this.activeTurnAbort = undefined
      this.emitStatus('idle')
    }
  }
}

/** Optional custom factory capture hook (used in unit tests or custom AgentLoop mounts). */
export type CaptureNativeFactory = (
  ctx: Context,
  shimAgents: AgentRegistry,
) => Promise<AgentFactory | undefined>

/**
 * Multi-backend `AgentFactory` router mounting over DSH's `ctx.agents.setFactory()`.
 *
 * Captures the native `AgentLoop` factory inside a Cordis `ctx.isolate('agents')` child
 * realm so all native DSH sessions keep 100% original behavior while external-harness
 * sessions run through `ExternalHarnessAgent`.
 */
export class SwarmAgentRouter {
  private nativeFactory: AgentFactory | undefined
  private nativeFactoryReady = Promise.withResolvers<AgentFactory>()
  private nativeFactoryError: unknown
  private readonly wrappedAgents = new WeakMap<Agent, ExternalHarnessAgent>()
  private readonly liveWrappers = new Set<ExternalHarnessAgent>()

  constructor(
    private readonly ctx: Context,
    private readonly deps: SwarmAgentRouterDeps,
    private readonly captureNativeFactory?: CaptureNativeFactory,
  ) {
    // Prevent unhandled rejection if router disposes before a caller awaits nativeFactory.
    void this.nativeFactoryReady.promise.catch(() => {})
  }

  private setCapturedNativeFactory(factory: AgentFactory): () => void {
    this.nativeFactory = factory
    this.nativeFactoryReady.resolve(factory)
    return () => {
      if (this.nativeFactory === factory) {
        this.nativeFactory = undefined
        this.nativeFactoryReady = Promise.withResolvers<AgentFactory>()
        void this.nativeFactoryReady.promise.catch(() => {})
      }
    }
  }

  private wrap(nativeAgent: Agent): ExternalHarnessAgent {
    let wrapped = this.wrappedAgents.get(nativeAgent)
    if (wrapped === undefined) {
      wrapped = new ExternalHarnessAgent(nativeAgent, this.ctx.agents, this.deps)
      this.wrappedAgents.set(nativeAgent, wrapped)
      this.liveWrappers.add(wrapped)
    }
    return wrapped
  }

  /**
   * Build a plain-object `AgentRegistry` shim with NO Cordis `[symbols.tracker]`
   * or `[symbols.original]` symbols. (Wrapping a Cordis `Service` in a `Proxy`
   * forwards `[symbols.tracker]` so `getTraceable()` unwraps straight back to
   * the root `AgentRegistry`, bypassing `setFactory` interception.)
   */
  private createShimAgents(rootAgents: AgentRegistry): AgentRegistry {
    const router = this
    const shim = {
      setFactory(factory: AgentFactory): () => void {
        return router.setCapturedNativeFactory(factory)
      },
      enter(agent: Agent): () => void {
        const wrapped = router.wrap(agent)
        const detach = rootAgents.enter(wrapped)
        return () => {
          router.liveWrappers.delete(wrapped)
          detach()
        }
      },
      announce(agent: Agent, source: SessionStartSource, signal?: AbortSignal): Promise<void> {
        const wrapped = router.wrappedAgents.get(agent) ?? agent
        return rootAgents.announce(wrapped, source, signal)
      },
      withInitiator<T>(agent: Agent, operation: () => T): T {
        const wrapped = router.wrappedAgents.get(agent) ?? agent
        return rootAgents.withInitiator(wrapped, operation)
      },
      withoutInitiator<T>(operation: () => T): T {
        return rootAgents.withoutInitiator(operation)
      },
      currentInitiator(): Agent | undefined {
        return rootAgents.currentInitiator()
      },
      requireInitiator(): Agent {
        return rootAgents.requireInitiator()
      },
      turnBoundaryOf(session: Session) {
        return rootAgents.turnBoundaryOf(session)
      },
      get(id: Agent['id']): Agent | undefined {
        return rootAgents.get(id)
      },
      list(): Agent[] {
        return rootAgents.list()
      },
      create(options: CreateAgentOptions): Promise<AgentHandle> {
        return rootAgents.create(options)
      },
      resume(options: ResumeAgentOptions): Promise<AgentHandle> {
        return rootAgents.resume(options)
      },
      createFromData(
        data: Parameters<AgentFactory['createFromData']>[1],
        options: CreateAgentFromDataOptions,
      ): Promise<AgentHandle> {
        return rootAgents.createFromData(data, options)
      },
    }
    return shim as unknown as AgentRegistry
  }

  private async waitForNativeFactory(): Promise<AgentFactory> {
    if (this.nativeFactory !== undefined) return this.nativeFactory
    if (this.nativeFactoryError !== undefined) {
      throw new Error(
        `SwarmAgentRouter: native AgentLoop failed to initialize: ${String(this.nativeFactoryError)}`,
        { cause: this.nativeFactoryError },
      )
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.nativeFactoryReady.promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error('SwarmAgentRouter: timed out waiting for native AgentLoop factory'))
          }, 15_000)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private wrapHandle(handle: AgentHandle): AgentHandle {
    const wrapped = this.wrap(handle.agent)
    return {
      agent: wrapped,
      dispose: async (): Promise<void> => {
        this.liveWrappers.delete(wrapped)
        await wrapped.closeExternal()
        await handle.dispose()
      },
    }
  }

  private readonly factory: AgentFactory = {
    createAgent: async (ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> => {
      const native = await this.waitForNativeFactory()
      const handle = await native.createAgent(ownerCtx, options)
      return this.wrapHandle(handle)
    },
    resume: async (ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> => {
      const native = await this.waitForNativeFactory()
      const handle = await native.resume(ownerCtx, options)
      return this.wrapHandle(handle)
    },
    createFromData: async (
      ownerCtx: Context,
      data: Parameters<AgentFactory['createFromData']>[1],
      options: CreateAgentFromDataOptions,
    ): Promise<AgentHandle> => {
      const native = await this.waitForNativeFactory()
      const handle = await native.createFromData(ownerCtx, data, options)
      return this.wrapHandle(handle)
    },
  }

  /**
   * Capture native `AgentLoop` inside an isolated `'agents'` realm and register
   * this router as the root `ctx.agents` factory.
   */
  async start(): Promise<void> {
    const rootAgents = this.ctx.agents
    const shimAgents = this.createShimAgents(rootAgents)

    if (this.captureNativeFactory !== undefined) {
      const captured = await this.captureNativeFactory(this.ctx, shimAgents)
      if (captured !== undefined) {
        this.setCapturedNativeFactory(captured)
      }
    } else {
      await this.mountCapturedAgentLoop(shimAgents)
    }

    this.ctx.effect(() => rootAgents.setFactory(this.factory), 'dshSwarm.agentRouter.setFactory()')
    this.ctx.effect(() => async () => {
      const wrappers = [...this.liveWrappers]
      this.liveWrappers.clear()
      await Promise.allSettled(wrappers.map((w) => w.closeExternal()))
    }, 'dshSwarm.agentRouter.disposeExternals()')
  }

  private async mountCapturedAgentLoop(shimAgents: AgentRegistry): Promise<void> {
    const mod = (await import(/* @vite-ignore */ '@deepseek-ai/dsh-agent-loop' as string)) as {
      AgentLoop?: unknown
      default?: unknown
    }
    const AgentLoopPlugin = (mod.AgentLoop ?? mod.default) as Parameters<Context['plugin']>[0] | undefined
    if (AgentLoopPlugin === undefined) {
      throw new Error('SwarmAgentRouter: failed to load AgentLoop from @deepseek-ai/dsh-agent-loop')
    }
    const isolatedCtx = this.ctx.isolate('agents')
    // Provide `shimAgents` in its own synchronous child fiber so it becomes
    // FiberState.ACTIVE immediately and satisfies `AgentLoop.inject = ['agents', ...]`
    // even while this outer `async apply()` is still awaiting `loopFork.await()`.
    const shimProvider = isolatedCtx.plugin({
      name: 'dsh-swarm-agents-shim',
      apply(subCtx: Context) {
        subCtx.provide('agents', shimAgents)
      },
    })
    await shimProvider.await()
    const loopFork = isolatedCtx.plugin(AgentLoopPlugin, {})
    try {
      await loopFork.await()
    } catch (error) {
      this.nativeFactoryError = error
      this.nativeFactoryReady.reject(error)
      throw error
    }
  }
}
