// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  BoardMessage,
  HarnessSummary,
  PermissionRequest,
  SwarmRpcMethod,
  SwarmRpcRequestMap,
  SwarmRpcResponseMap,
  SwarmSnapshot,
  SwarmWorkerSnapshot,
  SwarmWorkerTraceItem,
  SwarmWsEvent,
} from '../../src/core/harness/types.ts'
import type { SwarmClientRpc, SwarmWsConnectionState } from '../../src/client/dsh-bridge/rpc.ts'
import { I18nProvider } from '../../src/client/i18n/context.tsx'
import { EN_MESSAGES, ZH_MESSAGES, type MessageKey } from '../../src/client/i18n/messages.ts'
import { SwarmClientStore } from '../../src/client/store.ts'
import { GlobalSwarmsPanel } from '../../src/client/views/GlobalSwarmsPanel.tsx'
import { SwarmComposerDock } from '../../src/client/views/SwarmComposerDock.tsx'
import { SwarmDashboardView } from '../../src/client/views/SwarmDashboardView.tsx'
import { SwarmTopologyGraph } from '../../src/client/views/SwarmTopologyGraph.tsx'
import { WorkerDrilldownTab } from '../../src/client/views/WorkerDrilldownTab.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeHarness(
  id: string,
  name: string,
  transport: HarnessSummary['config']['transport'] = 'acp-stdio',
): HarnessSummary {
  return {
    config: {
      id,
      name,
      builtIn: true,
      enabled: true,
      transport,
      command: transport === 'dsh-native' ? undefined : id,
      args: transport === 'acp-stdio' ? ['acp'] : transport === 'pi-rpc' ? ['--mode', 'rpc'] : [],
      env: [],
      defaultPermissionPolicy: 'auto-safe',
      defaultWorktreePolicy: 'share',
      injectBoardMcp: true,
      maxConcurrency: 4,
      idleTtlMs: 600_000,
      updatedAt: '2026-12-19T12:00:00.000Z',
    },
    status: 'ready',
  }
}

function makeWorker(overrides: Partial<SwarmWorkerSnapshot> & { id: string; name: string }): SwarmWorkerSnapshot {
  return {
    swarmId: 'swarm-1',
    role: 'coder',
    harnessId: 'opencode',
    harnessName: 'OpenCode',
    transport: 'acp-stdio',
    state: 'working',
    model: 'github-copilot/gemini-4-neon',
    worktreePolicy: 'branch',
    cwd: '/tmp/wt-1',
    isWorktree: true,
    worktreeBranch: 'swarm/coder-1',
    lastMessageSeq: 1,
    startedAt: 1700000000000,
    updatedAt: 1700000005000,
    turnCount: 2,
    pendingPermissionCount: 0,
    ...overrides,
  }
}

function makePermission(overrides?: Partial<PermissionRequest>): PermissionRequest {
  return {
    requestId: 'perm-1',
    harnessId: 'opencode',
    sessionId: 'sess-1',
    workerId: 'w-1',
    title: 'Run pnpm test',
    toolKind: 'execute',
    rawInput: { cmd: 'pnpm test' },
    options: [
      { optionId: 'opt-allow-once', name: 'Allow Once', kind: 'allow_once' },
      { optionId: 'opt-allow-always', name: 'Allow Always', kind: 'allow_always' },
      { optionId: 'opt-reject', name: 'Deny', kind: 'reject_once' },
    ],
    createdAt: '2026-12-19T12:00:00.000Z',
    ...overrides,
  }
}

function makeSwarm(overrides?: Partial<SwarmSnapshot>): SwarmSnapshot {
  return {
    id: 'swarm-1',
    sessionId: 'sess-1',
    title: 'Auth Refactor Swarm',
    goal: 'Refactor JWT middleware and verify tests',
    status: 'running',
    coordinatorHarnessId: 'dsh-native',
    sourceCwd: '/repo',
    threads: [
      { id: 't-1', title: 'Middleware', goal: 'Update token checks', workerNames: ['backend'], status: 'in_progress' },
      { id: 't-2', title: 'Tests', goal: 'Add coverage', workerNames: ['qa'], status: 'done' },
    ],
    workers: [
      makeWorker({ id: 'w-1', name: 'backend', role: 'backend', harnessId: 'opencode', harnessName: 'OpenCode', state: 'working', pendingPermissionCount: 1 }),
      makeWorker({ id: 'w-2', name: 'qa', role: 'verifier', harnessId: 'pi', harnessName: 'Pi Coding Agent', transport: 'pi-rpc', state: 'waiting', isWorktree: false, worktreeBranch: undefined }),
    ],
    pendingPermissions: [makePermission()],
    boardHead: 2,
    createdAt: 1700000000000,
    updatedAt: 1700000010000,
    ...overrides,
  }
}

function createFakeSwarmRpc(initial?: {
  swarms?: SwarmSnapshot[]
  messagesBySwarm?: Record<string, BoardMessage[]>
  tracesByWorker?: Record<string, SwarmWorkerTraceItem[]>
  harnesses?: HarnessSummary[]
}) {
  const swarms = new Map<string, SwarmSnapshot>()
  for (const s of initial?.swarms ?? []) swarms.set(s.id, s)
  const messagesBySwarm: Record<string, BoardMessage[]> = { ...(initial?.messagesBySwarm ?? {}) }
  const tracesByWorker: Record<string, SwarmWorkerTraceItem[]> = { ...(initial?.tracesByWorker ?? {}) }
  const harnesses = initial?.harnesses ?? [
    makeHarness('dsh-native', 'DeepSeek Harness (Native)', 'dsh-native'),
    makeHarness('opencode', 'OpenCode', 'acp-stdio'),
    makeHarness('pi', 'Pi Coding Agent', 'pi-rpc'),
  ]

  const eventListeners = new Set<(event: SwarmWsEvent) => void>()
  const stateListeners = new Set<(state: SwarmWsConnectionState) => void>()
  const calls: Array<{ method: SwarmRpcMethod; payload: unknown }> = []

  const dispatch = async (method: SwarmRpcMethod, payload: unknown): Promise<unknown> => {
    calls.push({ method, payload })
    switch (method) {
      case 'harnesses.list':
        return { harnesses }
      case 'presets.list':
        return { presets: [] }
      case 'compat.status':
        return {
          compat: {
            pluginVersion: '0.1.0',
            dshVersion: '0.3.0-rc.4',
            supportedRange: '>=0.2.1 <1.0.0',
            bridges: [],
          },
        }
      case 'session.config.get':
        return { config: null }
      case 'session.config.set':
        return { config: (payload as SwarmRpcRequestMap['session.config.set']).config }
      case 'session.models.list':
        return { configOptions: [] }
      case 'swarm.list':
        return { swarms: [...swarms.values()] }
      case 'swarm.overview': {
        const list = [...swarms.values()]
        const workersByHarness: Record<string, number> = {}
        let activeSwarms = 0
        let completedSwarms = 0
        let totalWorkers = 0
        let workingWorkers = 0
        let waitingWorkers = 0
        let pendingPermissions = 0
        let totalMessages = 0
        let totalDone = 0
        const entries = list.map((s) => {
          if (s.status === 'running') activeSwarms += 1
          if (s.status === 'completed') completedSwarms += 1
          pendingPermissions += s.pendingPermissions.length
          const msgs = messagesBySwarm[s.id] ?? []
          const msgCount = Math.max(s.boardHead, msgs.length)
          const doneCount = msgs.filter((m) => m.isDone).length
          totalMessages += msgCount
          totalDone += doneCount
          for (const w of s.workers) {
            totalWorkers += 1
            if (w.state === 'working' || w.state === 'spawning') workingWorkers += 1
            if (w.state === 'waiting') waitingWorkers += 1
            workersByHarness[w.harnessId] = (workersByHarness[w.harnessId] ?? 0) + 1
          }
          const edges = [
            ...s.workers.map((w) => ({
              id: `coord->${w.name}`,
              from: 'coordinator',
              to: w.name,
              kind: 'coordinator-worker' as const,
              count: Math.max(1, w.turnCount),
              doneCount: 0,
              active: w.state === 'working' || w.state === 'spawning',
            })),
            ...(s.workers.length >= 2
              ? [
                  {
                    id: `${s.workers[0]!.name}->${s.workers[1]!.name}`,
                    from: s.workers[0]!.name,
                    to: s.workers[1]!.name,
                    kind: 'worker-worker' as const,
                    count: 2,
                    doneCount: 1,
                    active: false,
                  },
                ]
              : []),
          ]
          return { swarm: s, messageCount: msgCount, doneCount, edges }
        })
        return {
          totals: {
            totalSwarms: list.length,
            activeSwarms,
            completedSwarms,
            totalWorkers,
            workingWorkers,
            waitingWorkers,
            pendingPermissions,
            totalMessages,
            totalDone,
            workersByHarness,
          },
          entries,
        }
      }
      case 'swarm.get': {
        const q = payload as SwarmRpcRequestMap['swarm.get']
        const found =
          q.swarmId !== undefined
            ? swarms.get(q.swarmId) ?? null
            : [...swarms.values()].find((s) => s.sessionId === q.sessionId) ?? null
        if (found === null) return { swarm: null, messages: [], traces: {} }
        const traces: Record<string, SwarmWorkerTraceItem[]> = {}
        for (const w of found.workers) {
          traces[w.id] = tracesByWorker[w.id] ?? []
        }
        return {
          swarm: found,
          messages: messagesBySwarm[found.id] ?? [],
          traces,
        }
      }
      case 'swarm.start': {
        const req = payload as SwarmRpcRequestMap['swarm.start']
        const created = makeSwarm({
          id: `swarm-${swarms.size + 1}`,
          sessionId: req.sessionId,
          title: req.title ?? 'Launched Swarm',
          goal: req.goal,
          pendingPermissions: [],
        })
        swarms.set(created.id, created)
        return { swarm: created }
      }
      case 'swarm.stop': {
        const { swarmId } = payload as SwarmRpcRequestMap['swarm.stop']
        const existing = swarms.get(swarmId) ?? makeSwarm({ id: swarmId })
        const stopped: SwarmSnapshot = { ...existing, status: 'stopped' }
        swarms.set(swarmId, stopped)
        return { swarm: stopped }
      }
      case 'swarm.worker.spawn': {
        const req = payload as SwarmRpcRequestMap['swarm.worker.spawn']
        const worker = makeWorker({
          id: `w-${req.name}`,
          swarmId: req.swarmId,
          name: req.name,
          role: req.role,
          harnessId: req.harnessId,
          harnessName: req.harnessId,
          state: 'spawning',
        })
        const existing = swarms.get(req.swarmId)
        if (existing !== undefined) {
          swarms.set(req.swarmId, { ...existing, workers: [...existing.workers, worker] })
        }
        return { worker }
      }
      case 'swarm.worker.steer':
      case 'swarm.worker.stop':
      case 'swarm.worker.kill':
      case 'swarm.permission.resolve':
        return { ok: true }
      case 'swarm.worker.diff':
        return {
          diff: '--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,2 +1,2 @@\n-old()\n+new()',
          stat: ' src/auth.ts | 2 +-',
          worktreePath: '/tmp/wt-1',
        }
      case 'swarm.board.post': {
        const req = payload as SwarmRpcRequestMap['swarm.board.post']
        const list = messagesBySwarm[req.swarmId] ?? []
        const msg: BoardMessage = {
          seq: list.length + 1,
          swarmId: req.swarmId,
          sender: req.sender ?? 'human',
          mentions: req.text.includes('@backend') ? ['backend'] : req.text.includes('@all') ? ['all'] : [],
          text: req.text,
          artifacts: req.artifacts ?? [],
          isDone: req.text.includes('[done]'),
          createdAt: Date.now(),
        }
        messagesBySwarm[req.swarmId] = [...list, msg]
        return { message: msg }
      }
      default:
        return {}
    }
  }

  let currentWsState: SwarmWsConnectionState = 'connected'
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
    getConnectionState: () => currentWsState,
    dispose: vi.fn(),
  }

  return {
    rpc,
    calls,
    emitEvent(event: SwarmWsEvent) {
      for (const l of eventListeners) l(event)
    },
    emitConnection(state: SwarmWsConnectionState) {
      currentWsState = state
      for (const l of stateListeners) l(state)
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

describe('M3 SwarmClientStore & Real-Time WS Events', () => {
  it('handles swarm.updated, board messages, traces, and permission requested/resolved events', async () => {
    const swarm = makeSwarm({ pendingPermissions: [] })
    const { rpc, emitEvent } = createFakeSwarmRpc({ swarms: [swarm] })
    const store = new SwarmClientStore(rpc)

    await store.loadSwarms()
    expect(store.getSnapshot().swarms).toHaveLength(1)
    expect(store.getSnapshot().swarmIdBySession['sess-1']).toBe('swarm-1')

    emitEvent({
      type: 'swarm.board.message',
      swarmId: 'swarm-1',
      message: {
        seq: 3,
        swarmId: 'swarm-1',
        sender: 'backend',
        mentions: ['coordinator'],
        text: '@coordinator [done] middleware updated',
        artifacts: [],
        isDone: true,
        createdAt: 1700000020000,
      },
    })
    expect(store.getSnapshot().boardMessages['swarm-1']?.[0]?.seq).toBe(3)
    expect(store.getSnapshot().swarmsById['swarm-1']?.boardHead).toBe(3)

    emitEvent({
      type: 'swarm.worker.trace',
      swarmId: 'swarm-1',
      workerId: 'w-1',
      item: {
        id: 'tr-1',
        workerId: 'w-1',
        kind: 'tool_call',
        toolCallId: 'tc-1',
        toolKind: 'edit',
        title: 'Edit auth.ts',
        status: 'in_progress',
        timestamp: 1700000021000,
      },
    })
    emitEvent({
      type: 'swarm.worker.trace',
      swarmId: 'swarm-1',
      workerId: 'w-1',
      item: {
        id: 'tr-2',
        workerId: 'w-1',
        kind: 'tool_call',
        toolCallId: 'tc-1',
        toolKind: 'edit',
        title: 'Edit auth.ts',
        status: 'completed',
        timestamp: 1700000022000,
      },
    })
    // Same toolCallId merges cleanly in place
    expect(store.getSnapshot().workerTraces['w-1']).toHaveLength(1)
    expect(store.getSnapshot().workerTraces['w-1']?.[0]?.status).toBe('completed')

    emitEvent({
      type: 'swarm.permission.requested',
      swarmId: 'swarm-1',
      request: makePermission({ requestId: 'perm-99' }),
    })
    expect(store.getSnapshot().swarmsById['swarm-1']?.pendingPermissions).toHaveLength(1)

    emitEvent({
      type: 'swarm.permission.resolved',
      swarmId: 'swarm-1',
      requestId: 'perm-99',
    })
    expect(store.getSnapshot().swarmsById['swarm-1']?.pendingPermissions).toHaveLength(0)

    store.dispose()
  })
})

describe('SwarmDashboardView', () => {
  it('renders empty launch card when no Swarm exists and launches Swarm via swarm.start', async () => {
    const { rpc, calls } = createFakeSwarmRpc({ swarms: [] })
    const store = new SwarmClientStore(rpc)

    activeContainer = document.createElement('div')
    document.body.appendChild(activeContainer)
    activeRoot = createRoot(activeContainer)

    await act(async () => {
      activeRoot?.render(<SwarmDashboardView store={store} sessionId="sess-new" />)
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(activeContainer.querySelector('[data-swarm-dashboard="empty"]')).not.toBeNull()
    expect(activeContainer.textContent).toContain('Launch Multi-Harness Swarm')

    const goalArea = activeContainer.querySelector<HTMLTextAreaElement>('textarea[aria-label="Swarm goal"]')
    expect(goalArea).not.toBeNull()
    await act(async () => {
      if (goalArea) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        setter?.call(goalArea, 'Ship M3 real-time dashboard')
        goalArea.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })

    const launchBtn = Array.from(activeContainer.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Launch Swarm'),
    )
    expect(launchBtn?.disabled).toBe(false)
    await act(async () => {
      launchBtn?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(calls.some((c) => c.method === 'swarm.start')).toBe(true)
    expect(activeContainer.querySelector('[data-swarm-dashboard="swarm-1"]')).not.toBeNull()

    store.dispose()
  })

  it('renders active 3-pane dashboard, filters board, posts @mention, resolves permissions, opens sidebar & diff', async () => {
    const swarm = makeSwarm()
    const messages: BoardMessage[] = [
      {
        seq: 1,
        swarmId: 'swarm-1',
        sender: 'coordinator',
        mentions: ['backend'],
        text: '@backend refactor JWT check',
        artifacts: [],
        isDone: false,
        createdAt: 1700000001000,
      },
      {
        seq: 2,
        swarmId: 'swarm-1',
        sender: 'qa',
        mentions: ['coordinator'],
        text: '@coordinator [done] added unit tests',
        artifacts: [
          {
            id: 'art-1',
            path: 'tests/auth.test.ts',
            summary: 'Added 4 JWT edge-case tests',
            diff: '+expect(valid).toBe(true)',
            createdAt: 1700000008000,
            author: 'qa',
          },
        ],
        isDone: true,
        createdAt: 1700000008000,
      },
    ]
    const traces: Record<string, SwarmWorkerTraceItem[]> = {
      'w-1': [
        {
          id: 't-1',
          workerId: 'w-1',
          kind: 'thought',
          text: 'Inspecting middleware imports',
          timestamp: 1700000002000,
        },
        {
          id: 't-2',
          workerId: 'w-1',
          kind: 'tool_call',
          toolCallId: 'tc-9',
          toolKind: 'edit',
          title: 'Update src/auth.ts',
          text: '{"file":"src/auth.ts","lines":12}',
          status: 'completed',
          diff: '+export const ok = true',
          timestamp: 1700000003000,
        },
      ],
    }

    const { rpc, calls } = createFakeSwarmRpc({
      swarms: [swarm],
      messagesBySwarm: { 'swarm-1': messages },
      tracesByWorker: traces,
    })
    const store = new SwarmClientStore(rpc)
    const onOpenSidebar = vi.fn()

    activeContainer = document.createElement('div')
    document.body.appendChild(activeContainer)
    activeRoot = createRoot(activeContainer)

    await act(async () => {
      activeRoot?.render(
        <SwarmDashboardView
          store={store}
          sessionId="sess-1"
          embedded
          onOpenWorkerSidebar={onOpenSidebar}
        />,
      )
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const text = activeContainer.textContent ?? ''
    // Top overview
    expect(text).toContain('Auth Refactor Swarm')
    expect(text).toContain('1 working · 1 waiting · ⚠ 1 approval(s)')
    expect(text).toContain('Middleware (in progress)')
    // Left roster
    expect(text).toContain('@backend')
    expect(text).toContain('OpenCode')
    expect(text).toContain('⎇ swarm/coder-1')
    expect(text).toContain('@qa')
    expect(text).toContain('Pi')
    // Center board + artifact
    expect(text).toContain('#1')
    expect(text).toContain('#2')
    expect(text).toContain('tests/auth.test.ts')
    // Right pane approvals + trace
    expect(text).toContain('Pending Approvals (1)')
    expect(text).toContain('Run pnpm test')
    expect(text).toContain('Inspecting middleware imports')
    expect(text).toContain('Update src/auth.ts')
    // Embedded class applied for conversation.view composer clearance
    expect(activeContainer.querySelector('.dsh-swarm-dash--embedded')).not.toBeNull()
    // Pretty-formatted JSON in tool_call trace
    const jsonPre = activeContainer.querySelector('.dsh-swarm-trace-item__json')
    expect(jsonPre?.textContent).toContain('"file": "src/auth.ts"')
    // Action honesty: Diff enabled for worktree worker (w-1), disabled for non-worktree worker (w-2)
    const w1DiffBtn = Array.from(
      activeContainer.querySelectorAll<HTMLButtonElement>('[data-swarm-worker-row="w-1"] button'),
    ).find((b) => b.textContent === 'Diff')
    const w2DiffBtn = Array.from(
      activeContainer.querySelectorAll<HTMLButtonElement>('[data-swarm-worker-row="w-2"] button'),
    ).find((b) => b.textContent === 'Diff')
    expect(w1DiffBtn?.disabled).toBe(false)
    expect(w2DiffBtn?.disabled).toBe(true)
    expect(w2DiffBtn?.title).toContain('isolated worktree')

    // Filter board to Deliverables [done]
    const donePill = Array.from(activeContainer.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Deliverables [done]'),
    )
    await act(async () => {
      donePill?.click()
    })
    expect(activeContainer.querySelector('[data-swarm-board-seq="1"]')).toBeNull()
    expect(activeContainer.querySelector('[data-swarm-board-seq="2"]')).not.toBeNull()

    // Post human message to board
    const boardInput = activeContainer.querySelector<HTMLInputElement>('input[aria-label="Post message to Swarm board"]')
    await act(async () => {
      if (boardInput) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        setter?.call(boardInput, 'Check refresh token expiry too')
        boardInput.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    const sendBtn = Array.from(activeContainer.querySelectorAll('button')).find((b) => b.textContent === 'Send')
    await act(async () => {
      sendBtn?.click()
      await Promise.resolve()
    })
    expect(calls.some((c) => c.method === 'swarm.board.post')).toBe(true)

    // Approve pending permission
    const allowBtn = Array.from(activeContainer.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Allow Once'),
    )
    await act(async () => {
      allowBtn?.click()
      await Promise.resolve()
    })
    expect(calls.some((c) => c.method === 'swarm.permission.resolve')).toBe(true)
    expect(activeContainer.querySelector('[data-swarm-approvals-queue]')).toBeNull()

    // Open in Right Sidebar ↗
    const sidebarBtn = Array.from(activeContainer.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Open in Right Sidebar'),
    )
    await act(async () => {
      sidebarBtn?.click()
    })
    expect(onOpenSidebar).toHaveBeenCalledWith('swarm-1', 'w-1')

    store.dispose()
  })
})

describe('WorkerDrilldownTab, GlobalSwarmsPanel & Live SwarmComposerDock', () => {
  it('renders WorkerDrilldownTab traces, approvals, diff toggle, and steer actions', async () => {
    const swarm = makeSwarm()
    const { rpc, calls } = createFakeSwarmRpc({
      swarms: [swarm],
      tracesByWorker: {
        'w-1': [
          {
            id: 'tr-10',
            workerId: 'w-1',
            kind: 'message',
            text: 'Middleware refactor ready for review',
            timestamp: 1700000010000,
          },
        ],
      },
    })
    const store = new SwarmClientStore(rpc)

    activeContainer = document.createElement('div')
    document.body.appendChild(activeContainer)
    activeRoot = createRoot(activeContainer)

    await act(async () => {
      activeRoot?.render(<WorkerDrilldownTab store={store} swarmId="swarm-1" workerId="w-1" />)
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(activeContainer.textContent).toContain('@backend')
    expect(activeContainer.textContent).toContain('Middleware refactor ready for review')
    expect(activeContainer.textContent).toContain('Run pnpm test')

    const diffBtn = Array.from(activeContainer.querySelectorAll('button')).find((b) => b.textContent === 'Diff')
    await act(async () => {
      diffBtn?.click()
      await Promise.resolve()
    })
    expect(calls.some((c) => c.method === 'swarm.worker.diff')).toBe(true)
    expect(activeContainer.textContent).toContain('+new()')

    const steerInput = activeContainer.querySelector<HTMLInputElement>('input[aria-label="Steer worker @backend"]')
    await act(async () => {
      if (steerInput) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        setter?.call(steerInput, 'Focus on expiry checks')
        steerInput.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    const steerBtn = Array.from(activeContainer.querySelectorAll('button')).find((b) => b.textContent === 'Steer')
    await act(async () => {
      steerBtn?.click()
      await Promise.resolve()
    })
    expect(calls.some((c) => c.method === 'swarm.worker.steer')).toBe(true)

    store.dispose()
  })

  it('renders Global Control Tower KPI strip, interactive SVG Topology Graph, Open Session, and zh i18n', async () => {
    const swarmA = makeSwarm({ id: 'swarm-a', sessionId: 'sess-a', title: 'Alpha Swarm' })
    const swarmB = makeSwarm({ id: 'swarm-b', sessionId: 'sess-b', title: 'Beta Swarm', status: 'completed', pendingPermissions: [] })
    const { rpc } = createFakeSwarmRpc({ swarms: [swarmA, swarmB] })
    const store = new SwarmClientStore(rpc)
    const onOpenSession = vi.fn()
    await store.setSessionConfig('sess-a', {
      mode: 'super-agent',
      coordinatorHarnessId: 'dsh-native',
      participants: [{ id: 'p-1', harnessId: 'opencode', roleName: 'backend', count: 1 }],
    })

    activeContainer = document.createElement('div')
    document.body.appendChild(activeContainer)
    activeRoot = createRoot(activeContainer)

    await act(async () => {
      activeRoot?.render(
        <div>
          <SwarmComposerDock store={store} sessionId="sess-a" onOpenSettings={vi.fn()} />
          <GlobalSwarmsPanel store={store} onOpenSession={onOpenSession} />
        </div>,
      )
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const dock = activeContainer.querySelector('[data-swarm-composer-dock="super-agent"]')
    expect(dock?.textContent).toContain('1 working · 1 waiting')
    expect(dock?.textContent).toContain('⚠ 1 approval(s)')

    // KPI strip
    expect(activeContainer.textContent).toContain('Swarm Control Tower')
    expect(activeContainer.querySelector('[data-swarm-kpi="super-agents"]')?.textContent).toContain('1/ 2')
    expect(activeContainer.querySelector('[data-swarm-kpi="workers"]')?.textContent).toContain('OpenCode · 2')
    expect(activeContainer.querySelector('[data-swarm-kpi="workers"]')?.textContent).toContain('Pi · 2')

    // Interactive SVG topology graph nodes & edges
    const svg = activeContainer.querySelector('[data-swarm-topology-graph] svg')
    expect(svg).not.toBeNull()
    expect(activeContainer.querySelector('[data-swarm-topo-node="coordinator:swarm-a"]')).not.toBeNull()
    expect(activeContainer.querySelector('[data-swarm-topo-edge="coordinator-worker"]')).not.toBeNull()
    expect(activeContainer.querySelector('[data-swarm-topo-edge="worker-worker"]')).not.toBeNull()

    // Click worker node -> updates inspector -> click Open Session →
    const workerNode = activeContainer.querySelector<SVGGElement>('[data-swarm-topo-node="worker:w-1"]')
    await act(async () => {
      workerNode?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const inspector = activeContainer.querySelector('[data-swarm-topo-inspector]')
    expect(inspector?.textContent).toContain('Worker Node')
    expect(inspector?.textContent).toContain('@backend')
    const openBtn = Array.from(inspector?.querySelectorAll('button') ?? []).find((b) =>
      b.textContent?.includes('Open Session'),
    )
    await act(async () => {
      openBtn?.click()
    })
    expect(onOpenSession).toHaveBeenCalledWith('sess-a')

    // Verify Simplified Chinese (zh) localization
    await act(async () => {
      activeRoot?.render(
        <I18nProvider locale="zh">
          <GlobalSwarmsPanel store={store} onOpenSession={onOpenSession} />
        </I18nProvider>,
      )
    })
    expect(activeContainer.textContent).toContain('集群指挥台')
    expect(activeContainer.textContent).toContain('协作拓扑图')
    expect(activeContainer.textContent).toContain('进入会话 →')
    expect(activeContainer.textContent).toContain('超级智能体列表 (2)')

    store.dispose()
  })

  it('enforces 100% EN/ZH i18n key and placeholder parity, WS reconnect resync, and 8-worker topology scaling', async () => {
    // 1. Automated EN <-> ZH key & {var} placeholder parity
    const enKeys = Object.keys(EN_MESSAGES) as MessageKey[]
    const zhKeys = Object.keys(ZH_MESSAGES) as MessageKey[]
    expect(zhKeys.sort()).toEqual([...enKeys].sort())
    const placeholders = (str: string) =>
      [...str.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort().join(',')
    for (const key of enKeys) {
      expect(placeholders(ZH_MESSAGES[key])).toBe(placeholders(EN_MESSAGES[key]))
    }

    // 2. WS reconnect resync triggers loadInitial, loadOverview, and active loadSwarm
    const swarm = makeSwarm()
    const { rpc, calls, emitConnection } = createFakeSwarmRpc({ swarms: [swarm] })
    const store = new SwarmClientStore(rpc)
    await store.loadInitial()
    await store.loadOverview()
    store.selectSwarm('swarm-1')
    calls.length = 0

    emitConnection('disconnected')
    emitConnection('connected')
    await Promise.resolve()
    await Promise.resolve()

    const methodsAfterReconnect = calls.map((c) => c.method)
    expect(methodsAfterReconnect).toContain('harnesses.list')
    expect(methodsAfterReconnect).toContain('swarm.overview')
    expect(methodsAfterReconnect).toContain('swarm.get')

    // 3. 8-worker topology scaling + coordinator/human edge deduplication
    const eightWorkers = Array.from({ length: 8 }, (_, idx) =>
      makeWorker({ id: `w-${idx + 1}`, name: `worker-${idx + 1}`, turnCount: idx + 1 }),
    )
    const bigSwarm = makeSwarm({ id: 'swarm-big', title: '8-Worker Swarm', workers: eightWorkers })
    const edges = [
      ...eightWorkers.map((w) => ({
        id: `coord->${w.name}`,
        from: 'coordinator',
        to: w.name,
        kind: 'coordinator-worker' as const,
        count: 2,
        doneCount: 0,
        active: false,
      })),
      {
        id: 'human->worker-1',
        from: 'human',
        to: 'worker-1',
        kind: 'human-worker' as const,
        count: 3,
        doneCount: 0,
        active: false,
      },
    ]

    activeContainer = document.createElement('div')
    document.body.appendChild(activeContainer)
    activeRoot = createRoot(activeContainer)

    await act(async () => {
      activeRoot?.render(
        <SwarmTopologyGraph
          entries={[{ swarm: bigSwarm, messageCount: 12, doneCount: 2, edges }]}
          harnesses={[makeHarness('dsh-native', 'DSH', 'dsh-native'), makeHarness('opencode', 'OpenCode', 'acp-stdio')]}
        />,
      )
    })

    const svg = activeContainer.querySelector<SVGSVGElement>('[data-swarm-topology-graph] svg')
    expect(svg).not.toBeNull()
    const viewBoxParts = (svg?.getAttribute('viewBox') ?? '').split(' ').map(Number)
    expect(viewBoxParts[2]).toBeGreaterThanOrEqual(760)
    expect(viewBoxParts[3]).toBeGreaterThanOrEqual(480)
    // Merged coordinator-worker + human-worker into exactly 8 edges (not 9), with summed count 5
    const coordEdges = activeContainer.querySelectorAll('[data-swarm-topo-edge="coordinator-worker"]')
    expect(coordEdges.length).toBe(8)
    expect(coordEdges[0]?.textContent).toBe('5')

    store.dispose()
  })
})
