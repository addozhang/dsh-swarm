import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { DshCredentialBridge, resolveHarnessEnv } from '../../src/host/dsh-bridge/credentials.ts'
import { probeHostCompat } from '../../src/host/dsh-bridge/compat.ts'
import {
  SyntheticHarnessLlmBridge,
  harnessProviderId,
  parseHarnessProviderId,
  resolveSyntheticModelSelection,
  shortHarnessDisplayName,
} from '../../src/host/dsh-bridge/synthetic-llm.ts'
import { SwarmTransport, type SwarmRpcHandlers } from '../../src/host/dsh-bridge/transport.ts'
import type { HarnessConfig, HarnessSummary } from '../../src/core/harness/types.ts'

function fakePeer(kind: 'owner' | 'guest', aborted = false): { peer: PeerScope; controller: AbortController } {
  const controller = new AbortController()
  if (aborted) controller.abort()
  const peer = {
    id: 'peer-1',
    ctx: new Context(),
    principal: { kind },
    signal: controller.signal,
    interactions: 'answer',
    dispose: async () => { controller.abort() },
  } as unknown as PeerScope
  return { peer, controller }
}

describe('host dsh-bridge', () => {
  it('probeHostCompat reports degraded/unavailable cleanly when services are absent', () => {
    const ctx = new Context()
    const report = probeHostCompat(ctx)
    expect(report.pluginVersion).toBe('0.1.0')
    expect(report.supportedRange).toBe('>=0.2.1 <1.0.0')
    expect(report.bridges.some(b => b.name === 'connection.rpc' && b.status === 'unavailable')).toBe(true)
    expect(report.bridges.some(b => b.name === 'credentials' && b.status === 'degraded')).toBe(true)
  })

  it('DshCredentialBridge resolves ambient env when ctx.credentials is absent and rejects invalid ref names', async () => {
    const ctx = new Context()
    const bridge = new DshCredentialBridge(ctx)
    process.env.DSH_SWARM_TEST_TOKEN = 'secret-value'
    try {
      expect(await bridge.resolve('DSH_SWARM_TEST_TOKEN')).toBe('secret-value')
      const desc = await bridge.describe('DSH_SWARM_TEST_TOKEN')
      expect(desc.configured).toBe(true)
      expect(desc.writable).toBe(false)
      expect(await bridge.resolve('invalid-name!')).toBeUndefined()
      await expect(bridge.set('DSH_SWARM_TEST_TOKEN', 'x')).rejects.toThrow(/unavailable/)

      const cfg: HarnessConfig = {
        id: 'test',
        name: 'Test',
        enabled: true,
        transport: 'acp-stdio',
        command: 'echo',
        args: [],
        env: [
          { key: 'PLAIN', value: 'hello' },
          { key: 'API_KEY', credentialRef: 'DSH_SWARM_TEST_TOKEN' },
        ],
        defaultPermissionPolicy: 'ask',
        defaultWorktreePolicy: 'inherit',
        injectBoardMcp: true,
        maxConcurrency: 2,
        idleTtlMs: 60_000,
        updatedAt: new Date().toISOString(),
      }
      expect(await resolveHarnessEnv(cfg, bridge)).toEqual({
        PLAIN: 'hello',
        API_KEY: 'secret-value',
      })
    } finally {
      delete process.env.DSH_SWARM_TEST_TOKEN
    }
  })

  it('SwarmTransport enforces owner-only access on RPC and WebSocket upgrade', async () => {
    const ctx = new Context()
    type RpcHandler = (endpoint: string, payload: unknown, signal: AbortSignal, peer: PeerScope) => Promise<unknown>
    type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer, peer?: PeerScope) => void
    let registeredChannel: string | undefined
    let registeredHandler: RpcHandler | undefined
    let registeredWsPath: string | undefined
    let registeredUpgrade: UpgradeHandler | undefined

    ctx.provide('connection')
    ctx.set('connection', {
      rpc: {
        handle: (channel: string, handler: RpcHandler) => {
          registeredChannel = channel
          registeredHandler = handler
          return async () => { registeredHandler = undefined }
        },
      },
    })
    ctx.provide('webServer')
    ctx.set('webServer', {
      registerUpgrade: (route: { path: string; handler: UpgradeHandler }) => {
        registeredWsPath = route.path
        registeredUpgrade = route.handler
        return () => { registeredUpgrade = undefined }
      },
    })

    const compat = probeHostCompat(ctx)
    const noop = async () => { throw new Error('unused') }
    const handlers: SwarmRpcHandlers = {
      'harnesses.list': async () => ({ harnesses: [] }),
      'harnesses.scan': noop,
      'harnesses.upsert': noop,
      'harnesses.delete': noop,
      'harnesses.probe': noop,
      'harnesses.registry.fetch': noop,
      'harnesses.registry.import': noop,
      'presets.list': noop,
      'presets.upsert': noop,
      'presets.delete': noop,
      'compat.status': async () => ({ compat }),
      'credentials.describe': noop,
      'credentials.set': noop,
      'credentials.unset': noop,
      'session.config.get': async () => ({ config: null }),
      'session.config.set': async ({ config }) => ({ config }),
      'session.models.list': async () => ({ configOptions: [] }),
      'swarm.list': async () => ({ swarms: [] }),
      'swarm.get': async () => ({ swarm: null, messages: [], traces: {} }),
      'swarm.start': noop,
      'swarm.stop': noop,
      'swarm.worker.spawn': noop,
      'swarm.worker.steer': async () => ({ ok: true }),
      'swarm.worker.stop': async () => ({ ok: true }),
      'swarm.worker.kill': async () => ({ ok: true }),
      'swarm.worker.diff': noop,
      'swarm.board.post': noop,
      'swarm.permission.resolve': async () => ({ ok: true }),
      'swarm.overview': async () => ({
        totals: {
          totalSwarms: 0,
          activeSwarms: 0,
          completedSwarms: 0,
          totalWorkers: 0,
          workingWorkers: 0,
          waitingWorkers: 0,
          pendingPermissions: 0,
          totalMessages: 0,
          totalDone: 0,
          totalTokens: 0,
          workersByHarness: {},
          tokensByHarness: {},
        },
        entries: [],
      }),
    }

    const transport = new SwarmTransport({ ctx, handlers, getCompat: () => compat })
    transport.install()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(transport.rpcMounted).toBe(true)
    expect(transport.wsMounted).toBe(true)
    expect(registeredChannel).toBe('/swarm')
    expect(registeredWsPath).toBe('/api/swarm/ws')
    expect(registeredHandler).toBeDefined()
    expect(registeredUpgrade).toBeDefined()

    // Non-owner RPC rejected
    const { peer: guest } = fakePeer('guest')
    const guestRes = await registeredHandler!('harnesses.list', {}, new AbortController().signal, guest)
    expect(guestRes).toMatchObject({ ok: false, error: { code: 'swarm/forbidden' } })

    // Owner RPC allowed
    const { peer: owner } = fakePeer('owner')
    const okRes = await registeredHandler!('harnesses.list', {}, new AbortController().signal, owner)
    expect(okRes).toEqual({ ok: true, value: { harnesses: [] } })

    // Disposed owner peer rejected
    const { peer: disposedOwner } = fakePeer('owner', true)
    const disposedRes = await registeredHandler!('harnesses.list', {}, new AbortController().signal, disposedOwner)
    expect(disposedRes).toMatchObject({ ok: false, error: { code: 'gateway/peer-disposed' } })

    // Unknown RPC method rejected
    const missingRes = await registeredHandler!('does.not.exist', {}, new AbortController().signal, owner)
    expect(missingRes).toMatchObject({ ok: false, error: { code: 'swarm/unknown-method' } })

    // Non-owner WS upgrade receives 403 Forbidden
    let written = ''
    const fakeSocket = {
      end(chunk: string) { written += chunk },
      destroy() {},
    } as unknown as Duplex
    registeredUpgrade!({} as IncomingMessage, fakeSocket, Buffer.alloc(0), guest)
    expect(written).toContain('403 Forbidden')

    await transport.dispose()
    expect(registeredHandler).toBeUndefined()
    expect(registeredUpgrade).toBeUndefined()
  })

  it('SwarmTransport waits for webServer before calling connection.rpc.handle (startup race regression)', async () => {
    const ctx = new Context()
    let handleCalls = 0
    let registeredChannel: string | undefined

    // Mirror real DSH web startup: `connection` is provided before `webServer` binds.
    // DSH HostConnectionService.register throws if `owner.get('webServer')` is absent.
    ctx.provide('connection')
    ctx.set('connection', {
      rpc: {
        handle: (channel: string) => {
          handleCalls += 1
          if (ctx.get('webServer') === undefined) {
            throw new Error('connection: RPC channels require a WebServer')
          }
          registeredChannel = channel
          return async () => { registeredChannel = undefined }
        },
      },
    })

    const compat = probeHostCompat(ctx)
    const noop = async () => { throw new Error('unused') }
    const handlers: SwarmRpcHandlers = {
      'harnesses.list': async () => ({ harnesses: [] }),
      'harnesses.scan': noop,
      'harnesses.upsert': noop,
      'harnesses.delete': noop,
      'harnesses.probe': noop,
      'harnesses.registry.fetch': noop,
      'harnesses.registry.import': noop,
      'presets.list': noop,
      'presets.upsert': noop,
      'presets.delete': noop,
      'compat.status': async () => ({ compat }),
      'credentials.describe': noop,
      'credentials.set': noop,
      'credentials.unset': noop,
      'session.config.get': async () => ({ config: null }),
      'session.config.set': async ({ config }) => ({ config }),
      'session.models.list': async () => ({ configOptions: [] }),
      'swarm.list': async () => ({ swarms: [] }),
      'swarm.get': async () => ({ swarm: null, messages: [], traces: {} }),
      'swarm.start': noop,
      'swarm.stop': noop,
      'swarm.worker.spawn': noop,
      'swarm.worker.steer': async () => ({ ok: true }),
      'swarm.worker.stop': async () => ({ ok: true }),
      'swarm.worker.kill': async () => ({ ok: true }),
      'swarm.worker.diff': noop,
      'swarm.board.post': noop,
      'swarm.permission.resolve': async () => ({ ok: true }),
      'swarm.overview': async () => ({
        totals: {
          totalSwarms: 0,
          activeSwarms: 0,
          completedSwarms: 0,
          totalWorkers: 0,
          workingWorkers: 0,
          waitingWorkers: 0,
          pendingPermissions: 0,
          totalMessages: 0,
          totalDone: 0,
          totalTokens: 0,
          workersByHarness: {},
          tokensByHarness: {},
        },
        entries: [],
      }),
    }

    const transport = new SwarmTransport({ ctx, handlers, getCompat: () => compat })
    transport.install()
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(handleCalls).toBe(0)
    expect(transport.rpcMounted).toBe(false)

    // Once webServer becomes ready, `/swarm` RPC mounts cleanly without throwing.
    ctx.provide('webServer')
    ctx.set('webServer', {
      registerUpgrade: () => () => {},
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(handleCalls).toBe(1)
    expect(registeredChannel).toBe('/swarm')
    expect(transport.rpcMounted).toBe(true)
    expect(transport.wsMounted).toBe(true)

    await transport.dispose()
    expect(registeredChannel).toBeUndefined()
  })

  it('SyntheticHarnessLlmBridge registers harness:<id> routes on ctx.llm, exposes models/efforts/modalities, refreshes, and disposes cleanly', async () => {
    const ctx = new Context()
    const llm = new LlmRuntime(ctx)
    let summaries: HarnessSummary[] = [
      {
        config: {
          id: 'dsh-native',
          name: 'DSH Native',
          enabled: true,
          transport: 'dsh-native',
          args: [],
          env: [],
          defaultPermissionPolicy: 'auto-safe',
          defaultWorktreePolicy: 'inherit',
          injectBoardMcp: false,
          maxConcurrency: 4,
          idleTtlMs: 60_000,
          updatedAt: new Date().toISOString(),
        },
        status: 'ready',
      },
      {
        config: {
          id: 'opencode',
          name: 'OpenCode',
          enabled: true,
          transport: 'acp-stdio',
          command: 'opencode',
          args: ['acp'],
          env: [],
          defaultModel: 'github-copilot/gemini-4-neon',
          defaultEffort: 'high',
          defaultPermissionPolicy: 'auto-safe',
          defaultWorktreePolicy: 'branch',
          injectBoardMcp: true,
          maxConcurrency: 2,
          idleTtlMs: 60_000,
          updatedAt: new Date().toISOString(),
        },
        probe: {
          harnessId: 'opencode',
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
              currentValue: 'github-copilot/gemini-4-neon',
              options: [
                { value: 'github-copilot/gemini-4-neon', name: 'github-copilot/Gemini 4 Neon' },
                { value: 'deepseek/deepseek-v4-pro', name: 'deepseek/DeepSeek V4 Pro' },
                { value: 'anthropic/claude-sonnet-4', name: 'anthropic/Claude Sonnet 4' },
                { value: 'github-copilot/claude-sonnet-4', name: 'github-copilot/Claude Sonnet 4' },
              ],
            },
            {
              id: 'reasoning_effort',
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
        },
        status: 'ready',
      },
    ]

    expect(harnessProviderId('opencode')).toBe('harness:opencode')
    expect(parseHarnessProviderId('harness:opencode')).toBe('opencode')
    expect(parseHarnessProviderId('deepseek')).toBeUndefined()

    const bridge = new SyntheticHarnessLlmBridge({
      ctx,
      listHarnesses: () => summaries,
    })
    bridge.install()
    await new Promise(resolve => setTimeout(resolve, 15))

    expect(bridge.registeredProviders()).toEqual(['harness:opencode'])
    expect(bridge.compatStatus()).toMatchObject({ name: 'llm.synthetic', status: 'active' })

    const providers = llm.listProviders()
    expect(providers).toEqual([{ id: 'harness:opencode', name: 'OpenCode' }])

    const models = await llm.listModels('harness:opencode')
    expect(models.map(m => ({ id: m.id, name: m.name }))).toEqual([
      { id: 'github-copilot/gemini-4-neon', name: 'Gemini 4 Neon' },
      { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4 (anthropic)' },
      { id: 'github-copilot/claude-sonnet-4', name: 'Claude Sonnet 4 (github-copilot)' },
    ])
    expect(models[0]?.inputModalities).toEqual(['text', 'image'])

    const resolved = await llm.resolveModelInfo('harness:opencode', 'github-copilot/gemini-4-neon')
    expect(resolved.name).toBe('Gemini 4 Neon')
    expect(resolved.reasoning?.efforts.map(e => e.id)).toEqual(['low', 'medium', 'high'])
    expect(resolved.reasoning?.defaultEffort).toBe('high')

    expect(
      resolveSyntheticModelSelection(summaries[1]!, {
        mode: 'single',
        harnessId: 'opencode',
        modelId: 'deepseek/deepseek-v4-pro',
        effortId: 'low',
      }),
    ).toEqual({
      provider: 'harness:opencode',
      model: 'deepseek/deepseek-v4-pro',
      reasoningEffort: 'low',
    })

    // Unprobed external harness still registers with crisp `<ShortName> Default` fallback model
    const unprobedPi: HarnessSummary = {
      config: {
        id: 'pi',
        name: 'Pi Coding Agent (pi)',
        enabled: true,
        transport: 'pi-rpc',
        command: 'pi',
        args: ['--mode', 'rpc'],
        env: [],
        defaultPermissionPolicy: 'auto-safe',
        defaultWorktreePolicy: 'branch',
        injectBoardMcp: false,
        maxConcurrency: 2,
        idleTtlMs: 60_000,
        updatedAt: new Date().toISOString(),
      },
      status: 'unknown',
    }
    expect(shortHarnessDisplayName(unprobedPi.config)).toBe('Pi')
    expect(resolveSyntheticModelSelection(unprobedPi)).toEqual({
      provider: 'harness:pi',
      model: 'default',
    })

    summaries = [...summaries, unprobedPi]
    bridge.refresh()
    expect(bridge.registeredProviders()).toEqual(['harness:opencode', 'harness:pi'])
    const piModels = await llm.listModels('harness:pi')
    expect(piModels).toEqual([
      { provider: 'harness:pi', id: 'default', name: 'Pi Default', inputModalities: ['text'] },
    ])

    // Session-selected unlisted model is surfaced in synthetic catalog via ensureModel() with clean display name
    bridge.ensureModel('pi', 'anthropic/claude-sonnet-4-5')
    const piModelsWithExtra = await llm.listModels('harness:pi')
    expect(piModelsWithExtra.map(m => ({ id: m.id, name: m.name }))).toEqual([
      { id: 'default', name: 'Pi Default' },
      { id: 'anthropic/claude-sonnet-4-5', name: 'claude-sonnet-4-5' },
    ])

    // Disable all external harnesses and refresh -> routes removed cleanly via replace([])
    summaries = summaries.map(s =>
      s.config.id === 'dsh-native' ? s : { ...s, config: { ...s.config, enabled: false } },
    )
    bridge.refresh()
    expect(bridge.registeredProviders()).toEqual([])
    expect(llm.listProviders()).toEqual([])

    await bridge.dispose()
    await ctx.fiber.dispose()
  })

  it('SwarmTransport enforces owner-only access on M3 Swarm RPCs and broadcasts all 5 Swarm WS events', async () => {
    const ctx = new Context()
    type RpcHandler = (endpoint: string, payload: unknown, signal: AbortSignal, peer: PeerScope) => Promise<unknown>
    let registeredHandler: RpcHandler | undefined

    ctx.provide('connection')
    ctx.set('connection', {
      rpc: {
        handle: (_channel: string, handler: RpcHandler) => {
          registeredHandler = handler
          return async () => { registeredHandler = undefined }
        },
      },
    })
    ctx.provide('webServer')
    ctx.set('webServer', {
      registerUpgrade: () => () => {},
    })

    const posted: string[] = []
    const resolvedPerms: string[] = []
    const compat = probeHostCompat(ctx)
    const noop = async () => { throw new Error('unused') }
    const handlers: SwarmRpcHandlers = {
      'harnesses.list': async () => ({ harnesses: [] }),
      'harnesses.scan': noop,
      'harnesses.upsert': noop,
      'harnesses.delete': noop,
      'harnesses.probe': noop,
      'harnesses.registry.fetch': noop,
      'harnesses.registry.import': noop,
      'presets.list': noop,
      'presets.upsert': noop,
      'presets.delete': noop,
      'compat.status': async () => ({ compat }),
      'credentials.describe': noop,
      'credentials.set': noop,
      'credentials.unset': noop,
      'session.config.get': async () => ({ config: null }),
      'session.config.set': async ({ config }) => ({ config }),
      'session.models.list': async () => ({ configOptions: [] }),
      'swarm.list': async () => ({ swarms: [] }),
      'swarm.get': async () => ({ swarm: null, messages: [], traces: {} }),
      'swarm.start': noop,
      'swarm.stop': noop,
      'swarm.worker.spawn': noop,
      'swarm.worker.steer': async () => ({ ok: true }),
      'swarm.worker.stop': async () => ({ ok: true }),
      'swarm.worker.kill': async () => ({ ok: true }),
      'swarm.worker.diff': async () => ({ diff: '', stat: '', worktreePath: '/tmp' }),
      'swarm.board.post': async ({ swarmId, text, sender }) => {
        posted.push(`${swarmId}:${sender ?? 'human'}:${text}`)
        return {
          message: {
            seq: 1,
            swarmId,
            sender: sender ?? 'human',
            mentions: ['worker-1'],
            text,
            artifacts: [],
            isDone: false,
            createdAt: Date.now(),
          },
        }
      },
      'swarm.permission.resolve': async ({ requestId }) => {
        resolvedPerms.push(requestId)
        return { ok: true }
      },
      'swarm.overview': async () => ({
        totals: {
          totalSwarms: 1,
          activeSwarms: 1,
          completedSwarms: 0,
          totalWorkers: 2,
          workingWorkers: 1,
          waitingWorkers: 1,
          pendingPermissions: 0,
          totalMessages: 3,
          totalDone: 1,
          totalTokens: 12400,
          workersByHarness: { opencode: 1, pi: 1 },
          tokensByHarness: { opencode: 8400, pi: 4000 },
        },
        entries: [],
      }),
    }

    const transport = new SwarmTransport({ ctx, handlers, getCompat: () => compat })
    transport.install()
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(registeredHandler).toBeDefined()

    const { peer: guest } = fakePeer('guest')
    const { peer: owner } = fakePeer('owner')

    // Guest blocked on M3 Swarm mutations
    const guestPost = await registeredHandler!(
      'swarm.board.post',
      { swarmId: 'sw-1', text: '@worker-1 hi' },
      new AbortController().signal,
      guest,
    )
    expect(guestPost).toMatchObject({ ok: false, error: { code: 'swarm/forbidden' } })
    expect(posted).toEqual([])

    const guestPerm = await registeredHandler!(
      'swarm.permission.resolve',
      { requestId: 'perm-1', decision: { outcome: 'cancelled' } },
      new AbortController().signal,
      guest,
    )
    expect(guestPerm).toMatchObject({ ok: false, error: { code: 'swarm/forbidden' } })
    expect(resolvedPerms).toEqual([])

    // Owner succeeds on M3 Swarm RPCs
    const ownerPost = await registeredHandler!(
      'swarm.board.post',
      { swarmId: 'sw-1', text: '@worker-1 hi', sender: 'human' },
      new AbortController().signal,
      owner,
    )
    expect(ownerPost).toMatchObject({ ok: true, value: { message: { seq: 1, sender: 'human' } } })
    expect(posted).toEqual(['sw-1:human:@worker-1 hi'])

    const ownerPerm = await registeredHandler!(
      'swarm.permission.resolve',
      { requestId: 'perm-1', decision: { outcome: 'selected', optionId: 'allow_once' } },
      new AbortController().signal,
      owner,
    )
    expect(ownerPerm).toEqual({ ok: true, value: { ok: true } })
    expect(resolvedPerms).toEqual(['perm-1'])

    // Guest blocked and owner allowed on `swarm.overview`
    const guestOverview = await registeredHandler!(
      'swarm.overview',
      {},
      new AbortController().signal,
      guest,
    )
    expect(guestOverview).toMatchObject({ ok: false, error: { code: 'swarm/forbidden' } })

    const ownerOverview = await registeredHandler!(
      'swarm.overview',
      {},
      new AbortController().signal,
      owner,
    )
    expect(ownerOverview).toMatchObject({
      ok: true,
      value: {
        totals: {
          totalSwarms: 1,
          activeSwarms: 1,
          totalWorkers: 2,
          workersByHarness: { opencode: 1, pi: 1 },
        },
        entries: [],
      },
    })

    // Verify WS maxPayload cap (64 KiB) and forced terminate on half-open sockets during dispose()
    const wssOptions = (transport as unknown as { wss: { options: { maxPayload?: number } } }).wss.options
    expect(wssOptions.maxPayload).toBe(64 * 1024)

    const sent: string[] = []
    let closeCalls = 0
    let terminateCalls = 0
    ;(transport as unknown as {
      sockets: Set<{ readyState: number; send(data: string): void; close(): void; terminate(): void }>
    }).sockets.add({
      readyState: 1,
      send(data: string) { sent.push(data) },
      close() { closeCalls += 1 },
      terminate() { terminateCalls += 1 },
    })

    transport.broadcast({
      type: 'swarm.board.message',
      swarmId: 'sw-1',
      message: {
        seq: 1,
        swarmId: 'sw-1',
        sender: 'human',
        mentions: ['worker-1'],
        text: '@worker-1 hi',
        artifacts: [],
        isDone: false,
        createdAt: 1,
      },
    })
    transport.broadcast({
      type: 'swarm.worker.trace',
      swarmId: 'sw-1',
      workerId: 'w-1',
      item: { id: 't-1', workerId: 'w-1', kind: 'message', text: 'Working...', timestamp: 2 },
    })
    transport.broadcast({
      type: 'swarm.permission.resolved',
      swarmId: 'sw-1',
      requestId: 'perm-1',
    })

    expect(sent.map(s => (JSON.parse(s) as { type: string }).type)).toEqual([
      'swarm.board.message',
      'swarm.worker.trace',
      'swarm.permission.resolved',
    ])

    await transport.dispose()
    expect(closeCalls).toBe(1)
    expect(terminateCalls).toBe(1)
  })
})
