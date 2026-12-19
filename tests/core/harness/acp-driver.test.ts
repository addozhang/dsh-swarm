import {
  agent,
  ndJsonStream,
  PROTOCOL_VERSION,
  type SessionNotification,
} from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AcpDriver,
  findConfigOption,
  normalizeAcpConfigOptions,
  normalizeAcpUpdate,
  type AcpTransportFactory,
} from '../../../src/core/harness/acp-driver.ts'
import { BUILTIN_HARNESS_PRESETS, createDefaultHarnessConfig } from '../../../src/core/harness/presets.ts'
import type { NormalizedAgentEvent, PermissionRequest } from '../../../src/core/harness/types.ts'

function createMockAcpFactory(): {
  readonly factory: AcpTransportFactory
  readonly spawnCount: () => number
  readonly setConfigCalls: Array<{ sessionId: string; configId: string; value: string }>
} {
  let spawns = 0
  const setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = []

  const factory: AcpTransportFactory = async () => {
    spawns += 1
    const c2a = new TransformStream<Uint8Array, Uint8Array>()
    const a2c = new TransformStream<Uint8Array, Uint8Array>()
    const clientStream = ndJsonStream(c2a.writable, a2c.readable)
    const agentStream = ndJsonStream(a2c.writable, c2a.readable)

    let sessionCounter = 0
    const mockAgent = agent()
      .onRequest('initialize', () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'Mock ACP', version: '1.0.0' },
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: false },
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { resume: {}, list: {}, fork: {}, close: {} },
        },
        authMethods: [{ id: 'mock-auth', name: 'Mock Auth' }],
      }))
      .onRequest('session/new', () => {
        sessionCounter += 1
        return {
          sessionId: `mock-sess-${sessionCounter}`,
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'mock/fast',
              options: [
                { value: 'mock/fast', name: 'Mock Fast' },
                { value: 'mock/pro', name: 'Mock Pro' },
              ],
            },
            {
              id: 'effort',
              name: 'Effort',
              category: 'thought_level',
              type: 'select',
              currentValue: 'medium',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        }
      })
      .onRequest('session/set_config_option', ({ params }) => {
        setConfigCalls.push({
          sessionId: params.sessionId,
          configId: params.configId,
          value: String(params.value),
        })
        return {
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: params.configId === 'model' ? String(params.value) : 'mock/fast',
              options: [
                { value: 'mock/fast', name: 'Mock Fast' },
                { value: 'mock/pro', name: 'Mock Pro' },
              ],
            },
            {
              id: 'effort',
              name: 'Effort',
              category: 'thought_level',
              type: 'select',
              currentValue: params.configId === 'effort' ? String(params.value) : 'medium',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        }
      })
      .onRequest('session/prompt', async ({ params, client }) => {
        const text = params.prompt
          .map((p) => (p.type === 'text' ? p.text : ''))
          .join('')

        await client.notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'thinking...' },
          },
        })

        if (text.includes('NEED_EXEC')) {
          const perm = await client.request('session/request_permission', {
            sessionId: params.sessionId,
            toolCall: { toolCallId: 'tc-1', title: 'Run shell', kind: 'execute', status: 'pending' },
            options: [
              { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
            ],
          })
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `perm=${perm.outcome.outcome}` },
            },
          })
        } else {
          await client.notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `echo:${text}` },
            },
          })
        }

        return { stopReason: 'end_turn' }
      })
      .onRequest('session/close', () => ({}))

    const agentConn = mockAgent.connect(agentStream)

    return {
      stream: clientStream,
      getStderr: () => '',
      terminate: async () => {
        agentConn.close()
      },
    }
  }

  return {
    factory,
    spawnCount: () => spawns,
    setConfigCalls,
  }
}

describe('ACP configOptions & event normalization', () => {
  it('resolves configOptions by category regardless of harness-specific id', () => {
    const options = normalizeAcpConfigOptions([
      {
        id: 'reasoning_effort',
        name: 'Reasoning',
        category: 'thought_level',
        type: 'select',
        currentValue: 'medium',
        options: [{ value: 'high', name: 'High' }],
      },
    ])
    expect(findConfigOption(options, 'thought_level')?.id).toBe('reasoning_effort')
    expect(findConfigOption(options, 'reasoning_effort')?.category).toBe('thought_level')
  })

  it('normalizes ACP session/update variants', () => {
    const msg = normalizeAcpUpdate({
      sessionId: 's1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
    } as SessionNotification)
    expect(msg?.type).toBe('message_chunk')

    const tool = normalizeAcpUpdate({
      sessionId: 's1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'Read README',
        kind: 'read',
        status: 'in_progress',
      },
    } as SessionNotification)
    expect(tool).toMatchObject({ type: 'tool_call', toolCallId: 't1', kind: 'read' })
  })
})

describe('AcpDriver (in-process mock ACP agent)', () => {
  let driver: AcpDriver | undefined

  afterEach(async () => {
    await driver?.dispose()
    driver = undefined
  })

  it('probes capabilities + deep configOptions and pools warm processes across sessions', async () => {
    const mock = createMockAcpFactory()
    driver = new AcpDriver({ transportFactory: mock.factory })
    const config = createDefaultHarnessConfig(
      BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'opencode')!,
      { enabled: true },
    )

    const probe = await driver.probe(config, { deep: true })
    expect(probe.status).toBe('ready')
    expect(probe.agentName).toBe('Mock ACP')
    expect(probe.capabilities.mcpHttp).toBe(true)
    expect(probe.capabilities.resumeSession).toBe(true)
    expect(findConfigOption(probe.configOptions, 'thought_level')?.id).toBe('effort')

    const events: NormalizedAgentEvent[] = []
    const seenPermissions: PermissionRequest[] = []

    const s1 = await driver.openSession({
      config,
      cwd: '/tmp',
      permissionPolicy: 'auto-safe',
      onEvent: (ev) => events.push(ev),
      onPermissionRequest: async (req) => {
        seenPermissions.push(req)
        return { outcome: 'selected', optionId: 'allow_once' }
      },
    })

    // Second session reuses the same pooled process!
    const s2 = await driver.openSession({ config, cwd: '/tmp' })
    expect(driver.pooledProcessCount()).toBe(1)

    // Multi-turn on s1
    const t1 = await s1.prompt('turn-1')
    expect(t1).toEqual({ stopReason: 'end_turn', text: 'echo:turn-1' })

    // Category-based config update ('thought_level' -> mock agent's 'effort')
    const updated = await s1.setConfigOption('thought_level', 'high')
    expect(mock.setConfigCalls).toContainEqual({
      sessionId: s1.sessionId,
      configId: 'effort',
      value: 'high',
    })
    expect(findConfigOption(updated, 'thought_level')?.currentValue).toBe('high')

    // Permission bridge for 'execute' under 'auto-safe' prompts user handler
    const t2 = await s1.prompt('NEED_EXEC')
    expect(seenPermissions).toHaveLength(1)
    expect(seenPermissions[0]?.toolKind).toBe('execute')
    expect(t2.text).toBe('perm=selected')
    expect(events.some((e) => e.type === 'thought_chunk')).toBe(true)

    await s1.close()
    await s2.close()
    // 1 spawn for probe + 1 pooled spawn shared across s1 & s2
    expect(mock.spawnCount()).toBe(2)
  })
})
