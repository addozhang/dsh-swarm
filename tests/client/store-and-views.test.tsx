// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  CompatReport,
  ConfigOption,
  HarnessProbeResult,
  HarnessSummary,
  SessionEngineConfig,
  SwarmRpcMethod,
  SwarmRpcRequestMap,
  SwarmRpcResponseMap,
  SwarmWsEvent,
  TeamPreset,
} from '../../src/core/harness/types.ts'
import type { SwarmClientRpc, SwarmWsConnectionState } from '../../src/client/dsh-bridge/rpc.ts'
import { ClientSlotHealthTracker, safeRegisterSlot } from '../../src/client/dsh-bridge/slots.ts'
import { SwarmClientStore } from '../../src/client/store.ts'
import { I18nProvider, type LocaleSource } from '../../src/client/i18n/context.tsx'
import type { SupportedLocale } from '../../src/client/i18n/messages.ts'
import { HarnessComposerSeat, shortHarnessLabel } from '../../src/client/views/HarnessComposerSeat.tsx'
import { HarnessesSettingsView } from '../../src/client/views/HarnessesSettingsView.tsx'
import { SwarmComposerDock } from '../../src/client/views/SwarmComposerDock.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeProbe(harnessId: string): HarnessProbeResult {
  return {
    harnessId,
    status: 'ready',
    probedAt: '2026-12-19T12:00:00.000Z',
    binaryPath: `/usr/local/bin/${harnessId}`,
    version: '2.0.0',
    agentName: 'Antigravity',
    agentVersion: '1.5.25',
    protocolVersion: 1,
    latencyMs: 42,
    capabilities: {
      multiTurn: true,
      loadSession: true,
      resumeSession: true,
      listSessions: true,
      forkSession: true,
      closeSession: true,
      nativeSteer: false,
      mcpStdio: true,
      mcpHttp: true,
      mcpSse: false,
      images: true,
      embeddedContext: true,
      additionalDirectories: true,
    },
    authMethods: [],
    configOptions: [
      {
        id: 'model_id',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-3-pro',
        options: [
          { value: 'gemini-3-pro', name: 'Gemini 3 Pro' },
          { value: 'claude-sonnet', name: 'Claude Sonnet' },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
  }
}

function makeSummary(id: string, name: string, withProbe = true): HarnessSummary {
  return {
    config: {
      id,
      name,
      description: `${name} coding harness`,
      builtIn: id === 'agy',
      enabled: true,
      transport: 'acp-stdio',
      command: id,
      args: ['acp'],
      env: [{ key: 'API_TOKEN', credentialRef: 'SWARM_AGY_TOKEN' }],
      defaultPermissionPolicy: 'auto-safe',
      defaultWorktreePolicy: 'share',
      injectBoardMcp: true,
      maxConcurrency: 4,
      idleTtlMs: 600_000,
      updatedAt: '2026-12-19T12:00:00.000Z',
    },
    ...(withProbe ? { probe: makeProbe(id) } : {}),
    detectedBinaryPath: `/usr/local/bin/${id}`,
    detectedVersion: '1.5.25',
    status: withProbe ? 'ready' : 'unknown',
  }
}

function createFakeRpc(overrides?: {
  harnesses?: HarnessSummary[]
  presets?: TeamPreset[]
  compat?: CompatReport
  sessionConfigs?: Record<string, SessionEngineConfig>
  modelsByHarness?: Record<string, readonly ConfigOption[]>
}): {
  rpc: SwarmClientRpc
  emitEvent: (event: SwarmWsEvent) => void
  calls: Array<{ method: SwarmRpcMethod; payload: unknown }>
} {
  let harnesses = overrides?.harnesses ?? [makeSummary('agy', 'Antigravity', true)]
  let presets = overrides?.presets ?? []
  const sessionConfigs: Record<string, SessionEngineConfig> = {
    ...(overrides?.sessionConfigs ?? {}),
  }
  const compat: CompatReport = overrides?.compat ?? {
    pluginVersion: '0.1.0',
    dshVersion: '0.3.0-rc.4',
    supportedRange: '>=0.2.1 <1.0.0',
    bridges: [{ name: 'connection.rpc', side: 'host', status: 'active' }],
  }
  const eventListeners = new Set<(event: SwarmWsEvent) => void>()
  const stateListeners = new Set<(state: SwarmWsConnectionState) => void>()
  const calls: Array<{ method: SwarmRpcMethod; payload: unknown }> = []

  const dispatch = async (method: SwarmRpcMethod, payload: unknown): Promise<unknown> => {
    calls.push({ method, payload })
    switch (method) {
      case 'harnesses.list':
        return { harnesses }
      case 'harnesses.scan':
        return {
          scanned: [{ presetId: 'agy', binaryName: 'agy', binaryPath: '/usr/local/bin/agy', version: '1.5.25', found: true }],
          harnesses,
        }
      case 'harnesses.upsert': {
        const input = (payload as SwarmRpcRequestMap['harnesses.upsert']).config
        const summary: HarnessSummary = {
          config: { ...input, updatedAt: '2026-12-19T12:01:00.000Z' },
          status: 'unknown',
        }
        const exists = harnesses.some((h) => h.config.id === input.id)
        harnesses = exists
          ? harnesses.map((h) => (h.config.id === input.id ? summary : h))
          : [...harnesses, summary]
        return { harness: summary }
      }
      case 'harnesses.delete': {
        const { id } = payload as SwarmRpcRequestMap['harnesses.delete']
        harnesses = harnesses.filter((h) => h.config.id !== id)
        return { deleted: true }
      }
      case 'harnesses.probe': {
        const { id } = payload as SwarmRpcRequestMap['harnesses.probe']
        const probe = makeProbe(id)
        const target = harnesses.find((h) => h.config.id === id) ?? makeSummary(id, id, false)
        const updated: HarnessSummary = { ...target, probe, status: 'ready' }
        harnesses = harnesses.map((h) => (h.config.id === id ? updated : h))
        return { probe, harness: updated }
      }
      case 'harnesses.registry.fetch':
        return {
          agents: [
            {
              id: 'gemini-cli',
              name: 'Gemini CLI',
              version: '1.0.0',
              description: 'Official Gemini ACP agent',
              command: 'gemini',
              args: ['--acp'],
              transport: 'acp-stdio',
            },
          ],
          fetchedAt: '2026-12-19T12:00:00.000Z',
        }
      case 'harnesses.registry.import': {
        const { agentId } = payload as SwarmRpcRequestMap['harnesses.registry.import']
        const imported = makeSummary(agentId, 'Gemini CLI', true)
        harnesses = [...harnesses, imported]
        return { harness: imported, probe: imported.probe }
      }
      case 'presets.list':
        return { presets }
      case 'presets.upsert': {
        const input = (payload as SwarmRpcRequestMap['presets.upsert']).preset
        const saved: TeamPreset = { ...input, updatedAt: '2026-12-19T12:01:00.000Z' }
        presets = [...presets.filter((p) => p.id !== saved.id), saved]
        return { preset: saved }
      }
      case 'presets.delete': {
        const { id } = payload as SwarmRpcRequestMap['presets.delete']
        presets = presets.filter((p) => p.id !== id)
        return { deleted: true }
      }
      case 'compat.status':
        return { compat }
      case 'credentials.describe': {
        const { refs } = payload as SwarmRpcRequestMap['credentials.describe']
        const statuses: Record<string, { ref: string; configured: boolean; writable: boolean }> = {}
        for (const ref of refs) {
          statuses[ref] = { ref, configured: true, writable: true }
        }
        return { statuses }
      }
      case 'credentials.set': {
        const { ref } = payload as SwarmRpcRequestMap['credentials.set']
        return { status: { ref, configured: true, writable: true } }
      }
      case 'credentials.unset': {
        const { ref } = payload as SwarmRpcRequestMap['credentials.unset']
        return { status: { ref, configured: false, writable: true } }
      }
      case 'session.config.get': {
        const { sessionId } = payload as SwarmRpcRequestMap['session.config.get']
        return { config: sessionConfigs[sessionId] ?? null }
      }
      case 'session.config.set': {
        const { sessionId, config } = payload as SwarmRpcRequestMap['session.config.set']
        sessionConfigs[sessionId] = config
        return { config }
      }
      case 'session.models.list': {
        const { harnessId } = payload as SwarmRpcRequestMap['session.models.list']
        const custom = overrides?.modelsByHarness?.[harnessId]
        const target = harnesses.find((h) => h.config.id === harnessId)
        return {
          configOptions: custom ?? target?.probe?.configOptions ?? [],
          probedAt: Date.now(),
        }
      }
      case 'swarm.list':
        return { swarms: [] }
      case 'swarm.overview':
        return {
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
            workersByHarness: {},
          },
          entries: [],
        }
      case 'swarm.get':
        return { swarm: null, messages: [], traces: {} }
      case 'swarm.start':
      case 'swarm.stop':
      case 'swarm.worker.spawn':
      case 'swarm.worker.steer':
      case 'swarm.worker.stop':
      case 'swarm.worker.kill':
      case 'swarm.worker.diff':
      case 'swarm.board.post':
      case 'swarm.permission.resolve':
        return { ok: true }
    }
  }

  const rpc: SwarmClientRpc = {
    async call<K extends SwarmRpcMethod>(
      method: K,
      payload: SwarmRpcRequestMap[K],
    ): Promise<SwarmRpcResponseMap[K]> {
      return (await dispatch(method, payload)) as SwarmRpcResponseMap[K]
    },
    subscribeEvents(listener) {
      eventListeners.add(listener)
      return () => {
        eventListeners.delete(listener)
      }
    },
    subscribeConnection(listener) {
      stateListeners.add(listener)
      return () => {
        stateListeners.delete(listener)
      }
    },
    getConnectionState: () => 'connected',
    dispose: vi.fn(),
  }

  return {
    rpc,
    calls,
    emitEvent(event) {
      for (const listener of eventListeners) listener(event)
    },
  }
}

let activeRoot: Root | null = null
let activeContainer: HTMLDivElement | null = null

afterEach(async () => {
  if (activeRoot !== null) {
    await act(async () => {
      activeRoot?.unmount()
    })
    activeRoot = null
  }
  activeContainer?.remove()
  activeContainer = null
})

describe('SwarmClientStore', () => {
  it('loads harnesses, merges client slot health, probes, and handles WS push events', async () => {
    const { rpc, emitEvent } = createFakeRpc()
    const slotHealth = new ClientSlotHealthTracker()
    slotHealth.record('slot:settings.section', 'active')
    const store = new SwarmClientStore(rpc, slotHealth)

    await store.loadInitial()
    expect(store.getSnapshot().harnesses).toHaveLength(1)
    expect(store.getSnapshot().selectedHarnessId).toBe('agy')
    expect(store.getSnapshot().credentials['SWARM_AGY_TOKEN']?.configured).toBe(true)
    expect(store.getSnapshot().compat?.bridges).toHaveLength(2)

    await store.probeHarness('agy', true)
    expect(store.getSnapshot().probingIds.size).toBe(0)
    expect(store.getSnapshot().harnesses[0]?.status).toBe('ready')

    emitEvent({
      type: 'harnesses.changed',
      harnesses: [makeSummary('agy', 'Antigravity', true), makeSummary('opencode', 'OpenCode', false)],
    })
    expect(store.getSnapshot().harnesses).toHaveLength(2)

    await store.fetchAcpRegistry(false)
    expect(store.getSnapshot().acpRegistry.agents).toHaveLength(1)
    await store.importRegistryAgent('gemini-cli', true)
    expect(store.getSnapshot().selectedHarnessId).toBe('gemini-cli')

    store.dispose()
  })
})

describe('safeRegisterSlot', () => {
  it('degrades cleanly without throwing when ctx.slots is absent', () => {
    const tracker = new ClientSlotHealthTracker()
    const fakeCtx = { get: () => undefined } as unknown as Parameters<typeof safeRegisterSlot>[0]
    const dispose = safeRegisterSlot(fakeCtx, 'settings.section', { id: 'harnesses' }, () => null, tracker)
    expect(tracker.getBridges()).toEqual([
      {
        name: 'slot:settings.section',
        side: 'client',
        status: 'unavailable',
        detail: 'ctx.slots service is not present',
      },
    ])
    dispose()
  })
})

describe('HarnessesSettingsView', () => {
  it('renders compat bar, probed model/effort dropdowns, capability badges, and secret refs', async () => {
    const { rpc } = createFakeRpc()
    const slotHealth = new ClientSlotHealthTracker()
    slotHealth.record('slot:settings.section', 'active')
    const store = new SwarmClientStore(rpc, slotHealth)

    activeContainer = document.createElement('div')
    document.body.appendChild(activeContainer)
    activeRoot = createRoot(activeContainer)

    await act(async () => {
      activeRoot?.render(<HarnessesSettingsView store={store} />)
    })

    // Flush loadInitial promises
    await act(async () => {
      await Promise.resolve()
    })

    const text = activeContainer.textContent ?? ''
    expect(text).toContain('Harnesses & Swarm Orchestration')
    expect(text).toContain('DSH 0.3.0-rc.4')
    expect(text).toContain('All bridges active')
    expect(text).toContain('Antigravity')
    expect(text).toContain('Multi-turn')
    expect(text).toContain('Gemini 3 Pro')
    expect(text).toContain('SWARM_AGY_TOKEN')
    expect(text).toContain('Configured')

    store.dispose()
  })

  it('shows inline error + Retry button on load failure without infinite retry loop', async () => {
    let listCalls = 0
    const failingRpc: SwarmClientRpc = {
      async call(method) {
        if (method === 'harnesses.list') listCalls += 1
        throw new Error('HTTP 405 Method Not Allowed')
      },
      subscribeEvents: () => () => {},
      subscribeConnection: () => () => {},
      getConnectionState: () => 'connected',
      dispose: vi.fn(),
    }
    const store = new SwarmClientStore(failingRpc)

    activeContainer = document.createElement('div')
    document.body.appendChild(activeContainer)
    activeRoot = createRoot(activeContainer)

    await act(async () => {
      activeRoot?.render(<HarnessesSettingsView store={store} />)
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(listCalls).toBe(1)
    expect(store.getSnapshot().loading).toBe(false)
    expect(store.getSnapshot().initialAttempted).toBe(true)
    expect(activeContainer.textContent).toContain('HTTP 405 Method Not Allowed')
    expect(activeContainer.textContent).toContain('Retry')
    expect(activeContainer.textContent).not.toContain('Loading harnesses')

    store.dispose()
  })

  it('disables Team Presets creation cleanly when no harnesses are loaded', async () => {
    const { rpc } = createFakeRpc({ harnesses: [], presets: [] })
    const store = new SwarmClientStore(rpc)

    activeContainer = document.createElement('div')
    document.body.appendChild(activeContainer)
    activeRoot = createRoot(activeContainer)

    await act(async () => {
      activeRoot?.render(<HarnessesSettingsView store={store} />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    const presetsButton = Array.from(activeContainer.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Team Presets'),
    )
    expect(presetsButton).toBeDefined()
    await act(async () => {
      presetsButton?.click()
    })

    expect(activeContainer.textContent).toContain('No harnesses are loaded yet')
    const newPresetBtn = Array.from(activeContainer.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('New Team Preset'),
    )
    expect(newPresetBtn?.disabled).toBe(true)

    store.dispose()
  })
})

describe('M2 Session Config Store, HarnessComposerSeat & SwarmComposerDock', () => {
  it('loads/sets session configs, fetches harness models, and applies WS session-config.updated', async () => {
    const { rpc, emitEvent } = createFakeRpc({
      sessionConfigs: {
        'sess-1': { mode: 'single', harnessId: 'agy', modelId: 'gemini-3-pro' },
      },
    })
    const store = new SwarmClientStore(rpc)

    const loaded = await store.loadSessionConfig('sess-1')
    expect(loaded?.harnessId).toBe('agy')
    expect(store.getSnapshot().sessionConfigs['sess-1']?.modelId).toBe('gemini-3-pro')

    const opts = await store.loadHarnessModels('agy', true)
    expect(opts.some((o) => o.category === 'model')).toBe(true)
    expect(store.getSnapshot().harnessModels['agy']?.length).toBe(2)

    await store.setSessionConfig('sess-1', {
      mode: 'super-agent',
      coordinatorHarnessId: 'dsh-native',
      participants: [{ id: 'p-agy', harnessId: 'agy', roleName: 'coder', count: 2 }],
    })
    expect(store.getSnapshot().sessionConfigs['sess-1']?.mode).toBe('super-agent')

    emitEvent({
      type: 'session-config.updated',
      sessionId: 'sess-2',
      config: { mode: 'single', harnessId: 'agy', permissionPolicy: 'yolo' },
    })
    expect(store.getSnapshot().sessionConfigs['sess-2']?.permissionPolicy).toBe('yolo')

    store.dispose()
  })

  it('switches single harness, overrides model/permission, applies Team Preset, and toggles participants in HarnessComposerSeat', async () => {
    const teamPreset: TeamPreset = {
      id: 'fullstack',
      name: 'Fullstack Team',
      coordinatorHarnessId: 'dsh-native',
      participants: [
        { id: 'p-agy', harnessId: 'agy', roleName: 'frontend', count: 2, permissionPolicy: 'auto-edit', worktreePolicy: 'share' },
      ],
      updatedAt: '2026-12-19T12:00:00.000Z',
    }
    const { rpc, calls } = createFakeRpc({
      harnesses: [makeSummary('agy', 'Antigravity', true), makeSummary('opencode', 'OpenCode', true)],
      presets: [teamPreset],
    })
    const store = new SwarmClientStore(rpc)
    const onOpenSettings = vi.fn()

    activeContainer = document.createElement('div')
    document.body.appendChild(activeContainer)
    activeRoot = createRoot(activeContainer)

    await act(async () => {
      activeRoot?.render(
        <HarnessComposerSeat
          store={store}
          sessionId="sess-seat"
          placement="composer"
          onOpenSettings={onOpenSettings}
        />,
      )
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const trigger = activeContainer.querySelector<HTMLButtonElement>('[data-swarm-seat-trigger="composer"]')
    expect(trigger).not.toBeNull()
    expect(trigger?.textContent).toContain('DSH')

    // Verify shortHarnessLabel helper strips noisy suffixes cleanly
    expect(shortHarnessLabel(makeSummary('pi', 'Pi Coding Agent', true))).toBe('Pi')
    expect(shortHarnessLabel(makeSummary('omp', 'Oh-My-Pi (OMP)', true))).toBe('Oh-My-Pi')
    expect(shortHarnessLabel(makeSummary('dsh-native', 'DeepSeek Harness (Native)', true))).toBe('DSH')
    expect(shortHarnessLabel(makeSummary('custom-foo', 'Acme Coding Agent', true))).toBe('Acme')

    // Open popover (portaled to document.body)
    await act(async () => {
      trigger?.click()
    })
    const popover = document.body.querySelector('[data-swarm-harness-popover="composer"]')
    expect(popover).not.toBeNull()

    // Select external harness Antigravity
    const agyOption = popover?.querySelector<HTMLButtonElement>('[data-swarm-harness-option="agy"]')
    expect(agyOption).not.toBeNull()
    await act(async () => {
      agyOption?.click()
      await Promise.resolve()
    })
    expect(trigger?.textContent).toContain('Antigravity')
    expect(calls.some((c) => c.method === 'session.config.set')).toBe(true)
    expect(calls.some((c) => c.method === 'session.models.list')).toBe(true)

    // Override model to claude-sonnet
    const modelSelect = popover?.querySelector<HTMLSelectElement>('select[aria-label="Session model override"]')
    expect(modelSelect).not.toBeNull()
    await act(async () => {
      if (modelSelect) {
        modelSelect.value = 'claude-sonnet'
        modelSelect.dispatchEvent(new Event('change', { bubbles: true }))
      }
      await Promise.resolve()
    })
    expect(store.getSnapshot().sessionConfigs['sess-seat']?.modelId).toBe('claude-sonnet')
    expect(popover?.textContent).toContain('ACP approval callback')

    // Click Manage Harnesses…
    const manageHarnessesBtn = Array.from(popover?.querySelectorAll('button') ?? []).find((b) =>
      b.textContent?.includes('Manage Harnesses'),
    )
    await act(async () => {
      manageHarnessesBtn?.click()
    })
    expect(onOpenSettings).toHaveBeenCalledWith('harnesses')

    // Re-open popover and switch to Super-Agent (Swarm) tab
    await act(async () => {
      trigger?.click()
    })
    const popover2 = document.body.querySelector('[data-swarm-harness-popover="composer"]')
    const superTab = Array.from(popover2?.querySelectorAll('button[role="tab"]') ?? []).find((b) =>
      b.textContent?.includes('Super-Agent'),
    ) as HTMLButtonElement | undefined
    await act(async () => {
      superTab?.click()
      await Promise.resolve()
    })
    expect(store.getSnapshot().sessionConfigs['sess-seat']?.mode).toBe('super-agent')

    // Apply Team Preset
    const presetSelect = popover2?.querySelector<HTMLSelectElement>('select[aria-label="Apply team preset"]')
    expect(presetSelect).not.toBeNull()
    await act(async () => {
      if (presetSelect) {
        presetSelect.value = 'fullstack'
        presetSelect.dispatchEvent(new Event('change', { bubbles: true }))
      }
      await Promise.resolve()
    })
    const savedSwarm = store.getSnapshot().sessionConfigs['sess-seat']
    expect(savedSwarm?.teamPresetId).toBe('fullstack')
    expect(savedSwarm?.participants?.[0]?.count).toBe(2)
    expect(trigger?.textContent).toContain('Super-Agent · 2')

    // Toggle OpenCode participant checkbox ON
    const openCodeLabel = Array.from(popover2?.querySelectorAll('label') ?? []).find(
      (l) => l.querySelector('input[type="checkbox"]') !== null && l.textContent?.includes('OpenCode'),
    )
    const openCodeCheckbox = openCodeLabel?.querySelector<HTMLInputElement>('input[type="checkbox"]')
    expect(openCodeCheckbox).not.toBeNull()
    await act(async () => {
      openCodeCheckbox?.click()
      await Promise.resolve()
    })
    expect(store.getSnapshot().sessionConfigs['sess-seat']?.participants).toHaveLength(2)
    expect(trigger?.textContent).toContain('Super-Agent · 3')

    // Click Manage Team Presets…
    const managePresetsBtn = Array.from(popover2?.querySelectorAll('button') ?? []).find((b) =>
      b.textContent?.includes('Manage Team Presets'),
    )
    await act(async () => {
      managePresetsBtn?.click()
    })
    expect(onOpenSettings).toHaveBeenCalledWith('presets')

    store.dispose()
  })

  it('hides SwarmComposerDock on ALL single-harness sessions and shows centered bar only for super-agent mode', async () => {
    const { rpc } = createFakeRpc({
      harnesses: [
        makeSummary('agy', 'Antigravity', true),
        makeSummary('opencode', 'OpenCode', true),
        makeSummary('pi', 'Pi Coding Agent', true),
        makeSummary('omp', 'Oh-My-Pi (OMP)', true),
      ],
    })
    const store = new SwarmClientStore(rpc)
    const onOpenSettings = vi.fn()
    const onOpenSwarmPanel = vi.fn()

    activeContainer = document.createElement('div')
    document.body.appendChild(activeContainer)
    activeRoot = createRoot(activeContainer)

    await act(async () => {
      activeRoot?.render(
        <SwarmComposerDock
          store={store}
          sessionId="sess-dock"
          onOpenSettings={onOpenSettings}
          onOpenSwarmPanel={onOpenSwarmPanel}
        />,
      )
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // Hidden on default dsh-native
    expect(activeContainer.querySelector('[data-swarm-composer-dock]')).toBeNull()

    // Still hidden on external single harness (composer trigger + native ModelSelect suffice)
    await act(async () => {
      await store.setSessionConfig('sess-dock', {
        mode: 'single',
        harnessId: 'pi',
        modelId: 'gemini-3-pro',
        permissionPolicy: 'auto-edit',
      })
    })
    expect(activeContainer.querySelector('[data-swarm-composer-dock]')).toBeNull()

    // Visible ONLY in Super-Agent mode, with +N overflow when >3 participants
    await act(async () => {
      await store.setSessionConfig('sess-dock', {
        mode: 'super-agent',
        coordinatorHarnessId: 'dsh-native',
        participants: [
          { id: 'p-agy', harnessId: 'agy', roleName: 'coder', count: 2 },
          { id: 'p-opencode', harnessId: 'opencode', roleName: 'reviewer', count: 1 },
          { id: 'p-pi', harnessId: 'pi', roleName: 'tester', count: 1 },
          { id: 'p-omp', harnessId: 'omp', roleName: 'docs', count: 1 },
        ],
      })
    })
    const swarmDock = activeContainer.querySelector('[data-swarm-composer-dock="super-agent"]')
    expect(swarmDock).not.toBeNull()
    expect(swarmDock?.textContent).toContain('Super-Agent')
    expect(swarmDock?.textContent).toContain('Lead: DSH')
    expect(swarmDock?.textContent).toContain('Antigravity ×2')
    expect(swarmDock?.textContent).toContain('Pi')
    expect(swarmDock?.textContent).toContain('+1')

    const openPanelBtn = Array.from(swarmDock?.querySelectorAll('button') ?? []).find((b) =>
      b.textContent?.includes('Open Swarm Panel'),
    )
    await act(async () => {
      openPanelBtn?.click()
    })
    expect(onOpenSwarmPanel).toHaveBeenCalledTimes(1)

    store.dispose()
  })

  it('enforces capability-driven Form Honesty across dsh-native, pi (pi-rpc), and agy (acp-stdio) with zero dead M2 fields', async () => {
    const nativeSummary: HarnessSummary = {
      config: {
        id: 'dsh-native',
        name: 'DeepSeek Harness (Native)',
        builtIn: true,
        enabled: true,
        transport: 'dsh-native',
        args: [],
        env: [],
        defaultPermissionPolicy: 'auto-safe',
        defaultWorktreePolicy: 'inherit',
        injectBoardMcp: true,
        maxConcurrency: 4,
        idleTtlMs: 600_000,
        updatedAt: '2026-12-19T12:00:00.000Z',
      },
      probe: {
        ...makeProbe('dsh-native'),
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'deepseek/DeepSeek V4 Pro',
            options: [{ value: 'deepseek/DeepSeek V4 Pro', name: 'deepseek/DeepSeek V4 Pro' }],
          },
        ],
      },
      status: 'ready',
      supportedTransports: ['dsh-native'],
      safetyNote: 'Models and tool permissions are managed natively by DSH (Settings > Models and the composer permission preset).',
    }

    const piSummary: HarnessSummary = {
      config: {
        id: 'pi',
        name: 'Pi Coding Agent',
        builtIn: true,
        enabled: true,
        transport: 'pi-rpc',
        command: 'pi',
        args: ['--mode', 'rpc'],
        env: [],
        defaultPermissionPolicy: 'auto-safe',
        defaultWorktreePolicy: 'branch',
        injectBoardMcp: true,
        maxConcurrency: 4,
        idleTtlMs: 600_000,
        updatedAt: '2026-12-19T12:00:00.000Z',
      },
      probe: makeProbe('pi'),
      status: 'ready',
      supportedTransports: ['pi-rpc'],
      cliHints: ['--tools <allowlist>', '--exclude-tools <denylist>'],
      safetyNote: 'Pi executes enabled tools without per-call approval prompts. Restrict tools with --tools / --exclude-tools CLI args or run inside an isolated workspace.',
    }

    const agyProbe = makeProbe('agy')
    const agySummary: HarnessSummary = {
      ...makeSummary('agy', 'Antigravity CLI (agy)', true),
      probe: {
        ...agyProbe,
        configOptions: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'default',
            options: [
              { value: 'default', name: 'Default' },
              { value: 'accept-edits', name: 'Accept edits' },
              { value: 'auto', name: 'Auto' },
              { value: 'plan', name: 'Plan' },
            ],
          },
          {
            id: 'model_id',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'github-copilot/gemini-4-neon',
            options: [
              { value: 'github-copilot/gemini-4-neon', name: 'github-copilot/Gemini 4 Neon' },
            ],
          },
          {
            id: 'reasoning_effort',
            name: 'Thinking',
            category: 'thought_level',
            type: 'select',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
      supportedTransports: ['acp-stdio'],
      cliHints: ['--sandbox', '--process-per-session'],
    }

    const { rpc } = createFakeRpc({ harnesses: [nativeSummary, piSummary, agySummary] })
    const store = new SwarmClientStore(rpc)

    activeContainer = document.createElement('div')
    document.body.appendChild(activeContainer)
    activeRoot = createRoot(activeContainer)

    await act(async () => {
      activeRoot?.render(<HarnessesSettingsView store={store} />)
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // 1. dsh-native (selected first): hides Command/Args/Env/Permission/TTL/Model inputs + dead M2 fields
    const nativeText = activeContainer.textContent ?? ''
    expect(nativeText).toContain('Managed natively by DeepSeek Harness')
    expect(nativeText).toContain('Detected DSH Models (1)')
    expect(nativeText).toContain('DeepSeek V4 Pro')
    expect(nativeText).not.toContain('Connection & Transport')
    expect(nativeText).not.toContain('Environment & Secrets')
    expect(nativeText).not.toContain('Warm pool idle TTL')
    expect(nativeText).not.toContain('ACP Approval Callback Policy')
    expect(nativeText).not.toContain('Max concurrent sessions')
    expect(nativeText).not.toContain('Inject shared Swarm Board MCP server')
    expect(nativeText).not.toContain('Default workspace isolation')

    // 2. Switch to pi (pi-rpc): hides defaultPermissionPolicy & Harness Mode, shows safetyNote + cliHints
    const piItem = Array.from(activeContainer.querySelectorAll<HTMLElement>('[role="option"]')).find((el) =>
      el.textContent?.includes('Pi Coding Agent'),
    )
    expect(piItem).toBeDefined()
    await act(async () => {
      piItem?.click()
    })
    const piText = activeContainer.textContent ?? ''
    expect(piText).toContain('Pi executes enabled tools without per-call approval prompts')
    expect(piText).toContain('--tools <allowlist>')
    expect(piText).not.toContain('ACP Approval Callback Policy')
    expect(piText).not.toContain('Harness Mode')
    expect(piText).not.toContain('Max concurrent sessions')
    expect(piText).not.toContain('Inject shared Swarm Board MCP server')
    expect(piText).not.toContain('Default workspace isolation')
    const piTransport = activeContainer.querySelector<HTMLSelectElement>('select[aria-label="Transport"]')
    expect(piTransport?.disabled).toBe(true)

    // 3. Switch to agy (acp-stdio): separates Harness Mode from DSH Hub ACP Approval Callback Policy + strips model prefix
    const agyItem = Array.from(activeContainer.querySelectorAll<HTMLElement>('[role="option"]')).find((el) =>
      el.textContent?.includes('Antigravity'),
    )
    expect(agyItem).toBeDefined()
    await act(async () => {
      agyItem?.click()
    })
    const agyText = activeContainer.textContent ?? ''
    expect(agyText).toContain('Harness Mode (Mode)')
    expect(agyText).toContain('Accept edits')
    expect(agyText).toContain('DSH Hub — ACP Approval Callback Policy')
    expect(agyText).toContain('session/request_permission')
    expect(agyText).toContain('--sandbox')
    expect(agyText).not.toContain('Max concurrent sessions')
    expect(agyText).not.toContain('Inject shared Swarm Board MCP server')
    expect(agyText).not.toContain('Default workspace isolation')

    // Stripped provider prefix visually while preserving raw option value
    const modelSelect = activeContainer.querySelector<HTMLSelectElement>('select[aria-label="Default model"]')
    const agyModelOpt = Array.from(modelSelect?.options ?? []).find(
      (opt) => opt.value === 'github-copilot/gemini-4-neon',
    )
    expect(agyModelOpt?.textContent).toBe('Gemini 4 Neon')

    store.dispose()
  })

  it('switches HarnessesSettingsView live between English (en) and Simplified Chinese (zh)', async () => {
    const { rpc } = createFakeRpc()
    const store = new SwarmClientStore(rpc)
    let currentLocale: SupportedLocale = 'en'
    const listeners = new Set<() => void>()
    const localeSource: LocaleSource = {
      getLocale: () => currentLocale,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }

    activeContainer = document.createElement('div')
    document.body.appendChild(activeContainer)
    activeRoot = createRoot(activeContainer)

    await act(async () => {
      activeRoot?.render(
        <I18nProvider source={localeSource}>
          <HarnessesSettingsView store={store} />
        </I18nProvider>,
      )
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(activeContainer.textContent).toContain('Harnesses & Swarm Orchestration')
    expect(activeContainer.textContent).toContain('Team Presets (0)')

    await act(async () => {
      currentLocale = 'zh'
      for (const l of listeners) l()
    })

    expect(activeContainer.textContent).toContain('执行引擎与集群编排')
    expect(activeContainer.textContent).toContain('团队预设 (0)')
    expect(activeContainer.textContent).toContain('重新扫描本地')

    store.dispose()
  })
})
