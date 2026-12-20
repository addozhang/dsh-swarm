/**
 * DSH-native in-process `HarnessDriver` isolated inside `src/host/dsh-bridge/`.
 *
 * Wraps `ctx.sessionController` (with fallback to `ctx.agents`) and `ctx.llm`
 * so native DeepSeek Harness sessions participate uniformly alongside external
 * ACP and Pi RPC harnesses.
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, AgentOptions, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type {
  ConfigOption,
  ConfigOptionChoice,
  HarnessCapabilities,
  HarnessConfig,
  HarnessDriver,
  HarnessProbeResult,
  HarnessSessionHandle,
  NormalizedAgentEvent,
  OpenSessionRequest,
  ProbeOptions,
  PromptTurnResult,
  TokenUsage as HarnessTokenUsage,
  ToolKind,
} from '../../core/harness/types.ts'

const NATIVE_CAPABILITIES: HarnessCapabilities = {
  multiTurn: true,
  loadSession: true,
  resumeSession: true,
  listSessions: true,
  forkSession: true,
  closeSession: true,
  nativeSteer: true,
  inProcess: true,
  mcpStdio: true,
  mcpHttp: true,
  mcpSse: false,
  images: true,
  embeddedContext: true,
  additionalDirectories: false,
}

function nowIso(): string {
  return new Date().toISOString()
}

function parseProviderModel(value: string): { provider: string; model: string } | undefined {
  const slash = value.indexOf('/')
  if (slash <= 0 || slash >= value.length - 1) return undefined
  return {
    provider: value.slice(0, slash),
    model: value.slice(slash + 1),
  }
}

function inferToolKind(toolName: string): ToolKind {
  const lower = toolName.toLowerCase()
  if (lower.includes('read') || lower.includes('view') || lower.includes('cat') || lower.includes('list')) return 'read'
  if (lower.includes('write') || lower.includes('edit') || lower.includes('patch')) return 'edit'
  if (lower.includes('delete') || lower.includes('remove')) return 'delete'
  if (lower.includes('move') || lower.includes('rename')) return 'move'
  if (lower.includes('search') || lower.includes('grep') || lower.includes('find') || lower.includes('glob')) return 'search'
  if (lower.includes('bash') || lower.includes('shell') || lower.includes('exec') || lower.includes('run')) return 'execute'
  if (lower.includes('fetch') || lower.includes('web')) return 'fetch'
  return 'other'
}

function extractTextFromBlocks(blocks: readonly { readonly type: string; readonly text?: string }[]): string {
  let out = ''
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      out += block.text
    }
  }
  return out
}

function toNonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined
}

function normalizeDshUsage(raw: unknown): HarnessTokenUsage | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  const inputTokens = toNonNegInt(rec['inputTokens'] ?? rec['uncachedInputTokens'])
  const outputTokens = toNonNegInt(rec['outputTokens'])
  const cachedReadTokens = toNonNegInt(rec['cacheReadTokens'] ?? rec['cachedReadTokens'])
  const cachedWriteTokens = toNonNegInt(rec['cacheWriteTokens'] ?? rec['cachedWriteTokens'])
  const thoughtTokens = toNonNegInt(rec['reasoningTokens'] ?? rec['thoughtTokens'])
  const explicitTotal = toNonNegInt(rec['totalTokens'])

  const hasAny =
    inputTokens !== undefined
    || outputTokens !== undefined
    || cachedReadTokens !== undefined
    || cachedWriteTokens !== undefined
    || thoughtTokens !== undefined
    || explicitTotal !== undefined
  if (!hasAny) return undefined

  const totalTokens =
    explicitTotal
    ?? ((inputTokens ?? 0) + (outputTokens ?? 0) + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0))

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    totalTokens,
  }
}

function sumHarnessUsage(
  prev: HarnessTokenUsage | undefined,
  delta: HarnessTokenUsage,
): HarnessTokenUsage {
  if (prev === undefined) return delta
  const addOpt = (a?: number, b?: number): number | undefined =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0)
  const inputTokens = addOpt(prev.inputTokens, delta.inputTokens)
  const outputTokens = addOpt(prev.outputTokens, delta.outputTokens)
  const thoughtTokens = addOpt(prev.thoughtTokens, delta.thoughtTokens)
  const cachedReadTokens = addOpt(prev.cachedReadTokens, delta.cachedReadTokens)
  const cachedWriteTokens = addOpt(prev.cachedWriteTokens, delta.cachedWriteTokens)
  const totalTokens = addOpt(prev.totalTokens, delta.totalTokens)
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
}

function mapTurnEndReason(reason: unknown): PromptTurnResult['stopReason'] {
  if (reason === null || typeof reason !== 'object') return 'end_turn'
  const kind = (reason as { kind?: unknown }).kind
  switch (kind) {
    case 'completed':
      return 'end_turn'
    case 'max-tokens':
      return 'max_tokens'
    case 'blocked':
      return 'refusal'
    case 'aborted':
      return 'cancelled'
    case 'error':
      return 'error'
    default:
      return typeof kind === 'string' ? kind : 'end_turn'
  }
}

/**
 * In-process DSH native driver implementing `HarnessDriver` for `transport: 'dsh-native'`.
 */
export class DshNativeDriver implements HarnessDriver {
  readonly transport = 'dsh-native' as const
  private readonly activeCloses = new Set<() => Promise<void>>()

  constructor(private readonly ctx: Context) {}

  private async collectConfigOptions(agent?: Agent): Promise<ConfigOption[]> {
    const llm = this.ctx.get('llm')
    if (llm === undefined) return []

    const current = agent?.model.current()
    const currentModelValue = current ? `${current.provider}/${current.model}` : undefined
    const modelChoices: ConfigOptionChoice[] = []
    let firstRoute: { provider: string; model: string } | undefined

    for (const provider of llm.listProviders()) {
      try {
        const models = await llm.listModels(provider.id)
        for (const model of models) {
          const value = `${provider.id}/${model.id}`
          if (firstRoute === undefined) {
            firstRoute = { provider: provider.id, model: model.id }
          }
          modelChoices.push({
            value,
            name: model.name || model.id,
            group: provider.name || provider.id,
          })
        }
      } catch {
        // Ignore a single failing provider catalog during non-fatal discovery.
      }
    }

    const effortMap = new Map<string, ConfigOptionChoice>()
    const effortTarget = current ?? firstRoute
    if (effortTarget !== undefined) {
      try {
        const resolved = await llm.resolveModelInfo(effortTarget.provider, effortTarget.model)
        if (resolved.reasoning?.efforts) {
          for (const effort of resolved.reasoning.efforts) {
            effortMap.set(effort.id, {
              value: effort.id,
              name: effort.name || effort.id,
              ...(effort.description !== undefined ? { description: effort.description } : {}),
            })
          }
        }
      } catch {
        // Non-fatal: exact-model reasoning discovery is optional.
      }
    }

    const options: ConfigOption[] = []
    if (modelChoices.length > 0) {
      options.push({
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        ...(currentModelValue !== undefined ? { currentValue: currentModelValue } : {}),
        options: modelChoices,
      })
    }
    if (effortMap.size > 0) {
      options.push({
        id: 'reasoning_effort',
        name: 'Thinking Effort',
        category: 'thought_level',
        type: 'select',
        ...(current?.reasoningEffort !== undefined ? { currentValue: String(current.reasoningEffort) } : {}),
        options: [...effortMap.values()],
      })
    }
    return options
  }

  async probe(config: HarnessConfig, _options?: ProbeOptions): Promise<HarnessProbeResult> {
    const started = Date.now()
    const hasController = this.ctx.get('sessionController') !== undefined
    const hasAgents = this.ctx.get('agents') !== undefined

    if (!hasController && !hasAgents) {
      return {
        harnessId: config.id,
        status: 'error',
        probedAt: nowIso(),
        agentName: 'DeepSeek Harness (Native)',
        capabilities: NATIVE_CAPABILITIES,
        authMethods: [],
        configOptions: [],
        error: 'Neither ctx.sessionController nor ctx.agents is mounted in this DSH runtime.',
        latencyMs: Date.now() - started,
      }
    }

    const configOptions = await this.collectConfigOptions()
    return {
      harnessId: config.id,
      status: 'ready',
      probedAt: nowIso(),
      agentName: 'DeepSeek Harness (Native)',
      capabilities: NATIVE_CAPABILITIES,
      authMethods: [],
      configOptions,
      latencyMs: Date.now() - started,
    }
  }

  private async resolveDefaultAgentOptions(): Promise<AgentOptions | undefined> {
    const defaultModelSvc = this.ctx.get('agentDefaultModel' as never) as
      | {
          readonly currentSelection?: () =>
            | { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string }
            | undefined
        }
      | undefined
    const sel = defaultModelSvc?.currentSelection?.()
    if (
      sel?.provider
      && sel.model
      && !sel.provider.startsWith('harness:')
    ) {
      return {
        provider: sel.provider,
        model: sel.model,
        ...(sel.reasoningEffort !== undefined && sel.reasoningEffort.length > 0
          ? { reasoningEffort: brandString<ReasoningEffortId>(sel.reasoningEffort) }
          : {}),
      }
    }

    const llm = this.ctx.get('llm')
    if (llm !== undefined) {
      try {
        for (const provider of llm.listProviders()) {
          if (provider.id.startsWith('harness:')) continue
          const models = await llm.listModels(provider.id)
          const first = models[0]
          if (first !== undefined) {
            return { provider: provider.id, model: first.id }
          }
        }
      } catch {
        // Non-fatal fallback; caller may still apply explicit model override below.
      }
    }
    return undefined
  }

  async openSession(request: OpenSessionRequest): Promise<HarnessSessionHandle> {
    let agent: Agent
    let ownedHandle: AgentHandle | undefined

    const resumeId = request.resumeExternalSessionId ?? request.resumeSessionId
    const deterministicSessionId = request.extraEnv?.['DSH_SWARM_NATIVE_SESSION_ID']?.trim()
    const sessionController = this.ctx.get('sessionController')
    const agents = this.ctx.get('agents')

    // When SwarmOrchestrator pre-binds a deterministic worker sessionId (avoiding FIFO binding races),
    // prefer `ctx.agents.create({ sessionId, options })` so `agent.id` matches before `agent/created` fires
    // AND native `AgentLoop` has a valid default `provider`/`model` when `modelId` is omitted.
    if (resumeId === undefined && deterministicSessionId && agents !== undefined) {
      const defaultOptions = await this.resolveDefaultAgentOptions()
      ownedHandle = await agents.create({
        sessionId: SessionId(deterministicSessionId),
        ...(defaultOptions !== undefined ? { options: defaultOptions } : {}),
        meta: { cwd: request.cwd },
      })
      agent = ownedHandle.agent
    } else if (sessionController !== undefined) {
      const targetId = resumeId !== undefined
        ? SessionId(resumeId)
        : (await sessionController.create({ cwd: request.cwd })).sessionId
      const resolved = await sessionController.resolveAgent(targetId)
      if ('error' in resolved) {
        throw new Error(`DshNativeDriver: failed to resolve session "${targetId}": ${resolved.error.message}`)
      }
      agent = resolved.agent
    } else {
      if (agents === undefined) {
        throw new Error('DshNativeDriver: neither ctx.sessionController nor ctx.agents is available')
      }
      if (resumeId !== undefined) {
        ownedHandle = await agents.resume({ resumeSessionId: SessionId(resumeId) })
      } else {
        const defaultOptions = await this.resolveDefaultAgentOptions()
        ownedHandle = await agents.create({
          sessionId: SessionId(deterministicSessionId || `swarm-native-${randomUUID()}`),
          ...(defaultOptions !== undefined ? { options: defaultOptions } : {}),
          meta: { cwd: request.cwd },
        })
      }
      agent = ownedHandle.agent
    }

    // Apply requested model / effort overrides if supplied (accept both M1 and M2 field aliases).
    const initialModel = request.modelId ?? request.model ?? request.config.defaultModel
    const initialEffort = request.effortId ?? request.effort ?? request.config.defaultEffort
    if (initialModel !== undefined) {
      const parsed = parseProviderModel(initialModel)
      if (parsed !== undefined) {
        agent.model.select({
          provider: parsed.provider,
          model: parsed.model,
          ...(initialEffort !== undefined
            ? { reasoningEffort: brandString<ReasoningEffortId>(initialEffort) }
            : {}),
        })
      }
    } else if (initialEffort !== undefined) {
      const current = agent.model.current()
      if (current !== undefined) {
        agent.model.select({
          provider: current.provider,
          model: current.model,
          reasoningEffort: brandString<ReasoningEffortId>(initialEffort),
        })
      }
    }

    let cachedOptions = await this.collectConfigOptions(agent)
    let closed = false
    let turnStreamText = ''
    let lastTurnEndReason: PromptTurnResult['stopReason'] = 'end_turn'
    let lastAssistantText = ''
    let turnUsage: HarnessTokenUsage | undefined

    const emit = (event: NormalizedAgentEvent): void => {
      request.onEvent?.(event)
    }

    const disposeStream = agent.ctx.on(
      'agent/assistant-stream',
      ({ agent: sourceAgent, frame }: { agent: Agent; frame: AssistantStreamFrame }) => {
        if (sourceAgent !== agent || frame.type !== 'chunk') return
        const chunk = frame.chunk as { readonly type: string; readonly text?: string }
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          turnStreamText += chunk.text
          emit({ type: 'message_chunk', text: chunk.text, timestamp: nowIso() })
        } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
          emit({ type: 'thought_chunk', text: chunk.text, timestamp: nowIso() })
        }
      },
    )

    const disposeSessionEvents = agent.ctx.on(
      'session/event',
      (session: Session, event: SessionEvent) => {
        if (session !== agent.session) return
        if (event.type === 'turn/start') {
          turnStreamText = ''
          lastAssistantText = ''
          turnUsage = undefined
          emit({ type: 'turn_start', turnId: String(event.data.turn), timestamp: nowIso() })
        } else if (event.type === 'assistant/message') {
          const text = extractTextFromBlocks(
            event.data.message.content as readonly { readonly type: string; readonly text?: string }[],
          )
          if (text.length > 0) lastAssistantText = text
          const stepUsage = normalizeDshUsage(event.data.usage)
          if (stepUsage !== undefined) {
            turnUsage = sumHarnessUsage(turnUsage, stepUsage)
            emit({ type: 'usage_update', usage: stepUsage, timestamp: nowIso() })
          }
        } else if (event.type === 'tool/call') {
          let rawInput: unknown = event.data.arguments
          try {
            rawInput = JSON.parse(event.data.arguments) as unknown
          } catch {
            // Keep raw string if model produced incomplete JSON.
          }
          emit({
            type: 'tool_call',
            toolCallId: String(event.data.callId),
            title: event.data.name,
            kind: inferToolKind(event.data.name),
            status: 'in_progress',
            rawInput,
            timestamp: nowIso(),
          })
        } else if (event.type === 'tool/result') {
          const msg = event.data.message
          emit({
            type: 'tool_call_update',
            toolCallId: String(msg.toolCallId),
            status: msg.isError === true ? 'failed' : 'completed',
            rawOutput: extractTextFromBlocks(
              msg.content as readonly { readonly type: string; readonly text?: string }[],
            ),
            timestamp: nowIso(),
          })
        } else if (event.type === 'turn/end') {
          lastTurnEndReason = mapTurnEndReason(event.data.reason)
          const errDetail =
            event.data.reason.kind === 'error'
              ? String((event.data.reason as { error?: unknown }).error ?? 'turn error')
              : undefined
          emit({
            type: 'turn_end',
            stopReason: lastTurnEndReason,
            ...(errDetail !== undefined ? { error: errDetail } : {}),
            ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
            timestamp: nowIso(),
          })
        }
      },
    )

    const closeHandle = async (): Promise<void> => {
      if (closed) return
      closed = true
      this.activeCloses.delete(closeHandle)
      try {
        // Cancel any in-flight native turn before detaching listeners (especially for sessionController-backed sessions).
        agent.cancel({ kind: 'disposed' })
      } catch {
        // Non-fatal if agent is already disposed.
      }
      disposeStream()
      disposeSessionEvents()
      if (ownedHandle !== undefined) {
        await ownedHandle.dispose()
      }
    }
    this.activeCloses.add(closeHandle)

    const handle: HarnessSessionHandle = {
      sessionId: String(agent.id),
      harnessId: request.config.id,
      cwd: request.cwd,

      configOptions: () => cachedOptions,

      prompt: async (text: string, signal?: AbortSignal): Promise<PromptTurnResult> => {
        if (closed) throw new Error('DshNativeDriver: session is closed')
        if (signal?.aborted) {
          return { stopReason: 'cancelled', text: '' }
        }
        turnStreamText = ''
        lastAssistantText = ''
        lastTurnEndReason = 'end_turn'
        turnUsage = undefined

        const onAbort = (): void => {
          agent.cancel({ kind: 'user' }, { keepInbox: true })
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        try {
          const msg = createUserMessage({
            content: [{ type: 'text', text }],
            source: { kind: 'user' },
          })
          agent.followup(msg)
          await agent.whenIdle()
          const finalText = lastAssistantText.length > 0 ? lastAssistantText : turnStreamText
          return {
            stopReason: signal?.aborted ? 'cancelled' : lastTurnEndReason,
            text: finalText,
            ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
          }
        } catch (error) {
          return {
            stopReason: 'error',
            text: lastAssistantText || turnStreamText,
            error: error instanceof Error ? error.message : String(error),
            ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
          }
        } finally {
          signal?.removeEventListener('abort', onAbort)
        }
      },

      steer: async (text: string, mode = 'steer'): Promise<void> => {
        if (closed) throw new Error('DshNativeDriver: session is closed')
        const msg = createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        })
        if (mode === 'interrupt_and_reprompt') {
          agent.cancel({ kind: 'user' }, { keepInbox: true })
          await agent.whenIdle()
          agent.followup(msg)
          return
        }
        if (mode === 'follow_up') {
          agent.followup(msg)
          return
        }
        agent.steer(msg)
      },

      cancel: async (): Promise<void> => {
        if (closed) return
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      },

      setConfigOption: async (categoryOrId: string, value: string): Promise<readonly ConfigOption[]> => {
        if (closed) throw new Error('DshNativeDriver: session is closed')
        if (categoryOrId === 'model') {
          const parsed = parseProviderModel(value)
          if (parsed === undefined) {
            throw new Error(`DshNativeDriver: model value must be "provider/model", got "${value}"`)
          }
          const current = agent.model.current()
          agent.model.select({
            provider: parsed.provider,
            model: parsed.model,
            ...(current?.reasoningEffort !== undefined ? { reasoningEffort: current.reasoningEffort } : {}),
          })
        } else if (categoryOrId === 'thought_level' || categoryOrId === 'reasoning_effort') {
          const current = agent.model.current()
          if (current === undefined) {
            throw new Error('DshNativeDriver: cannot set reasoning effort before a model is selected')
          }
          agent.model.select({
            provider: current.provider,
            model: current.model,
            ...(value.length > 0 ? { reasoningEffort: brandString<ReasoningEffortId>(value) } : {}),
          })
        } else {
          throw new Error(`DshNativeDriver: unsupported config option "${categoryOrId}"`)
        }
        cachedOptions = await this.collectConfigOptions(agent)
        emit({ type: 'config_options_updated', configOptions: cachedOptions, timestamp: nowIso() })
        return cachedOptions
      },

      close: closeHandle,
    }

    return handle
  }

  async dispose(): Promise<void> {
    const closes = [...this.activeCloses]
    this.activeCloses.clear()
    await Promise.allSettled(closes.map((fn) => fn()))
  }
}
