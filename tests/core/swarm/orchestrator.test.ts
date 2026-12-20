import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import { PermissionBroker } from '../../../src/core/harness/permissions.ts'
import { HarnessRegistry } from '../../../src/core/harness/registry.ts'
import type {
  HarnessConfig,
  HarnessDriver,
  HarnessProbeResult,
  HarnessSessionHandle,
  OpenSessionRequest,
  PromptTurnResult,
  SwarmWsEvent,
} from '../../../src/core/harness/types.ts'
import { SwarmStorage } from '../../../src/core/storage/db.ts'
import { BoardServer } from '../../../src/core/swarm/board-server.ts'
import {
  isDoneBoardMessage,
  mergeTokenUsage,
  parseBoardMentions,
  SwarmOrchestrator,
} from '../../../src/core/swarm/orchestrator.ts'
import { WorktreeManager } from '../../../src/core/swarm/worktree.ts'
import { ExternalHarnessAgent } from '../../../src/host/dsh-bridge/agent-router.ts'
import { CoordinatorToolsBridge } from '../../../src/host/dsh-bridge/coordinator-tools.ts'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'dsh-swarm-test',
      GIT_AUTHOR_EMAIL: 'test@dsh-swarm.local',
      GIT_COMMITTER_NAME: 'dsh-swarm-test',
      GIT_COMMITTER_EMAIL: 'test@dsh-swarm.local',
    },
  })
  return stdout.toString().trim()
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition')
    }
    await new Promise((r) => setTimeout(r, 10))
  }
}

function makeHarness(
  id: string,
  transport: HarnessConfig['transport'],
  overrides: Partial<HarnessConfig> = {},
): HarnessConfig {
  return {
    id,
    name: id.toUpperCase(),
    enabled: true,
    transport,
    command: transport === 'dsh-native' ? undefined : id,
    args: transport === 'acp-stdio' ? ['acp'] : transport === 'pi-rpc' ? ['--mode', 'rpc'] : [],
    env: [],
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'inherit',
    injectBoardMcp: true,
    maxConcurrency: 2,
    idleTtlMs: 60_000,
    updatedAt: '2026-12-19T12:00:00.000Z',
    ...overrides,
  }
}

function makeProbe(harnessId: string, mcpHttp: boolean): HarnessProbeResult {
  return {
    harnessId,
    status: 'ready',
    probedAt: '2026-12-19T12:00:00.000Z',
    capabilities: {
      multiTurn: true,
      loadSession: true,
      resumeSession: true,
      listSessions: false,
      forkSession: false,
      closeSession: true,
      nativeSteer: true,
      mcpStdio: true,
      mcpHttp,
      mcpSse: false,
      images: false,
      embeddedContext: false,
      additionalDirectories: false,
    },
    authMethods: [],
    configOptions: [],
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('SwarmOrchestrator (M3 core)', () => {
  it('parses @mentions and strict [done] prefix markers accurately', () => {
    expect(parseBoardMentions('@coder @reviewer-1 please check with @all and @coder')).toEqual([
      'coder',
      'reviewer-1',
      'all',
    ])
    expect(parseBoardMentions('email user@example.com should not trigger @verifier')).toEqual([
      'verifier',
    ])
    expect(isDoneBoardMessage('[done] Completed API wiring')).toBe(true)
    expect(isDoneBoardMessage('@coordinator [done] Completed API wiring')).toBe(true)
    expect(isDoneBoardMessage('  @coordinator @verifier [DONE]: all green')).toBe(true)
    // Mid-sentence mentions of "[done]" (e.g. instructions or prompts) must NOT set isDone!
    expect(isDoneBoardMessage('@coder please prefix your final message with [done] when finished')).toBe(false)
    expect(isDoneBoardMessage('Swarm goal: respond with [done] once verified')).toBe(false)
    expect(isDoneBoardMessage('@coordinator working on it')).toBe(false)
  })

  it('transitions swarm status running -> completed when all threads are done and 0 workers are active, and reopens to running on new spawn', async () => {
    const storage = new SwarmStorage(':memory:')
    const permissionBroker = new PermissionBroker()
    const worktreeManager = new WorktreeManager()
    storage.saveHarness(makeHarness('opencode', 'acp-stdio'))

    const driver: HarnessDriver = {
      transport: 'acp-stdio',
      probe: async (cfg) => makeProbe(cfg.id, true),
      openSession: async (req) => ({
        sessionId: `ext-${Math.random().toString(36).slice(2, 6)}`,
        harnessId: req.config.id,
        cwd: req.cwd,
        configOptions: () => [],
        prompt: async () => ({ stopReason: 'end_turn', text: '@coordinator [done] finished' }),
        steer: async () => {},
        cancel: async () => {},
        setConfigOption: async () => [],
        close: async () => {},
      }),
      dispose: async () => {},
    }

    const registry = new HarnessRegistry({ storage, drivers: [driver] })
    const orchestrator = new SwarmOrchestrator({
      storage,
      registry,
      worktreeManager,
      permissionBroker,
    })

    try {
      const swarm = await orchestrator.startSwarm({
        sessionId: 'sess-complete-1',
        goal: 'Verify completion transition',
        cwd: process.cwd(),
        spawnParticipants: false,
      })
      expect(swarm.status).toBe('running')

      const w1 = await orchestrator.spawnWorker(swarm.id, {
        name: 'worker-a',
        role: 'Coder',
        harnessId: 'opencode',
        brief: 'Do work',
        worktreePolicy: 'inherit',
      })
      await waitFor(() => orchestrator.getSwarm(swarm.id)?.workers[0]?.state === 'waiting')

      // Marking all threads done while a worker is still active ('waiting') keeps swarm 'running'
      const whileWaiting = orchestrator.updatePlan(swarm.id, {
        threads: [{ id: 't1', title: 'Task 1', goal: 'Do work', workerNames: ['worker-a'], status: 'done' }],
      })
      expect(whileWaiting.status).toBe('running')

      // Killing the last active worker triggers running -> completed!
      await orchestrator.killWorker(swarm.id, w1.id, false)
      expect(orchestrator.getSwarm(swarm.id)?.status).toBe('completed')

      // Spawning a new worker reopens completed -> running!
      const w2 = await orchestrator.spawnWorker(swarm.id, {
        name: 'worker-b',
        role: 'Followup',
        harnessId: 'opencode',
        brief: 'Followup work',
        worktreePolicy: 'inherit',
      })
      expect(orchestrator.getSwarm(swarm.id)?.status).toBe('running')
      await waitFor(() => orchestrator.getSwarm(swarm.id)?.workers.find((w) => w.id === w2.id)?.state === 'waiting')

      // Stop worker-b and call updatePlan with all threads done -> completed again
      await orchestrator.stopWorker(swarm.id, w2.id)
      expect(orchestrator.getSwarm(swarm.id)?.status).toBe('completed')
    } finally {
      await orchestrator.dispose()
      storage.close()
    }
  })

  it('computes fleet totals, workersByHarness, and coordinator/worker/human interaction edges via getOverview()', async () => {
    const storage = new SwarmStorage(':memory:')
    const permissionBroker = new PermissionBroker()
    const worktreeManager = new WorktreeManager()
    storage.saveHarness(makeHarness('opencode', 'acp-stdio'))
    storage.saveHarness(makeHarness('pi', 'pi-rpc'))

    const makeSilentDriver = (transport: HarnessConfig['transport']): HarnessDriver => ({
      transport,
      probe: async (cfg) => makeProbe(cfg.id, transport === 'acp-stdio'),
      openSession: async (req) => ({
        sessionId: `${req.config.id}-${Math.random().toString(36).slice(2, 6)}`,
        harnessId: req.config.id,
        cwd: req.cwd,
        configOptions: () => [],
        // Empty text avoids extra auto-mirrored posts so board message counts are deterministic
        prompt: async () => ({ stopReason: 'end_turn', text: '' }),
        steer: async () => {},
        cancel: async () => {},
        setConfigOption: async () => [],
        close: async () => {},
      }),
      dispose: async () => {},
    })

    const registry = new HarnessRegistry({
      storage,
      drivers: [makeSilentDriver('acp-stdio'), makeSilentDriver('pi-rpc')],
    })
    const orchestrator = new SwarmOrchestrator({
      storage,
      registry,
      worktreeManager,
      permissionBroker,
    })

    try {
      // Swarm 1 (active/running): 2 heterogeneous workers (opencode + pi)
      const s1 = await orchestrator.startSwarm({
        sessionId: 'sess-ov-1',
        title: 'Control Tower Alpha',
        goal: 'Ship overview',
        cwd: process.cwd(),
        spawnParticipants: false,
      })
      const wCoder = await orchestrator.spawnWorker(s1.id, {
        name: 'coder',
        role: 'Coder',
        harnessId: 'opencode',
        brief: 'Implement feature',
        worktreePolicy: 'inherit',
      })
      const wReviewer = await orchestrator.spawnWorker(s1.id, {
        name: 'reviewer',
        role: 'Reviewer',
        harnessId: 'pi',
        brief: 'Audit feature',
        worktreePolicy: 'inherit',
      })
      await waitFor(() => {
        const snap = orchestrator.getSwarm(s1.id)
        return Boolean(snap && snap.workers.every((w) => w.state === 'waiting'))
      })

      // Coordinator -> @coder, Coder -> @reviewer, Human -> @reviewer, Reviewer -> @coordinator [done]
      orchestrator.postBoardMessage({ swarmId: s1.id, sender: 'coordinator', text: '@coder start API' })
      orchestrator.postBoardMessage({ swarmId: s1.id, sender: wCoder.name, text: '@reviewer please inspect diff' })
      orchestrator.postBoardMessage({ swarmId: s1.id, sender: 'human', text: '@reviewer double-check edge cases' })
      orchestrator.postBoardMessage({ swarmId: s1.id, sender: wReviewer.name, text: '@coordinator [done] LGTM' })
      await waitFor(() => {
        const snap = orchestrator.getSwarm(s1.id)
        return Boolean(snap && snap.workers.every((w) => w.state === 'waiting'))
      })

      // Swarm 2 (completed): 1 worker killed + thread done
      const s2 = await orchestrator.startSwarm({
        sessionId: 'sess-ov-2',
        title: 'Control Tower Beta',
        goal: 'Done swarm',
        cwd: process.cwd(),
        spawnParticipants: false,
      })
      const wSolo = await orchestrator.spawnWorker(s2.id, {
        name: 'solo',
        role: 'Solo',
        harnessId: 'opencode',
        brief: 'Finish quick task',
        worktreePolicy: 'inherit',
      })
      await waitFor(() => orchestrator.getSwarm(s2.id)?.workers[0]?.state === 'waiting')
      orchestrator.updatePlan(s2.id, {
        threads: [{ id: 't-done', title: 'Quick', goal: 'Done', workerNames: ['solo'], status: 'done' }],
      })
      await orchestrator.killWorker(s2.id, wSolo.id, false)

      const overview = orchestrator.getOverview()
      expect(overview.totals).toEqual({
        totalSwarms: 2,
        activeSwarms: 1,
        completedSwarms: 1,
        totalWorkers: 3,
        workingWorkers: 0,
        waitingWorkers: 2,
        pendingPermissions: 0,
        totalMessages: 6, // 1 goal + 4 messages in s1, 1 goal in s2
        totalDone: 1,
        totalTokens: 0,
        workersByHarness: { opencode: 2, pi: 1 },
        tokensByHarness: {},
      })

      const entry1 = overview.entries.find((e) => e.swarm.id === s1.id)!
      expect(entry1.messageCount).toBe(5)
      expect(entry1.doneCount).toBe(1)

      const coordToCoder = entry1.edges.find((e) => e.kind === 'coordinator-worker' && e.to === 'coder')
      expect(coordToCoder).toMatchObject({
        from: 'coordinator',
        to: 'coder',
        kind: 'coordinator-worker',
        doneCount: 0,
        active: false,
      })
      expect(coordToCoder!.count).toBeGreaterThanOrEqual(2)

      const coordToReviewer = entry1.edges.find((e) => e.kind === 'coordinator-worker' && e.to === 'reviewer')
      expect(coordToReviewer).toMatchObject({
        from: 'coordinator',
        to: 'reviewer',
        kind: 'coordinator-worker',
        doneCount: 1,
      })

      const peerEdge = entry1.edges.find((e) => e.kind === 'worker-worker' && e.from === 'coder' && e.to === 'reviewer')
      expect(peerEdge).toEqual({
        id: 'peer:coder->reviewer',
        from: 'coder',
        to: 'reviewer',
        kind: 'worker-worker',
        count: 1,
        doneCount: 0,
        active: false,
      })

      const humanEdge = entry1.edges.find((e) => e.kind === 'human-worker' && e.to === 'reviewer')
      expect(humanEdge).toEqual({
        id: 'human:reviewer',
        from: 'human',
        to: 'reviewer',
        kind: 'human-worker',
        count: 1,
        doneCount: 0,
        active: false,
      })
    } finally {
      await orchestrator.dispose()
      storage.close()
    }
  })

  it('spawns heterogeneous workers with capability-negotiated board attachments, wakes on @mention & @all, and prevents self-loops', async () => {
    const storage = new SwarmStorage(':memory:')
    const boardServer = new BoardServer()
    await boardServer.start()
    const permissionBroker = new PermissionBroker()
    const worktreeManager = new WorktreeManager()

    const openRequests = new Map<string, OpenSessionRequest>()
    const promptsByWorker = new Map<string, string[]>()
    const steerCalls = new Map<string, string[]>()

    const makeMockDriver = (transport: HarnessConfig['transport']): HarnessDriver => ({
      transport,
      probe: async (cfg) => makeProbe(cfg.id, cfg.id === 'opencode'),
      openSession: async (req) => {
        openRequests.set(req.config.id, req)
        const promptLog: string[] = []
        promptsByWorker.set(req.config.id, promptLog)
        const steerLog: string[] = []
        steerCalls.set(req.config.id, steerLog)

        const handle: HarnessSessionHandle = {
          sessionId: `${req.config.id}-sess-1`,
          harnessId: req.config.id,
          cwd: req.cwd,
          configOptions: () => [],
          prompt: async (text) => {
            promptLog.push(text)
            const ts = new Date().toISOString()
            req.onEvent?.({ type: 'thought_chunk', text: `Thinking on ${req.config.id}...`, timestamp: ts })
            req.onEvent?.({
              type: 'tool_call',
              toolCallId: `tc-${promptLog.length}`,
              title: 'read_file',
              kind: 'read',
              status: 'in_progress',
              rawInput: { path: 'README.md' },
              timestamp: ts,
            })
            req.onEvent?.({
              type: 'tool_call_update',
              toolCallId: `tc-${promptLog.length}`,
              status: 'completed',
              rawOutput: 'ok',
              timestamp: ts,
            })
            req.onEvent?.({ type: 'message_chunk', text: `done from ${req.config.id}`, timestamp: ts })
            return { stopReason: 'end_turn', text: `[done] completed by ${req.config.id}` }
          },
          steer: async (text) => {
            steerLog.push(text)
          },
          cancel: async () => {},
          setConfigOption: async () => [],
          close: async () => {},
        }
        return handle
      },
      dispose: async () => {},
    })

    const registry = new HarnessRegistry({
      storage,
      drivers: [
        makeMockDriver('acp-stdio'),
        makeMockDriver('pi-rpc'),
        makeMockDriver('dsh-native'),
      ],
    })

    storage.saveHarness(makeHarness('opencode', 'acp-stdio'))
    storage.saveProbeCache(makeProbe('opencode', true))
    storage.saveHarness(makeHarness('agy', 'acp-stdio'))
    storage.saveProbeCache(makeProbe('agy', false))
    storage.saveHarness(makeHarness('pi', 'pi-rpc'))
    storage.saveHarness(makeHarness('dsh-native', 'dsh-native'))

    const emitted: SwarmWsEvent[] = []
    const orchestrator = new SwarmOrchestrator({
      storage,
      registry,
      worktreeManager,
      permissionBroker,
      boardServer,
      helperPaths: {
        stdioProxyPath: '/tmp/fake-board-mcp-stdio.js',
        piExtensionPath: '/tmp/fake-pi-board-ext.js',
      },
      onEvent: (ev) => emitted.push(ev),
    })

    try {
      const swarm = await orchestrator.startSwarm({
        sessionId: 'sess-hub-1',
        title: 'M3 Swarm',
        goal: 'Ship multi-harness orchestration',
        cwd: process.cwd(),
        spawnParticipants: false,
      })

      expect(swarm.boardHead).toBe(1)
      expect(orchestrator.listBoardMessages(swarm.id)[0]?.text).toContain('Ship multi-harness orchestration')

      // Update plan threads
      const planned = orchestrator.updatePlan(swarm.id, {
        threads: [
          { id: 't1', title: 'Backend', goal: 'Build API', workerNames: ['coder'], status: 'in_progress' },
          { id: 't2', title: 'Review', goal: 'Verify', workerNames: ['reviewer'], status: 'pending' },
        ],
      })
      expect(planned.threads).toHaveLength(2)

      // Spawn ACP HTTP worker (`opencode`), ACP stdio worker (`agy`), Pi worker (`pi`), and native worker (`dsh-native`)
      const wOpenCode = await orchestrator.spawnWorker(swarm.id, {
        name: 'coder',
        role: 'Backend Coder',
        harnessId: 'opencode',
        brief: 'Implement endpoint',
        worktreePolicy: 'inherit',
      })
      const wAgy = await orchestrator.spawnWorker(swarm.id, {
        name: 'reviewer',
        role: 'Code Reviewer',
        harnessId: 'agy',
        brief: 'Review code',
        worktreePolicy: 'inherit',
      })
      const wPi = await orchestrator.spawnWorker(swarm.id, {
        name: 'tester',
        role: 'Test Engineer',
        harnessId: 'pi',
        brief: 'Run tests',
        worktreePolicy: 'inherit',
      })
      const wNative = await orchestrator.spawnWorker(swarm.id, {
        name: 'analyst',
        role: 'Analyst',
        harnessId: 'dsh-native',
        brief: 'Summarize findings',
        worktreePolicy: 'inherit',
      })

      // Verify capability-negotiated board attachments
      expect(openRequests.get('opencode')?.mcpServers?.[0]).toMatchObject({
        type: 'http',
        name: 'dsh-swarm-board',
        url: `${boardServer.url}/mcp`,
      })
      expect(openRequests.get('agy')?.mcpServers?.[0]).toMatchObject({
        type: 'stdio',
        name: 'dsh-swarm-board',
        args: ['/tmp/fake-board-mcp-stdio.js'],
      })
      expect(openRequests.get('pi')?.extraArgs).toEqual(['-e', '/tmp/fake-pi-board-ext.js'])
      expect(openRequests.get('pi')?.extraEnv?.DSH_SWARM_BOARD_URL).toBe(boardServer.url)
      expect(openRequests.get('dsh-native')?.mcpServers).toBeUndefined()

      // Wait for initial briefs to settle into 'waiting'
      await waitFor(() => {
        const snap = orchestrator.getSwarm(swarm.id)
        return Boolean(snap && snap.workers.every((w) => w.state === 'waiting'))
      })

      // Verify traces recorded (thought + tool_call + message)
      const coderTraces = orchestrator.getWorkerTraces(wOpenCode.id)
      expect(coderTraces.some((t) => t.kind === 'thought')).toBe(true)
      expect(coderTraces.some((t) => t.kind === 'tool_call' && t.status === 'completed')).toBe(true)

      // In-process native worker posts @reviewer (should wake reviewer, NOT self-wake analyst!)
      const nativeTools = orchestrator.createInProcessBoardTools(swarm.id, wNative.name)
      const beforeReviewerPrompts = promptsByWorker.get('agy')?.length ?? 0
      const beforeAnalystPrompts = promptsByWorker.get('dsh-native')?.length ?? 0

      nativeTools.board_post({ text: '@reviewer @analyst please verify PR #1' })

      await waitFor(() => (promptsByWorker.get('agy')?.length ?? 0) === beforeReviewerPrompts + 1)
      await new Promise((r) => setTimeout(r, 30))
      expect(promptsByWorker.get('dsh-native')?.length).toBe(beforeAnalystPrompts) // Anti-self-loop!

      // @all from coordinator wakes all 4 live workers
      const countsBeforeAll = {
        opencode: promptsByWorker.get('opencode')?.length ?? 0,
        agy: promptsByWorker.get('agy')?.length ?? 0,
        pi: promptsByWorker.get('pi')?.length ?? 0,
        native: promptsByWorker.get('dsh-native')?.length ?? 0,
      }
      orchestrator.postBoardMessage({
        swarmId: swarm.id,
        sender: 'coordinator',
        text: '@all [done] final check please',
      })
      await waitFor(
        () =>
          (promptsByWorker.get('opencode')?.length ?? 0) === countsBeforeAll.opencode + 1
          && (promptsByWorker.get('agy')?.length ?? 0) === countsBeforeAll.agy + 1
          && (promptsByWorker.get('pi')?.length ?? 0) === countsBeforeAll.pi + 1
          && (promptsByWorker.get('dsh-native')?.length ?? 0) === countsBeforeAll.native + 1,
      )

      // Wait for all workers to finish their @all turn back to idle ('waiting')
      await waitFor(() => {
        const snap = orchestrator.getSwarm(swarm.id)
        return Boolean(snap && snap.workers.every((w) => w.state === 'waiting'))
      })

      // Direct steer wakes an idle worker cleanly (or forwards live steer)
      const piBeforeSteer = (promptsByWorker.get('pi')?.length ?? 0) + (steerCalls.get('pi')?.length ?? 0)
      await orchestrator.steerWorker(swarm.id, wPi.name, 'Focus on edge cases')
      await waitFor(() => (promptsByWorker.get('pi')?.length ?? 0) + (steerCalls.get('pi')?.length ?? 0) === piBeforeSteer + 1)

      // Stop swarm revokes tokens and transitions active workers to 'stopped'
      const stopped = await orchestrator.stopSwarm(swarm.id)
      expect(stopped.status).toBe('stopped')
      expect(stopped.workers.every((w) => w.state === 'stopped')).toBe(true)
      expect(emitted.some((e) => e.type === 'swarm.board.message')).toBe(true)
      expect(emitted.some((e) => e.type === 'swarm.worker.trace')).toBe(true)
      expect(wAgy.name).toBe('reviewer')
    } finally {
      await orchestrator.dispose()
      await boardServer.stop()
      storage.close()
    }
  })

  it('queues worker permissions via PermissionBroker, transitions waiting_permission -> working on resolve, and supports real worktree diff + cleanup + SQLite reload recovery', async () => {
    const root = await makeTempDir('dsh-swarm-orch-git-')
    const repoDir = join(root, 'repo')
    const wtBase = join(root, 'worktrees')
    const dbPath = join(root, 'swarm.db')

    await git(root, ['init', repoDir])
    await writeFile(join(repoDir, 'app.txt'), 'v1\n', 'utf8')
    await git(repoDir, ['add', 'app.txt'])
    await git(repoDir, ['commit', '-m', 'init'])

    const storage = new SwarmStorage(dbPath)
    const permissionBroker = new PermissionBroker()
    const worktreeManager = new WorktreeManager({ defaultBaseDir: wtBase })
    storage.saveHarness(makeHarness('opencode', 'acp-stdio'))

    const events: SwarmWsEvent[] = []
    let capturedDecision: unknown

    const driver: HarnessDriver = {
      transport: 'acp-stdio',
      probe: async (cfg) => makeProbe(cfg.id, true),
      openSession: async (req) => ({
        sessionId: 'ext-perm-1',
        harnessId: req.config.id,
        cwd: req.cwd,
        configOptions: () => [],
        prompt: async (): Promise<PromptTurnResult> => {
          // Edit file inside worker's isolated git worktree
          await writeFile(join(req.cwd, 'app.txt'), 'v1\nv2-by-worker\n', 'utf8')
          capturedDecision = await req.onPermissionRequest?.({
            requestId: 'raw-1',
            harnessId: req.config.id,
            sessionId: 'ext-perm-1',
            title: 'bash: npm test',
            toolKind: 'execute',
            options: [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
            ],
            createdAt: new Date().toISOString(),
          })
          return { stopReason: 'end_turn', text: '@coordinator [done] updated app.txt' }
        },
        steer: async () => {},
        cancel: async () => {},
        setConfigOption: async () => [],
        close: async () => {},
      }),
      dispose: async () => {},
    }

    const registry = new HarnessRegistry({ storage, drivers: [driver] })
    const orchestrator = new SwarmOrchestrator({
      storage,
      registry,
      worktreeManager,
      permissionBroker,
      onEvent: (ev) => events.push(ev),
    })

    const swarm = await orchestrator.startSwarm({
      sessionId: 'sess-perm-1',
      goal: 'Test permissions and worktree diff',
      cwd: repoDir,
      spawnParticipants: false,
    })

    const worker = await orchestrator.spawnWorker(swarm.id, {
      name: 'builder',
      role: 'Builder',
      harnessId: 'opencode',
      brief: 'Modify app.txt and run tests',
      worktreePolicy: 'branch',
      permissionPolicy: 'auto-safe',
    })

    expect(worker.isWorktree).toBe(true)
    expect(worker.worktreeBranch).toContain('builder')

    // Wait for permission request to pause worker in 'waiting_permission'
    await waitFor(() => (orchestrator.getSwarm(swarm.id)?.pendingPermissions.length ?? 0) === 1)
    const pausedSnap = orchestrator.getSwarm(swarm.id)!
    const pendingReq = pausedSnap.pendingPermissions[0]!
    expect(pausedSnap.workers[0]?.state).toBe('waiting_permission')
    expect(pausedSnap.workers[0]?.pendingPermissionCount).toBe(1)

    // Resolve permission -> worker finishes turn
    expect(
      orchestrator.resolvePermission(pendingReq.requestId, { outcome: 'selected', optionId: 'allow_once' }),
    ).toBe(true)

    await waitFor(() => orchestrator.getSwarm(swarm.id)?.workers[0]?.state === 'waiting')
    expect(capturedDecision).toEqual({ outcome: 'selected', optionId: 'allow_once' })
    expect(events.some((e) => e.type === 'swarm.permission.requested')).toBe(true)
    expect(events.some((e) => e.type === 'swarm.permission.resolved')).toBe(true)

    // Verify git diff captured from worker's isolated worktree
    const diff = await orchestrator.diffWorker(swarm.id, worker.id)
    expect(diff.diff).toContain('+v2-by-worker')
    expect(diff.worktreePath).toBe(worker.cwd)

    // Verify cold SQLite reload recovery hydrates swarm & board messages and marks active workers 'stopped'
    storage.close()
    const storage2 = new SwarmStorage(dbPath)
    const orchestrator2 = new SwarmOrchestrator({
      storage: storage2,
      registry: new HarnessRegistry({ storage: storage2, drivers: [driver] }),
      worktreeManager,
      permissionBroker: new PermissionBroker(),
    })
    const recovered = orchestrator2.getSwarm(swarm.id)
    expect(recovered).not.toBeNull()
    expect(recovered?.status).toBe('stopped')
    expect(recovered?.workers[0]?.state).toBe('stopped')
    expect(orchestrator2.listBoardMessages(swarm.id).some((m) => m.isDone)).toBe(true)

    // Kill worker with worktree cleanup removes worktree directory
    await orchestrator2.killWorker(swarm.id, worker.id, true)
    expect(orchestrator2.getSwarm(swarm.id)?.workers[0]?.state).toBe('killed')
    expect(existsSync(worker.cwd)).toBe(false)

    await orchestrator2.dispose()
    storage2.close()
  })

  it('prevents spawn-vs-stop resurrection, buffers @mentions while spawning, routes ACP steer through queue, and stops prior swarm on restart', async () => {
    const storage = new SwarmStorage(':memory:')
    const permissionBroker = new PermissionBroker()
    const worktreeManager = new WorktreeManager()
    storage.saveHarness(makeHarness('opencode', 'acp-stdio'))

    let releaseSpawn!: () => void
    const lateCloseSpy = vi.fn(async () => {})
    const latePromptSpy = vi.fn(async () => ({ stopReason: 'end_turn' as const, text: '' }))
    const acpSteerSpy = vi.fn(async () => {})
    const bufferedPrompts: string[] = []
    let spawnCount = 0

    const driver: HarnessDriver = {
      transport: 'acp-stdio',
      probe: async (cfg) => makeProbe(cfg.id, true),
      openSession: async (req) => {
        spawnCount += 1
        const idx = spawnCount
        if (idx === 1) {
          // Hold spawn 1 open until stopSwarm() fires
          await new Promise<void>((resolve) => {
            releaseSpawn = resolve
          })
          return {
            sessionId: 'late-1',
            harnessId: req.config.id,
            cwd: req.cwd,
            configOptions: () => [],
            prompt: latePromptSpy,
            steer: acpSteerSpy,
            cancel: async () => {},
            setConfigOption: async () => [],
            close: lateCloseSpy,
          }
        }
        if (idx === 2) {
          // Hold spawn 2 briefly so a @mention arrives while state === 'spawning'
          await new Promise<void>((resolve) => {
            releaseSpawn = resolve
          })
          return {
            sessionId: 'buffered-2',
            harnessId: req.config.id,
            cwd: req.cwd,
            configOptions: () => [],
            prompt: async (text) => {
              bufferedPrompts.push(text)
              return { stopReason: 'end_turn', text: '' }
            },
            steer: acpSteerSpy,
            cancel: async () => {},
            setConfigOption: async () => [],
            close: async () => {},
          }
        }
        return {
          sessionId: `sess-${idx}`,
          harnessId: req.config.id,
          cwd: req.cwd,
          configOptions: () => [],
          prompt: async () => ({ stopReason: 'end_turn', text: '' }),
          steer: acpSteerSpy,
          cancel: async () => {},
          setConfigOption: async () => [],
          close: async () => {},
        }
      },
      dispose: async () => {},
    }

    const registry = new HarnessRegistry({ storage, drivers: [driver] })
    const orchestrator = new SwarmOrchestrator({
      storage,
      registry,
      worktreeManager,
      permissionBroker,
    })

    try {
      // 1. Spawn-vs-stop resurrection guard
      const s1 = await orchestrator.startSwarm({
        sessionId: 'sess-race',
        goal: 'Test spawn vs stop',
        cwd: process.cwd(),
        spawnParticipants: false,
      })
      const spawnPromise = orchestrator.spawnWorker(s1.id, {
        name: 'racer',
        role: 'Racer',
        harnessId: 'opencode',
        brief: 'Should never run after stop',
        worktreePolicy: 'inherit',
      })
      await waitFor(() => orchestrator.getSwarm(s1.id)?.workers[0]?.state === 'spawning')
      await orchestrator.stopSwarm(s1.id)
      releaseSpawn()
      const finalRacer = await spawnPromise
      expect(finalRacer.state).toBe('stopped')
      expect(lateCloseSpy).toHaveBeenCalledTimes(1)
      expect(latePromptSpy).not.toHaveBeenCalled()

      // 2. Spawning-state @mention buffering + ACP steer routing
      const s2 = await orchestrator.startSwarm({
        sessionId: 'sess-race',
        goal: 'Test buffered mentions & ACP steer',
        cwd: process.cwd(),
        spawnParticipants: false,
      })
      const spawn2Promise = orchestrator.spawnWorker(s2.id, {
        name: 'buffer-worker',
        role: 'Worker',
        harnessId: 'opencode',
        brief: 'Initial brief',
        worktreePolicy: 'inherit',
      })
      await waitFor(() => orchestrator.getSwarm(s2.id)?.workers[0]?.state === 'spawning')
      // Post @mention while worker is STILL spawning!
      orchestrator.postBoardMessage({
        swarmId: s2.id,
        sender: 'coordinator',
        text: '@buffer-worker urgent addendum while spawning',
      })
      releaseSpawn()
      const w2 = await spawn2Promise
      await waitFor(() => bufferedPrompts.length === 2)
      expect(bufferedPrompts[0]).toContain('Initial brief')
      expect(bufferedPrompts[1]).toContain('urgent addendum while spawning')

      // ACP steer routes through serialized prompt queue (never fire-and-forget handle.steer)
      await waitFor(() => orchestrator.getSwarm(s2.id)?.workers[0]?.state === 'waiting')
      await orchestrator.steerWorker(s2.id, w2.id, 'Followup via ACP queue', 'steer')
      await waitFor(() => bufferedPrompts.length === 3)
      expect(bufferedPrompts[2]).toBe('Followup via ACP queue')
      expect(acpSteerSpy).not.toHaveBeenCalled()

      // 3. Starting another Swarm on the SAME sessionId automatically stops s2
      const s3 = await orchestrator.startSwarm({
        sessionId: 'sess-race',
        goal: 'Superseding swarm',
        cwd: process.cwd(),
        spawnParticipants: false,
      })
      expect(orchestrator.getSwarm(s2.id)?.status).toBe('stopped')
      expect(s3.status).toBe('running')
    } finally {
      await orchestrator.dispose()
      storage.close()
    }
  })

  it('aggregates per-worker and swarm TokenUsage without double-counting, persists across restart, and populates getOverview() token totals', async () => {
    // Pure mergeTokenUsage check: sums billed tokens, replaces context window
    const merged = mergeTokenUsage(
      { inputTokens: 100, outputTokens: 20, cachedReadTokens: 50, totalTokens: 170, contextUsed: 1200, contextSize: 200_000 },
      { inputTokens: 200, outputTokens: 30, thoughtTokens: 10, totalTokens: 230, contextUsed: 3400, contextSize: 200_000 },
    )
    expect(merged).toEqual({
      inputTokens: 300,
      outputTokens: 50,
      thoughtTokens: 10,
      cachedReadTokens: 50,
      totalTokens: 400,
      contextUsed: 3400,
      contextSize: 200_000,
    })

    const dir = await makeTempDir('dsh-swarm-tokens-')
    const dbPath = join(dir, 'swarm.db')
    const storage = new SwarmStorage(dbPath)
    const permissionBroker = new PermissionBroker()
    const worktreeManager = new WorktreeManager()
    storage.saveHarness(makeHarness('opencode', 'acp-stdio'))
    storage.saveHarness(makeHarness('pi', 'pi-rpc'))
    storage.saveHarness(makeHarness('agy', 'acp-stdio'))

    const makeUsageDriver = (transport: HarnessConfig['transport']): HarnessDriver => ({
      transport,
      probe: async (cfg) => makeProbe(cfg.id, transport === 'acp-stdio'),
      openSession: async (req) => ({
        sessionId: `${req.config.id}-tok-1`,
        harnessId: req.config.id,
        cwd: req.cwd,
        configOptions: () => [],
        prompt: async (): Promise<PromptTurnResult> => {
          const ts = Date.now()
          if (req.config.id === 'opencode') {
            // Emits BOTH live usage_update (with billed+context) AND PromptTurnResult.usage -> must NOT double-count!
            req.onEvent?.({
              type: 'usage_update',
              usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, contextUsed: 1500, contextSize: 200_000 },
              timestamp: ts,
            })
            return {
              stopReason: 'end_turn',
              text: '',
              usage: {
                inputTokens: 1000,
                outputTokens: 200,
                cachedReadTokens: 300,
                totalTokens: 1500,
                contextUsed: 1500,
                contextSize: 200_000,
              },
            }
          }
          if (req.config.id === 'pi') {
            return {
              stopReason: 'end_turn',
              text: '',
              usage: { inputTokens: 400, outputTokens: 100, thoughtTokens: 40, totalTokens: 500 },
            }
          }
          // agy reports context occupancy ONLY (no billed totalTokens)
          req.onEvent?.({
            type: 'usage_update',
            usage: { contextUsed: 8000, contextSize: 128_000 },
            timestamp: ts,
          })
          return {
            stopReason: 'end_turn',
            text: '',
            usage: { contextUsed: 8000, contextSize: 128_000 },
          }
        },
        steer: async () => {},
        cancel: async () => {},
        setConfigOption: async () => [],
        close: async () => {},
      }),
      dispose: async () => {},
    })

    const registry = new HarnessRegistry({
      storage,
      drivers: [makeUsageDriver('acp-stdio'), makeUsageDriver('pi-rpc')],
    })
    const orchestrator = new SwarmOrchestrator({
      storage,
      registry,
      worktreeManager,
      permissionBroker,
    })

    const swarm = await orchestrator.startSwarm({
      sessionId: 'sess-tok-1',
      title: 'Token Swarm',
      goal: 'Track tokens',
      cwd: process.cwd(),
      spawnParticipants: false,
    })

    const wOc = await orchestrator.spawnWorker(swarm.id, {
      name: 'oc-worker',
      role: 'Coder',
      harnessId: 'opencode',
      brief: 'Turn 1',
      worktreePolicy: 'inherit',
    })
    await orchestrator.spawnWorker(swarm.id, {
      name: 'pi-worker',
      role: 'Tester',
      harnessId: 'pi',
      brief: 'Turn 1',
      worktreePolicy: 'inherit',
    })
    await orchestrator.spawnWorker(swarm.id, {
      name: 'agy-worker',
      role: 'ContextOnly',
      harnessId: 'agy',
      brief: 'Turn 1',
      worktreePolicy: 'inherit',
    })

    await waitFor(() => {
      const snap = orchestrator.getSwarm(swarm.id)
      return Boolean(snap && snap.workers.length === 3 && snap.workers.every((w) => w.state === 'waiting'))
    })

    // Run a 2nd turn on opencode to confirm cumulative summing across turns
    await orchestrator.steerWorker(swarm.id, wOc.id, 'Turn 2', 'follow_up')
    await waitFor(() => orchestrator.getSwarm(swarm.id)?.workers.find((w) => w.id === wOc.id)?.turnCount === 2)
    await waitFor(() => orchestrator.getSwarm(swarm.id)?.workers.find((w) => w.id === wOc.id)?.state === 'waiting')

    const snap = orchestrator.getSwarm(swarm.id)!
    const ocSnap = snap.workers.find((w) => w.name === 'oc-worker')!
    const piSnap = snap.workers.find((w) => w.name === 'pi-worker')!
    const agySnap = snap.workers.find((w) => w.name === 'agy-worker')!

    // 2 turns of opencode: 2 * 1500 = 3000 (not double-counted by usage_update!)
    expect(ocSnap.usage).toEqual({
      inputTokens: 2000,
      outputTokens: 400,
      cachedReadTokens: 600,
      totalTokens: 3000,
      contextUsed: 1500,
      contextSize: 200_000,
    })
    expect(piSnap.usage).toEqual({
      inputTokens: 400,
      outputTokens: 100,
      thoughtTokens: 40,
      totalTokens: 500,
    })
    // Context-only worker keeps contextUsed/contextSize without fabricating totalTokens
    expect(agySnap.usage).toEqual({ contextUsed: 8000, contextSize: 128_000 })

    // Swarm aggregate sums billed counters only (omits contextUsed/contextSize)
    expect(snap.usage).toEqual({
      inputTokens: 2400,
      outputTokens: 500,
      thoughtTokens: 40,
      cachedReadTokens: 600,
      totalTokens: 3500,
    })

    const overview = orchestrator.getOverview()
    expect(overview.totals.totalTokens).toBe(3500)
    expect(overview.totals.tokensByHarness).toEqual({ opencode: 3000, pi: 500 })
    expect(overview.entries[0]?.totalTokens).toBe(3500)

    await orchestrator.dispose()
    storage.close()

    // Reload from SQLite and verify persisted usage hydrates intact!
    const storage2 = new SwarmStorage(dbPath)
    const orchestrator2 = new SwarmOrchestrator({
      storage: storage2,
      registry: new HarnessRegistry({ storage: storage2, drivers: [] }),
      worktreeManager,
      permissionBroker: new PermissionBroker(),
    })
    const hydrated = orchestrator2.getSwarm(swarm.id)!
    expect(hydrated.usage?.totalTokens).toBe(3500)
    expect(orchestrator2.getOverview().totals.tokensByHarness).toEqual({ opencode: 3000, pi: 500 })

    await orchestrator2.dispose()
    storage2.close()
  })
})

describe('CoordinatorToolsBridge & Super-Agent Router Integration', () => {
  it('attaches 8 Coordinator tools on super-agent sessions, 4 board tools on worker sessions, and auto-ensures Swarm via ExternalHarnessAgent', async () => {
    const storage = new SwarmStorage(':memory:')
    storage.saveHarness(makeHarness('dsh-native', 'dsh-native'))
    storage.saveHarness(makeHarness('opencode', 'acp-stdio'))
    const permissionBroker = new PermissionBroker()
    const worktreeManager = new WorktreeManager()

    const registry = new HarnessRegistry({
      storage,
      drivers: [
        {
          transport: 'acp-stdio',
          probe: async (cfg) => makeProbe(cfg.id, true),
          openSession: async (req) => ({
            sessionId: 'ext-1',
            harnessId: req.config.id,
            cwd: req.cwd,
            configOptions: () => [],
            prompt: async () => ({ stopReason: 'end_turn', text: 'ok' }),
            steer: async () => {},
            cancel: async () => {},
            setConfigOption: async () => [],
            close: async () => {},
          }),
          dispose: async () => {},
        },
      ],
    })

    const orchestrator = new SwarmOrchestrator({
      storage,
      registry,
      worktreeManager,
      permissionBroker,
    })

    const registeredTools: string[] = []
    const registeredSections: Array<{ name: string; text: string }> = []
    const createdListeners: Array<(payload: { agent: Agent }) => void> = []

    const mockRootCtx = {
      on: (event: string, cb: (payload: { agent: Agent }) => void) => {
        if (event === 'agent/created') createdListeners.push(cb)
        return () => {}
      },
      get: () => undefined,
    }

    const bridge = new CoordinatorToolsBridge({
      ctx: mockRootCtx as never,
      orchestrator,
      storage,
      registry,
    })
    bridge.install()

    storage.saveSessionConfig('sess-super-1', {
      mode: 'super-agent',
      coordinatorHarnessId: 'dsh-native',
      participants: [
        { id: 'p1', harnessId: 'opencode', roleName: 'coder', count: 1, worktreePolicy: 'branch' },
      ],
    })

    const nativeFollowup = vi.fn()
    const mockAgent = {
      id: SessionId('sess-super-1'),
      options: {},
      session: {
        id: SessionId('sess-super-1'),
        header: { version: 4, id: SessionId('sess-super-1'), createdAt: Date.now(), isSeeded: false, cwd: process.cwd() },
        snapshotEvents: () => [],
        append: (type: string, data: unknown) => ({ type, seq: SessionSeq(0), time: Date.now(), data }),
      },
      status: 'idle',
      ctx: {
        get: (key: string) => {
          if (key === 'tools') {
            return {
              register: (tool: { name: string }) => {
                registeredTools.push(tool.name)
                return () => {}
              },
            }
          }
          if (key === 'systemPrompt') {
            return {
              section: (sec: { name: string; text: string | (() => string) }) => {
                registeredSections.push({
                  name: sec.name,
                  text: typeof sec.text === 'function' ? sec.text() : sec.text,
                })
                return () => {}
              },
            }
          }
          return undefined
        },
        effect: () => () => {},
        emit: () => {},
      },
      inbox: { nextTurn: [], nextStep: [] },
      model: { current: () => undefined, select: () => {} },
      send: () => {},
      followup: nativeFollowup,
      steer: () => {},
      inject: () => {},
      cancel: () => {},
      whenIdle: async () => {},
      runMaintenance: async <T>(task: (signal: AbortSignal) => Promise<T>) => task(new AbortController().signal),
    } as unknown as Agent

    const rootAgents = {
      turnBoundaryOf: () => ({ openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 0 }),
      withInitiator: <T>(_a: Agent, fn: () => T) => fn(),
    } as unknown as AgentRegistry

    const wrapped = new ExternalHarnessAgent(mockAgent, rootAgents, {
      storage,
      registry,
      orchestrator,
      syncCoordinatorTools: (agent) => bridge.syncAgent(agent),
    })

    // Coordinator tools & prompt section attached immediately
    expect(registeredTools.sort()).toEqual([
      'swarm_interrupt',
      'swarm_kill',
      'swarm_post',
      'swarm_read_board',
      'swarm_spawn',
      'swarm_status',
      'swarm_steer',
      'swarm_update_plan',
    ])
    expect(registeredSections[0]?.name).toBe('dsh-swarm:coordinator')
    expect(registeredSections[0]?.text).toContain('opencode')

    // Sending a prompt delegates to native AgentLoop AND auto-ensures a SwarmSnapshot
    wrapped.followup(
      createUserMessage({ content: [{ type: 'text', text: 'Coordinate refactoring' }], source: { kind: 'user' } }),
    )
    expect(nativeFollowup).toHaveBeenCalledTimes(1)
    await waitFor(() => orchestrator.getSwarmBySession('sess-super-1') !== null)
    expect(orchestrator.getSwarmBySession('sess-super-1')?.goal).toBe('Coordinate refactoring')

    bridge.dispose()
    await orchestrator.dispose()
    storage.close()
  })
})
