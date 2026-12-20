import { agent, ndJsonStream, PROTOCOL_VERSION, type SessionConfigOption } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { AcpDriver, type AcpTransportFactory } from '../../../src/core/harness/acp-driver.ts'
import { PermissionBroker } from '../../../src/core/harness/permissions.ts'
import {
  PiRpcDriver,
  type PiRpcProcessFactory,
  type PiRpcProcessLike,
} from '../../../src/core/harness/pi-rpc-driver.ts'
import { BUILTIN_HARNESS_PRESETS, createDefaultHarnessConfig } from '../../../src/core/harness/presets.ts'
import { HarnessRegistry } from '../../../src/core/harness/registry.ts'
import type {
  HarnessConfig,
  HarnessDriver,
  HarnessProbeResult,
  NormalizedAgentEvent,
  SessionEngineConfig,
  StoragePort,
  TeamPreset,
} from '../../../src/core/harness/types.ts'

function createConfigurableAcpFactory(opts: {
  readonly effortConfigId: string
  readonly resumeShouldFail?: boolean
  readonly loadShouldFail?: boolean
  readonly supportsResume?: boolean
  readonly supportsLoad?: boolean
  readonly spawnDelayMs?: number
  readonly initErrorMessage?: string
  readonly stderrText?: string
}) {
  const calls: Array<{ method: string; params: unknown }> = []
  let sessionCounter = 0
  let spawnCount = 0

  const factory: AcpTransportFactory = async () => {
    spawnCount += 1
    if (opts.spawnDelayMs && opts.spawnDelayMs > 0) {
      await new Promise((r) => setTimeout(r, opts.spawnDelayMs))
    }
    const c2a = new TransformStream<Uint8Array, Uint8Array>()
    const a2c = new TransformStream<Uint8Array, Uint8Array>()
    const clientStream = ndJsonStream(c2a.writable, a2c.readable)
    const agentStream = ndJsonStream(a2c.writable, c2a.readable)

    const cancelResolvers = new Map<string, () => void>()

    const buildConfigOptions = (
      currentModel = 'provider/default',
      currentEffort = 'medium',
      currentMode = 'build',
    ): SessionConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: currentModel,
        options: [
          { value: 'provider/default', name: 'Default' },
          { value: 'provider/opus', name: 'Opus' },
        ],
      },
      {
        id: opts.effortConfigId,
        name: 'Reasoning',
        category: 'thought_level',
        type: 'select',
        currentValue: currentEffort,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: currentMode,
        options: [
          { value: 'build', name: 'Build' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ]

    const mockAgent = agent()
      .onRequest('initialize', () => {
        if (opts.initErrorMessage) {
          throw new Error(opts.initErrorMessage)
        }
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: { name: 'Lifecycle Mock ACP', version: '2.0.0' },
          agentCapabilities: {
            loadSession: opts.supportsLoad ?? true,
            mcpCapabilities: { http: true, sse: false },
            promptCapabilities: { image: true, embeddedContext: true },
            sessionCapabilities: {
              ...(opts.supportsResume !== false ? { resume: {} } : {}),
              ...(opts.supportsLoad !== false ? { load: {} } : {}),
              close: {},
            },
          },
          authMethods: [],
        }
      })
      .onRequest('session/resume', ({ params }) => {
        calls.push({ method: 'session/resume', params })
        if (opts.resumeShouldFail) {
          throw new Error('session not active for resume')
        }
        return { configOptions: buildConfigOptions() }
      })
      .onRequest('session/load', async ({ params, client }) => {
        calls.push({ method: 'session/load', params })
        if (opts.loadShouldFail) {
          throw new Error('stored session missing')
        }
        // Simulate historical replay that MUST NOT leak into live turn chunks
        await client.notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'HISTORICAL_REPLAY_SHOULD_NOT_LEAK' },
          },
        })
        return { configOptions: buildConfigOptions() }
      })
      .onRequest('session/new', ({ params }) => {
        calls.push({ method: 'session/new', params })
        sessionCounter += 1
        return {
          sessionId: `fresh-sess-${sessionCounter}`,
          configOptions: buildConfigOptions(),
        }
      })
      .onRequest('session/set_config_option', ({ params }) => {
        calls.push({ method: 'session/set_config_option', params })
        return {
          configOptions: buildConfigOptions(
            params.configId === 'model' ? String(params.value) : 'provider/default',
            params.configId === opts.effortConfigId ? String(params.value) : 'medium',
            params.configId === 'mode' ? String(params.value) : 'build',
          ),
        }
      })
      .onNotification('session/cancel', ({ params }) => {
        calls.push({ method: 'session/cancel', params })
        cancelResolvers.get(params.sessionId)?.()
      })
      .onRequest('session/prompt', async ({ params, client }) => {
        const text = params.prompt.map((p) => (p.type === 'text' ? p.text : '')).join('')
        calls.push({ method: 'session/prompt', params: { sessionId: params.sessionId, text } })

        if (text === 'WAIT_FOR_CANCEL') {
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial-' } },
          })
          await new Promise<void>((resolve) => {
            cancelResolvers.set(params.sessionId, resolve)
          })
          cancelResolvers.delete(params.sessionId)
          return { stopReason: 'cancelled' }
        }

        if (text === 'USAGE_BOTH') {
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reviewed' } },
          })
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 18500,
              size: 200000,
              cost: { amount: 0.42, currency: 'USD' },
            },
          })
          return {
            stopReason: 'end_turn',
            usage: {
              inputTokens: 12000,
              outputTokens: 1500,
              thoughtTokens: 400,
              cachedReadTokens: 4600,
              totalTokens: 18500,
            },
          }
        }

        if (text === 'USAGE_CONTEXT_ONLY') {
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'dsh-acp' } },
          })
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 9200,
              size: 128000,
            },
          })
          return { stopReason: 'end_turn' }
        }

        if (text === 'PERM_CHECK') {
          const readPerm = await client.request('session/request_permission', {
            sessionId: params.sessionId,
            toolCall: { toolCallId: 'tc-read', title: 'Read package.json', kind: 'read', status: 'pending' },
            options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
          })
          const execPerm = await client.request('session/request_permission', {
            sessionId: params.sessionId,
            toolCall: { toolCallId: 'tc-exec', title: 'Run npm test', kind: 'execute', status: 'pending' },
            options: [
              { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
            ],
          })
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `read=${readPerm.outcome.outcome},exec=${execPerm.outcome.outcome}` },
            },
          })
          return { stopReason: 'end_turn' }
        }

        // Simulate multi-chunk async streaming to verify single-writer serialization
        await client.notify('session/update', {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `t(${text})` } },
        })
        await new Promise((r) => setTimeout(r, 15))
        await client.notify('session/update', {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `[${text}:1]` } },
        })
        await new Promise((r) => setTimeout(r, 15))
        await client.notify('session/update', {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `[${text}:2]` } },
        })
        return { stopReason: 'end_turn' }
      })
      .onRequest('session/close', ({ params }) => {
        calls.push({ method: 'session/close', params })
        return {}
      })

    const agentConn = mockAgent.connect(agentStream)
    return {
      stream: clientStream,
      getStderr: () => opts.stderrText ?? '',
      terminate: async () => {
        agentConn.close()
      },
    }
  }

  return { factory, calls, getSpawnCount: () => spawnCount }
}

describe('M2 ACP session lifecycle', () => {
  let driver: AcpDriver | undefined

  afterEach(async () => {
    await driver?.dispose()
    driver = undefined
  })

  it('falls back cleanly from session/resume -> session/load (suppressing replay) -> session/new', async () => {
    const config = createDefaultHarnessConfig(
      BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'opencode')!,
      { enabled: true },
    )

    // Case 1: resume fails -> falls back to session/load without leaking historical replay
    const loadFallback = createConfigurableAcpFactory({
      effortConfigId: 'effort',
      resumeShouldFail: true,
      loadShouldFail: false,
    })
    driver = new AcpDriver({ transportFactory: loadFallback.factory })
    const liveEvents: NormalizedAgentEvent[] = []
    const sLoad = await driver.openSession({
      config,
      cwd: '/tmp',
      resumeExternalSessionId: 'persisted-ext-1',
      onEvent: (ev) => liveEvents.push(ev),
    })
    expect(sLoad.sessionId).toBe('persisted-ext-1')
    expect(loadFallback.calls.map((c) => c.method)).toEqual(['session/resume', 'session/load'])
    expect(liveEvents.some((e) => e.type === 'message_chunk' && e.text.includes('HISTORICAL_REPLAY'))).toBe(false)
    await sLoad.close()
    await driver.dispose()

    // Case 2: both resume and load fail -> falls back to session/new
    const newFallback = createConfigurableAcpFactory({
      effortConfigId: 'thinking',
      resumeShouldFail: true,
      loadShouldFail: true,
    })
    driver = new AcpDriver({ transportFactory: newFallback.factory })
    const sNew = await driver.openSession({
      config,
      cwd: '/tmp',
      resumeExternalSessionId: 'expired-ext-2',
    })
    expect(sNew.sessionId).toBe('fresh-sess-1')
    expect(newFallback.calls.map((c) => c.method)).toEqual([
      'session/resume',
      'session/load',
      'session/new',
    ])
    await sNew.close()
  })

  it('applies per-session modelId/effortId/modeId overrides by category across distinct configId names', async () => {
    for (const effortConfigId of ['effort', 'thinking', 'reasoning_effort'] as const) {
      const mock = createConfigurableAcpFactory({ effortConfigId })
      driver = new AcpDriver({ transportFactory: mock.factory })
      const config = createDefaultHarnessConfig(
        BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'omp')!,
        { enabled: true },
      )

      const handle = await driver.openSession({
        config,
        cwd: '/tmp',
        modelId: 'provider/opus',
        effortId: 'high',
        modeId: 'plan',
      })

      const setCalls = mock.calls
        .filter((c) => c.method === 'session/set_config_option')
        .map((c) => c.params as { configId: string; value: string })

      expect(setCalls).toContainEqual(expect.objectContaining({ configId: 'mode', value: 'plan' }))
      expect(setCalls).toContainEqual(expect.objectContaining({ configId: 'model', value: 'provider/opus' }))
      expect(setCalls).toContainEqual(expect.objectContaining({ configId: effortConfigId, value: 'high' }))

      await handle.close()
      await driver.dispose()
      driver = undefined
    }
  })

  it('serializes concurrent turns, handles cancel() without wedging queue, and brokers permissions', async () => {
    const mock = createConfigurableAcpFactory({ effortConfigId: 'effort' })
    driver = new AcpDriver({ transportFactory: mock.factory })
    const config = createDefaultHarnessConfig(
      BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'opencode')!,
      { enabled: true },
    )

    const events: NormalizedAgentEvent[] = []
    const promptedTools: string[] = []
    const handle = await driver.openSession({
      config,
      cwd: '/tmp',
      permissionPolicy: 'auto-safe',
      onEvent: (ev) => events.push(ev),
      onPermissionRequest: async (req) => {
        promptedTools.push(req.title)
        return { outcome: 'selected', optionId: 'allow_once' }
      },
    })

    // Single-writer queue: two simultaneous prompt() calls run sequentially with isolated output
    const [r1, r2] = await Promise.all([handle.prompt('A'), handle.prompt('B')])
    expect(r1).toEqual({ stopReason: 'end_turn', text: '[A:1][A:2]' })
    expect(r2).toEqual({ stopReason: 'end_turn', text: '[B:1][B:2]' })

    // Mid-turn cancel() resolves cancelled AND leaves queue ready for next prompt
    const cancellingTurn = handle.prompt('WAIT_FOR_CANCEL')
    await new Promise((r) => setTimeout(r, 20))
    await handle.cancel()
    const cancelledRes = await cancellingTurn
    expect(cancelledRes.stopReason).toBe('cancelled')

    const afterCancel = await handle.prompt('AFTER_CANCEL')
    expect(afterCancel).toEqual({ stopReason: 'end_turn', text: '[AFTER_CANCEL:1][AFTER_CANCEL:2]' })

    // Permission policy: auto-safe auto-allows 'read', prompts user for 'execute'
    const permRes = await handle.prompt('PERM_CHECK')
    expect(permRes.text).toBe('read=selected,exec=selected')
    expect(promptedTools).toEqual(['Run npm test'])
    expect(events.some((e) => e.type === 'permission_requested')).toBe(true)
    expect(events.some((e) => e.type === 'permission_resolved')).toBe(true)

    await handle.close()
  })

  it('deduplicates concurrent openSession process acquires for the same harness pool key', async () => {
    const mock = createConfigurableAcpFactory({ effortConfigId: 'effort', spawnDelayMs: 35 })
    driver = new AcpDriver({ transportFactory: mock.factory })
    const config = createDefaultHarnessConfig(
      BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'opencode')!,
      { enabled: true },
    )

    const [s1, s2, s3] = await Promise.all([
      driver.openSession({ config, cwd: '/tmp' }),
      driver.openSession({ config, cwd: '/tmp' }),
      driver.openSession({ config, cwd: '/tmp' }),
    ])

    expect(mock.getSpawnCount()).toBe(1)
    expect(new Set([s1.sessionId, s2.sessionId, s3.sessionId]).size).toBe(3)
    await Promise.all([s1.close(), s2.close(), s3.close()])
  })

  it('does not double-enqueue into PermissionBroker when listener.onPermissionRequest is supplied', async () => {
    const mock = createConfigurableAcpFactory({ effortConfigId: 'effort' })
    const broker = new PermissionBroker()
    driver = new AcpDriver({ transportFactory: mock.factory, permissionBroker: broker })
    const config = createDefaultHarnessConfig(
      BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'opencode')!,
      { enabled: true },
    )

    let pendingDuringCallback = -1
    const handle = await driver.openSession({
      config,
      cwd: '/tmp',
      permissionPolicy: 'auto-safe',
      onPermissionRequest: async () => {
        pendingDuringCallback = broker.listPending().length
        return { outcome: 'selected', optionId: 'allow_once' }
      },
    })

    const permRes = await handle.prompt('PERM_CHECK')
    expect(permRes.text).toBe('read=selected,exec=selected')
    expect(pendingDuringCallback).toBe(0)
    expect(broker.listPending()).toHaveLength(0)

    await handle.close()
  })

  it('redacts board tokens, Bearer headers, and env secrets from ACP probe stderr and errors', async () => {
    const fakeToken = `dshb_${'a1b2c3d4'.repeat(6)}`
    const secretEnvVal = 'sk-live-secret-987654321'
    const bearerSecret = 'eyJhbGciOiJIUzI1NiJ9.supersecret'
    const mock = createConfigurableAcpFactory({
      effortConfigId: 'effort',
      stderrText: `auth failed token=${fakeToken} Authorization: Bearer ${bearerSecret} key=${secretEnvVal}`,
      initErrorMessage: `init failed for ${fakeToken} Bearer ${bearerSecret} env=${secretEnvVal}`,
    })
    driver = new AcpDriver({ transportFactory: mock.factory })
    const config = createDefaultHarnessConfig(
      BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'opencode')!,
      { enabled: true },
    )

    const result = await driver.probe(config, { env: { RESOLVED_SECRET: secretEnvVal } })
    expect(result.status).toBe('error')
    expect(result.stderr).not.toContain(fakeToken)
    expect(result.stderr).not.toContain(bearerSecret)
    expect(result.stderr).not.toContain(secretEnvVal)
    expect(result.stderr).toContain('[REDACTED_TOKEN]')
    expect(result.stderr).toContain('[REDACTED]')
    expect(result.error).not.toContain(fakeToken)
    expect(result.error).not.toContain(bearerSecret)
    expect(result.error).not.toContain(secretEnvVal)
  })

  it('extracts ACP usage_update + PromptResponse.usage (ignoring cost) and supports usage_update-only fallback', async () => {
    const mock = createConfigurableAcpFactory({ effortConfigId: 'effort' })
    driver = new AcpDriver({ transportFactory: mock.factory })
    const config = createDefaultHarnessConfig(
      BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'omp')!,
      { enabled: true },
    )

    const events: NormalizedAgentEvent[] = []
    const handle = await driver.openSession({
      config,
      cwd: '/tmp',
      onEvent: (ev) => events.push(ev),
    })

    // Case 1: Both usage_update (with cost) and PromptResponse.usage
    const both = await handle.prompt('USAGE_BOTH')
    expect(both).toEqual({
      stopReason: 'end_turn',
      text: 'reviewed',
      usage: {
        inputTokens: 12000,
        outputTokens: 1500,
        thoughtTokens: 400,
        cachedReadTokens: 4600,
        totalTokens: 18500,
        contextUsed: 18500,
        contextSize: 200000,
      },
    })
    expect('cost' in (both.usage ?? {})).toBe(false)
    const usageUpdates = events.filter((e) => e.type === 'usage_update')
    expect(usageUpdates).toHaveLength(1)
    expect(usageUpdates[0]?.usage).toEqual({ contextUsed: 18500, contextSize: 200000 })
    const turnEnds = events.filter((e) => e.type === 'turn_end')
    expect(turnEnds[0]?.usage).toEqual(both.usage)

    // Case 2: usage_update only (e.g. dsh --profile acp) — never fabricates zero token counts
    const ctxOnly = await handle.prompt('USAGE_CONTEXT_ONLY')
    expect(ctxOnly).toEqual({
      stopReason: 'end_turn',
      text: 'dsh-acp',
      usage: {
        contextUsed: 9200,
        contextSize: 128000,
      },
    })
    expect(ctxOnly.usage?.totalTokens).toBeUndefined()
    expect(ctxOnly.usage?.inputTokens).toBeUndefined()

    await handle.close()
  })
})

describe('M2 Pi RPC session lifecycle', () => {
  let driver: PiRpcDriver | undefined

  afterEach(async () => {
    await driver?.dispose()
    driver = undefined
  })

  it('supports switch_session -> new_session fallback, model/effort overrides, streaming, native steer/follow_up/abort', async () => {
    const sentCommands: Array<Record<string, unknown>> = []
    const listeners = new Set<(record: Record<string, unknown>) => void>()
    const emit = (record: Record<string, unknown>) => {
      for (const l of listeners) l(record)
    }

    let currentModel = { provider: 'openai', id: 'gpt-4o' }
    let currentThinking = 'low'

    const fakeProc: PiRpcProcessLike = {
      closed: false,
      getStderr: () => '',
      onEvent: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      sendCommand: async (payload) => {
        sentCommands.push(payload)
        const type = String(payload.type)
        if (type === 'switch_session') {
          return { type: 'response', command: type, success: false, error: 'not found' }
        }
        if (type === 'new_session') {
          return { type: 'response', command: type, success: true, data: { cancelled: false } }
        }
        if (type === 'set_model') {
          currentModel = { provider: String(payload.provider), id: String(payload.modelId) }
          return { type: 'response', command: type, success: true }
        }
        if (type === 'set_thinking_level') {
          currentThinking = String(payload.level)
          return { type: 'response', command: type, success: true }
        }
        if (type === 'get_state') {
          return {
            type: 'response',
            command: type,
            success: true,
            data: { sessionId: 'pi-sess-42', model: currentModel, thinkingLevel: currentThinking },
          }
        }
        if (type === 'get_available_models') {
          return {
            type: 'response',
            command: type,
            success: true,
            data: {
              models: [
                { provider: 'openai', id: 'gpt-4o', name: 'GPT-4o' },
                { provider: 'anthropic', id: 'claude-sonnet', name: 'Claude Sonnet' },
              ],
            },
          }
        }
        if (type === 'prompt') {
          setTimeout(() => {
            emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'plan...' } })
            emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'a.ts' } })
            emit({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', isError: false, result: 'ok' })
            emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello ' } })
            emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'world' } })
          }, 5)
          setTimeout(() => {
            emit({ type: 'agent_end' })
            emit({ type: 'agent_settled' })
          }, 35)
          return { type: 'response', command: type, success: true, data: { disposition: 'started' } }
        }
        return { type: 'response', command: type, success: true }
      },
      shutdown: async () => {},
    }

    const processFactory: PiRpcProcessFactory = () => fakeProc
    driver = new PiRpcDriver({ processFactory })
    const config = createDefaultHarnessConfig(
      BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'pi')!,
      { enabled: true },
    )

    const events: NormalizedAgentEvent[] = []
    const handle = await driver.openSession({
      config,
      cwd: '/tmp',
      resumeExternalSessionId: '/nonexistent/session.jsonl',
      modelId: 'anthropic/claude-sonnet',
      effortId: 'high',
      onEvent: (ev) => events.push(ev),
    })

    // Verified fallback switch_session -> new_session + model/thinking overrides
    expect(sentCommands.map((c) => c.type)).toEqual([
      'switch_session',
      'new_session',
      'get_state',
      'get_available_models',
      'set_model',
      'get_state',
      'set_thinking_level',
      'get_state',
    ])
    expect(sentCommands.find((c) => c.type === 'set_model')).toMatchObject({
      provider: 'anthropic',
      modelId: 'claude-sonnet',
    })
    expect(sentCommands.find((c) => c.type === 'set_thinking_level')).toMatchObject({ level: 'high' })

    const turnPromise = handle.prompt('inspect repo')
    // Mid-turn native steer & follow_up while streaming
    await new Promise((r) => setTimeout(r, 12))
    await handle.steer('focus on tests', 'steer')
    await handle.steer('summarize at end', 'follow_up')
    await handle.cancel()

    const result = await turnPromise
    expect(result).toEqual({ stopReason: 'end_turn', text: 'hello world' })
    expect(sentCommands.some((c) => c.type === 'steer' && c.message === 'focus on tests')).toBe(true)
    expect(sentCommands.some((c) => c.type === 'follow_up' && c.message === 'summarize at end')).toBe(true)
    expect(sentCommands.some((c) => c.type === 'abort')).toBe(true)
    expect(events.some((e) => e.type === 'thought_chunk' && e.text === 'plan...')).toBe(true)
    expect(events.some((e) => e.type === 'tool_call' && e.toolCallId === 't1')).toBe(true)
    expect(events.some((e) => e.type === 'tool_call_update' && e.status === 'completed')).toBe(true)

    await handle.close()
  })

  it('settles in-flight prompt immediately with stopReason=error when Pi subprocess crashes mid-turn', async () => {
    const eventListeners = new Set<(record: Record<string, unknown>) => void>()
    const exitListeners = new Set<(error: Error) => void>()

    const fakeProc: PiRpcProcessLike = {
      closed: false,
      getStderr: () => 'fatal segfault',
      onEvent: (listener) => {
        eventListeners.add(listener)
        return () => eventListeners.delete(listener)
      },
      onExit: (listener) => {
        exitListeners.add(listener)
        return () => exitListeners.delete(listener)
      },
      sendCommand: async (payload) => {
        const type = String(payload.type)
        if (type === 'get_state') {
          return { type: 'response', command: type, success: true, data: { sessionId: 'pi-crash-1' } }
        }
        if (type === 'get_available_models') {
          return { type: 'response', command: type, success: true, data: { models: [] } }
        }
        if (type === 'prompt') {
          setTimeout(() => {
            for (const l of eventListeners) {
              l({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'partial output' } })
            }
          }, 5)
          // Crash mid-turn without ever emitting agent_end or agent_settled
          setTimeout(() => {
            const err = new Error('Pi RPC process exited (code=137, signal=SIGKILL)')
            for (const l of exitListeners) l(err)
          }, 20)
          return { type: 'response', command: type, success: true, data: { disposition: 'started' } }
        }
        return { type: 'response', command: type, success: true, data: {} }
      },
      shutdown: async () => {},
    }

    driver = new PiRpcDriver({ processFactory: () => fakeProc })
    const config = createDefaultHarnessConfig(
      BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'pi')!,
      { enabled: true },
    )
    const events: NormalizedAgentEvent[] = []
    const handle = await driver.openSession({
      config,
      cwd: '/tmp',
      onEvent: (ev) => events.push(ev),
    })

    const result = await handle.prompt('trigger crash')
    expect(result).toMatchObject({
      stopReason: 'error',
      text: 'partial output',
      error: expect.stringContaining('SIGKILL'),
    })
    expect(events.some((e) => e.type === 'turn_end' && e.stopReason === 'error')).toBe(true)

    await handle.close()
  })

  it('redacts board tokens, Bearer headers, and env secrets from Pi probe stderr and errors', async () => {
    const fakeToken = `dshb_${'f0e1d2c3'.repeat(6)}`
    const secretEnvVal = 'sk-pi-secret-abcdef123'
    const bearerSecret = 'tok_super_secret_bearer_value'

    const fakeProc: PiRpcProcessLike = {
      closed: false,
      getStderr: () => `stderr leaked ${fakeToken} Bearer ${bearerSecret} secret=${secretEnvVal}`,
      onEvent: () => () => {},
      sendCommand: async () => {
        throw new Error(`rpc failed ${fakeToken} Bearer ${bearerSecret} key=${secretEnvVal}`)
      },
      shutdown: async () => {},
    }

    driver = new PiRpcDriver({ processFactory: () => fakeProc })
    const config = createDefaultHarnessConfig(
      BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'pi')!,
      { enabled: true },
    )

    const result = await driver.probe(config, { deep: true, env: { PI_API_KEY: secretEnvVal } })
    expect(result.status).toBe('error')
    expect(result.stderr).not.toContain(fakeToken)
    expect(result.stderr).not.toContain(bearerSecret)
    expect(result.stderr).not.toContain(secretEnvVal)
    expect(result.stderr).toContain('[REDACTED_TOKEN]')
    expect(result.stderr).toContain('[REDACTED]')
    expect(result.error).not.toContain(fakeToken)
    expect(result.error).not.toContain(bearerSecret)
    expect(result.error).not.toContain(secretEnvVal)
  })

  it('accumulates Pi RPC multi-step message_end usage without double-counting paired turn_end and ignores cost', async () => {
    const listeners = new Set<(record: Record<string, unknown>) => void>()
    const emit = (record: Record<string, unknown>) => {
      for (const l of listeners) l(record)
    }

    const fakeProc: PiRpcProcessLike = {
      closed: false,
      getStderr: () => '',
      onEvent: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      sendCommand: async (payload) => {
        const type = String(payload.type)
        if (type === 'get_state') {
          return { type: 'response', command: type, success: true, data: { sessionId: 'pi-usage-1' } }
        }
        if (type === 'get_available_models') {
          return { type: 'response', command: type, success: true, data: { models: [] } }
        }
        if (type === 'prompt') {
          setTimeout(() => {
            // User message_end (must be ignored)
            emit({ type: 'message_end', message: { role: 'user', content: 'hi' } })
            // Step 1: assistant tool-call step (both message_end and turn_end carry same usage -> count once!)
            const step1Usage = {
              input: 1000,
              output: 200,
              cacheRead: 300,
              cacheWrite: 50,
              totalTokens: 1550,
              cost: { input: 0.01, output: 0.02, total: 0.03 },
            }
            emit({ type: 'message_start' })
            emit({ type: 'message_end', message: { role: 'assistant', usage: step1Usage } })
            emit({ type: 'turn_end', message: { role: 'assistant', usage: step1Usage }, toolResults: [] })

            // Step 2: final assistant answer step
            const step2Usage = {
              input: 2000,
              output: 400,
              cacheRead: 500,
              cacheWrite: 0,
              totalTokens: 2900,
              cost: { total: 0.05 },
            }
            emit({ type: 'message_start' })
            emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done!' } })
            emit({ type: 'message_end', message: { role: 'assistant', usage: step2Usage } })
            emit({ type: 'turn_end', message: { role: 'assistant', usage: step2Usage }, toolResults: [] })

            emit({ type: 'agent_end' })
            emit({ type: 'agent_settled' })
          }, 10)
          return { type: 'response', command: type, success: true, data: { disposition: 'started' } }
        }
        return { type: 'response', command: type, success: true, data: {} }
      },
      shutdown: async () => {},
    }

    driver = new PiRpcDriver({ processFactory: () => fakeProc })
    const config = createDefaultHarnessConfig(
      BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'pi')!,
      { enabled: true },
    )

    const events: NormalizedAgentEvent[] = []
    const handle = await driver.openSession({
      config,
      cwd: '/tmp',
      onEvent: (ev) => events.push(ev),
    })

    const result = await handle.prompt('multi-step review')
    expect(result).toEqual({
      stopReason: 'end_turn',
      text: 'done!',
      usage: {
        inputTokens: 3000,
        outputTokens: 600,
        cachedReadTokens: 800,
        cachedWriteTokens: 50,
        totalTokens: 4450,
      },
    })
    expect('cost' in (result.usage ?? {})).toBe(false)

    const usageUpdates = events.filter((e) => e.type === 'usage_update')
    expect(usageUpdates).toHaveLength(2)
    expect(usageUpdates[0]?.usage.totalTokens).toBe(1550)
    expect(usageUpdates[1]?.usage.totalTokens).toBe(4450)

    const turnEnd = events.find((e) => e.type === 'turn_end')
    expect(turnEnd?.usage).toEqual(result.usage)

    await handle.close()
  })
})

describe('HarnessRegistry.getCachedOrProbeConfigOptions', () => {
  it('returns cached configOptions without re-probing and refreshes when refresh=true', async () => {
    const harnesses = new Map<string, HarnessConfig>()
    const probes = new Map<string, HarnessProbeResult>()
    const presets = new Map<string, TeamPreset>()
    const sessionConfigs = new Map<string, SessionEngineConfig>()
    const storage: StoragePort = {
      listHarnesses: () => [...harnesses.values()],
      getHarness: (id) => harnesses.get(id),
      saveHarness: (c) => {
        harnesses.set(c.id, c)
      },
      deleteHarness: (id) => harnesses.delete(id),
      getProbeCache: (id) => probes.get(id),
      listProbeCaches: () => [...probes.values()],
      saveProbeCache: (p) => {
        probes.set(p.harnessId, p)
      },
      deleteProbeCache: (id) => {
        probes.delete(id)
      },
      listTeamPresets: () => [...presets.values()],
      getTeamPreset: (id) => presets.get(id),
      saveTeamPreset: (p) => {
        presets.set(p.id, p)
      },
      deleteTeamPreset: (id) => presets.delete(id),
      getSessionConfig: (sid) => sessionConfigs.get(sid) ?? null,
      saveSessionConfig: (sid, cfg) => {
        sessionConfigs.set(sid, cfg)
      },
      deleteSessionConfig: (sid) => sessionConfigs.delete(sid),
      close: () => {},
    }

    let probeCalls = 0
    const driver: HarnessDriver = {
      transport: 'acp-stdio',
      probe: async (config) => {
        probeCalls += 1
        return {
          harnessId: config.id,
          status: 'ready',
          probedAt: new Date().toISOString(),
          capabilities: {
            multiTurn: true,
            loadSession: true,
            resumeSession: true,
            listSessions: false,
            forkSession: false,
            closeSession: true,
            nativeSteer: false,
            mcpStdio: true,
            mcpHttp: true,
            mcpSse: false,
            images: true,
            embeddedContext: true,
            additionalDirectories: false,
          },
          authMethods: [],
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: `m-${probeCalls}`,
              options: [{ value: `m-${probeCalls}`, name: `Model ${probeCalls}` }],
            },
          ],
        }
      },
      openSession: async () => {
        throw new Error('unused')
      },
      dispose: async () => {},
    }

    const registry = new HarnessRegistry({ storage, drivers: [driver] })
    const first = await registry.getCachedOrProbeConfigOptions('opencode')
    expect(probeCalls).toBe(1)
    expect(first.configOptions[0]?.currentValue).toBe('m-1')
    expect(typeof first.probedAt).toBe('number')

    // Cached hit: zero extra probes
    const second = await registry.getCachedOrProbeConfigOptions('opencode', false)
    expect(probeCalls).toBe(1)
    expect(second.configOptions[0]?.currentValue).toBe('m-1')

    // Explicit refresh: triggers new deep probe
    const third = await registry.getCachedOrProbeConfigOptions('opencode', true)
    expect(probeCalls).toBe(2)
    expect(third.configOptions[0]?.currentValue).toBe('m-2')
  })
})
