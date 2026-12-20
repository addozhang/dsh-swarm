import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  HarnessConfig,
  HarnessProbeResult,
  NormalizedAgentEvent,
  TeamPreset,
} from '../../src/core/harness/types.ts'
import { SWARM_SCHEMA_VERSION, SwarmStorage } from '../../src/core/storage/db.ts'
import { WorktreeManager } from '../../src/core/swarm/worktree.ts'
import { DshNativeDriver } from '../../src/host/dsh-bridge/dsh-native-driver.ts'

const execFileAsync = promisify(execFile)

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

function sampleHarness(id = 'agy'): HarnessConfig {
  return {
    id,
    name: `Harness ${id}`,
    description: 'Test harness',
    presetId: id,
    builtIn: true,
    enabled: true,
    transport: 'acp-stdio',
    command: id,
    args: ['acp'],
    env: [{ key: 'API_KEY', credentialRef: 'DSH_SWARM_TEST_KEY' }],
    defaultModel: 'gemini-2.5-pro',
    defaultEffort: 'high',
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'branch',
    injectBoardMcp: true,
    maxConcurrency: 2,
    idleTtlMs: 300_000,
    updatedAt: '2026-12-19T12:00:00.000Z',
  }
}

function sampleProbe(harnessId = 'agy'): HarnessProbeResult {
  return {
    harnessId,
    status: 'ready',
    probedAt: '2026-12-19T12:01:00.000Z',
    binaryPath: `/usr/local/bin/${harnessId}`,
    version: '1.5.25',
    agentName: 'Antigravity',
    protocolVersion: 1,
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
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-2.5-pro',
        options: [{ value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
      },
    ],
    latencyMs: 42,
  }
}

function sampleTeamPreset(id = 'review-squad'): TeamPreset {
  return {
    id,
    name: 'Code Review Squad',
    description: 'Lead + 2 reviewers',
    coordinatorHarnessId: 'dsh-native',
    participants: [
      {
        id: 'p1',
        harnessId: 'agy',
        roleName: 'reviewer',
        count: 1,
        permissionPolicy: 'auto-safe',
        worktreePolicy: 'inherit',
      },
    ],
    updatedAt: '2026-12-19T12:02:00.000Z',
  }
}

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('SwarmStorage (node:sqlite)', () => {
  it('supports full CRUD in :memory: for harnesses, probes, presets, swarms, workers, and board', () => {
    const storage = new SwarmStorage(':memory:')
    try {
      expect(storage.getSchemaVersion()).toBe(SWARM_SCHEMA_VERSION)

      // Harnesses
      const agy = sampleHarness('agy')
      const omp = sampleHarness('omp')
      storage.saveHarness(omp)
      storage.saveHarness(agy)
      expect(storage.listHarnesses().map((h) => h.id)).toEqual(['agy', 'omp'])
      expect(storage.getHarness('agy')).toEqual(agy)
      expect(storage.getHarness('missing')).toBeUndefined()

      // Probe cache
      const probe = sampleProbe('agy')
      storage.saveProbeCache(probe)
      expect(storage.getProbeCache('agy')).toEqual(probe)
      expect(storage.listProbeCaches()).toEqual([probe])

      // Delete harness also cleans its probe cache
      expect(storage.deleteHarness('agy')).toBe(true)
      expect(storage.deleteHarness('agy')).toBe(false)
      expect(storage.getHarness('agy')).toBeUndefined()
      expect(storage.getProbeCache('agy')).toBeUndefined()

      // Team presets
      const preset = sampleTeamPreset('review-squad')
      storage.saveTeamPreset(preset)
      expect(storage.getTeamPreset('review-squad')).toEqual(preset)
      expect(storage.listTeamPresets()).toEqual([preset])
      expect(storage.deleteTeamPreset('review-squad')).toBe(true)
      expect(storage.listTeamPresets()).toEqual([])

      // M3 tables: swarms, workers, board messages
      storage.saveSwarm({
        id: 'swarm-1',
        sessionId: 'sess-1',
        title: 'Build M1',
        goal: 'Ship multi-harness hub',
        status: 'running',
        config: { maxWorkers: 4 },
        createdAt: '2026-12-19T12:00:00.000Z',
        updatedAt: '2026-12-19T12:00:00.000Z',
      })
      expect(storage.getSwarm('swarm-1')?.title).toBe('Build M1')
      expect(storage.listSwarms()).toHaveLength(1)

      storage.saveWorker({
        id: 'worker-1',
        swarmId: 'swarm-1',
        harnessId: 'omp',
        externalSessionId: 'ext-99',
        role: 'coder',
        state: 'working',
        worktreePath: '/tmp/wt/worker-1',
        meta: { model: 'claude-sonnet' },
        updatedAt: '2026-12-19T12:03:00.000Z',
      })
      expect(storage.listWorkers('swarm-1')).toHaveLength(1)

      const m1 = storage.appendBoardMessage({
        swarmId: 'swarm-1',
        sender: 'coordinator',
        mentions: ['@coder'],
        text: 'Please implement storage',
        artifacts: [],
      })
      const m2 = storage.appendBoardMessage({
        swarmId: 'swarm-1',
        sender: 'coder',
        mentions: ['@coordinator'],
        text: '[done] storage ready',
        artifacts: [{ path: 'src/core/storage/db.ts' }],
      })
      expect(m2.seq).toBeGreaterThan(m1.seq)
      expect(storage.listBoardMessages('swarm-1', 0)).toHaveLength(2)
      expect(storage.listBoardMessages('swarm-1', m1.seq)).toEqual([m2])
    } finally {
      storage.close()
      storage.close() // idempotent
    }

    expect(() => storage.listHarnesses()).toThrow(/closed/i)
  })

  it('persists data across file reopen', async () => {
    const dir = await makeTempDir('dsh-swarm-db-')
    const dbPath = join(dir, 'nested', 'swarm.db')

    const s1 = new SwarmStorage(dbPath)
    s1.saveHarness(sampleHarness('opencode'))
    s1.saveProbeCache(sampleProbe('opencode'))
    s1.saveTeamPreset(sampleTeamPreset('default-team'))
    s1.close()

    const s2 = new SwarmStorage(dbPath)
    try {
      expect(s2.getSchemaVersion()).toBe(SWARM_SCHEMA_VERSION)
      expect(s2.getHarness('opencode')?.name).toBe('Harness opencode')
      expect(s2.getProbeCache('opencode')?.status).toBe('ready')
      expect(s2.getTeamPreset('default-team')?.name).toBe('Code Review Squad')
    } finally {
      s2.close()
    }
  })

  it('skips corrupt JSON rows defensively without crashing reads and tracks getMaxBoardSeq / listLatestBoardMessages', async () => {
    const dir = await makeTempDir('dsh-swarm-corrupt-')
    const dbPath = join(dir, 'swarm.db')

    const s1 = new SwarmStorage(dbPath)
    s1.saveHarness(sampleHarness('valid'))
    s1.saveSwarm({
      id: 'sw-ok',
      title: 'Valid',
      goal: 'Goal',
      status: 'running',
      config: {},
      createdAt: '2026-12-19T12:00:00.000Z',
      updatedAt: '2026-12-19T12:00:00.000Z',
    })
    for (let i = 1; i <= 5; i += 1) {
      s1.appendBoardMessage({ swarmId: 'sw-ok', sender: 'user', mentions: [], text: `msg-${i}`, artifacts: [] })
    }
    s1.close()

    // Inject corrupt JSON rows directly into SQLite
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      INSERT INTO harnesses (id, config_json, updated_at) VALUES ('corrupt-h', '{broken json', '2026-12-19T12:00:00.000Z');
      INSERT INTO swarms (id, session_id, title, goal, status, config_json, created_at, updated_at)
        VALUES ('sw-bad', NULL, 'Bad', 'Bad', 'running', '{broken', '2026-12-19T12:00:00.000Z', '2026-12-19T12:00:00.000Z');
      INSERT INTO board_messages (swarm_id, sender, mentions_json, text, artifacts_json, created_at)
        VALUES ('sw-ok', 'user', '{bad', 'corrupt', '[]', '2026-12-19T12:00:00.000Z');
    `)
    raw.close()

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const s2 = new SwarmStorage(dbPath)
    try {
      expect(s2.listHarnesses().map((h) => h.id)).toEqual(['valid'])
      expect(s2.listSwarms().map((s) => s.id)).toEqual(['sw-ok'])
      expect(s2.getMaxBoardSeq('sw-ok')).toBe(6)
      const latest2 = s2.listLatestBoardMessages('sw-ok', 3)
      // seq 6 is corrupt and skipped; newest valid messages preserved in ascending order
      expect(latest2.map((m) => m.text)).toEqual(['msg-4', 'msg-5'])
    } finally {
      s2.close()
      warnSpy.mockRestore()
    }
  })
})

describe('WorktreeManager', () => {
  it('gracefully degrades to inherit for non-git directories', async () => {
    const dir = await makeTempDir('dsh-swarm-nongit-')
    const manager = new WorktreeManager({ defaultBaseDir: join(dir, 'worktrees') })

    const inspection = await manager.inspectWorkspace(dir)
    expect(inspection.isGitRepo).toBe(false)
    expect(inspection.isDirty).toBe(false)

    const prepared = await manager.prepareWorkspace({
      swarmId: 's1',
      workerId: 'w1',
      sourceCwd: dir,
      policy: 'branch',
    })
    expect(prepared.requestedPolicy).toBe('branch')
    expect(prepared.effectivePolicy).toBe('inherit')
    expect(prepared.isWorktree).toBe(false)
    expect(prepared.cwd).toBe(inspection.cwd)
    expect(prepared.degradedReason).toMatch(/not a Git repository/i)
  })

  it('gracefully degrades to inherit for an unborn git repo with zero commits', async () => {
    const dir = await makeTempDir('dsh-swarm-unborn-')
    await git(dir, ['init'])
    const manager = new WorktreeManager({ defaultBaseDir: join(dir, 'wt-base') })

    const prepared = await manager.prepareWorkspace({
      swarmId: 's1',
      workerId: 'w1',
      sourceCwd: dir,
      policy: 'share',
    })
    expect(prepared.effectivePolicy).toBe('inherit')
    expect(prepared.isWorktree).toBe(false)
    expect(prepared.degradedReason).toMatch(/no commits/i)
  })

  it('creates, diffs, and cleans up branch and share worktrees in a real git repo and warns on dirty trees', async () => {
    const root = await makeTempDir('dsh-swarm-git-')
    const repoDir = join(root, 'repo')
    const baseDir = join(root, 'worktrees')
    await mkdtemp(join(root, 'tmp-'))
    await git(root, ['init', repoDir])
    await writeFile(join(repoDir, 'README.md'), 'hello\n', 'utf8')
    await git(repoDir, ['add', 'README.md'])
    await git(repoDir, ['commit', '-m', 'initial commit'])

    const manager = new WorktreeManager({ defaultBaseDir: baseDir })
    const cleanInspection = await manager.inspectWorkspace(repoDir)
    expect(cleanInspection.isGitRepo).toBe(true)
    expect(cleanInspection.isDirty).toBe(false)
    expect(cleanInspection.headSha).toMatch(/^[0-9a-f]{40}$/)

    // Branch worktree on clean repo
    const branched = await manager.prepareWorkspace({
      swarmId: 'Swarm 01',
      workerId: 'Coder A',
      sourceCwd: repoDir,
      policy: 'branch',
    })
    expect(branched.effectivePolicy).toBe('branch')
    expect(branched.isWorktree).toBe(true)
    expect(branched.branchName).toBe('swarm/swarm-01/coder-a')
    expect(branched.warning).toBeUndefined()
    expect(existsSync(join(branched.cwd, 'README.md'))).toBe(true)

    // Edit file in worktree and verify diffWorktree
    await writeFile(join(branched.cwd, 'README.md'), 'hello\nworld\n', 'utf8')
    const diff = await manager.diffWorktree(branched.cwd)
    expect(diff.hasChanges).toBe(true)
    expect(diff.statusShort).toContain('README.md')
    expect(diff.patch).toContain('+world')

    // Cleanup branch worktree
    const cleanedBranch = await manager.cleanupWorktree(
      branched.repoRoot!,
      branched.cwd,
      branched.branchName,
    )
    expect(cleanedBranch.removed).toBe(true)
    expect(cleanedBranch.branchDeleted).toBe(true)
    expect(existsSync(branched.cwd)).toBe(false)

    // Dirty source working tree -> warns without discarding user changes
    await writeFile(join(repoDir, 'README.md'), 'user uncommitted edit\n', 'utf8')
    const dirtyInspection = await manager.inspectWorkspace(repoDir)
    expect(dirtyInspection.isDirty).toBe(true)
    expect(dirtyInspection.dirtySummary).toContain('README.md')

    const shared = await manager.prepareWorkspace({
      swarmId: 's2',
      workerId: 'w-share',
      sourceCwd: repoDir,
      policy: 'share',
    })
    expect(shared.effectivePolicy).toBe('share')
    expect(shared.isWorktree).toBe(true)
    expect(shared.branchName).toBeUndefined()
    expect(shared.warning).toMatch(/uncommitted/i)
    // User's uncommitted edit in source repo must remain intact!
    expect(await readFile(join(repoDir, 'README.md'), 'utf8')).toBe('user uncommitted edit\n')

    const cleanedShare = await manager.cleanupWorktree(shared.repoRoot!, shared.cwd)
    expect(cleanedShare.removed).toBe(true)
    expect(existsSync(shared.cwd)).toBe(false)
  })

  it('rejects Git option injection in branchName/baseRef and refuses fallback rm outside baseDir', async () => {
    const root = await makeTempDir('dsh-swarm-wt-sec-')
    const repoDir = join(root, 'repo')
    const baseDir = join(root, 'worktrees')
    const victimDir = join(root, 'victim-dir')
    await git(root, ['init', repoDir])
    await writeFile(join(repoDir, 'f.txt'), 'a\n', 'utf8')
    await git(repoDir, ['add', 'f.txt'])
    await git(repoDir, ['commit', '-m', 'init'])
    await mkdtemp(join(root, 'sentinel-'))
    await writeFile(join(root, 'keep.txt'), 'safe', 'utf8')
    await execFileAsync('mkdir', ['-p', victimDir])

    const manager = new WorktreeManager({ defaultBaseDir: baseDir })

    // Reject leading `-` option injection and `..` traversal in ref names
    await expect(
      manager.prepareWorkspace({
        swarmId: 's1',
        workerId: 'w1',
        sourceCwd: repoDir,
        policy: 'branch',
        branchName: '--upload-pack=evil',
      }),
    ).rejects.toThrow(/invalid branchName/i)

    await expect(
      manager.prepareWorkspace({
        swarmId: 's1',
        workerId: 'w1',
        sourceCwd: repoDir,
        policy: 'branch',
        baseRef: '-HEAD',
      }),
    ).rejects.toThrow(/invalid baseRef/i)

    // cleanupWorktree must REFUSE fallback rm -rf on any directory outside defaultBaseDir!
    const res = await manager.cleanupWorktree(repoDir, victimDir, '--force-flag')
    expect(res.removed).toBe(false)
    expect(res.branchDeleted).toBe(false)
    expect(res.warning).toMatch(/outside worktree baseDir/i)
    expect(res.warning).toMatch(/invalid branchName/i)
    expect(existsSync(victimDir)).toBe(true)
  })
})

describe('DshNativeDriver', () => {
  it('probes native DSH capabilities and models from ctx.llm and drives a session', async () => {
    const streamListeners: Array<(payload: unknown) => void> = []
    const sessionListeners: Array<(session: unknown, event: unknown) => void> = []
    let currentModel: { provider: string; model: string; reasoningEffort?: string } | undefined = {
      provider: 'deepseek-official',
      model: 'deepseek-reasoner',
    }
    const fakeSession = { id: 'sess-native-1' }
    const followup = vi.fn(() => {
      for (const listener of sessionListeners) {
        listener(fakeSession, { type: 'turn/start', data: { turn: 1 } })
      }
      for (const listener of streamListeners) {
        listener({
          agent: fakeAgent,
          frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'hello from dsh' } },
        })
      }
      for (const listener of sessionListeners) {
        listener(fakeSession, {
          type: 'assistant/message',
          data: {
            message: { content: [{ type: 'text', text: 'hello from dsh' }] },
            usage: {
              inputTokens: 250,
              outputTokens: 60,
              cacheReadTokens: 100,
              reasoningTokens: 20,
              totalTokens: 410,
            },
          },
        })
        listener(fakeSession, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      }
    })
    const steer = vi.fn()
    const cancel = vi.fn()
    const fakeAgent = {
      id: 'sess-native-1',
      session: fakeSession,
      model: {
        current: () => currentModel,
        select: (sel: { provider: string; model: string; reasoningEffort?: string }) => {
          currentModel = sel
        },
      },
      ctx: {
        on: (event: string, cb: (...args: unknown[]) => void) => {
          if (event === 'agent/assistant-stream') streamListeners.push(cb)
          if (event === 'session/event') sessionListeners.push(cb)
          return () => {}
        },
      },
      followup,
      steer,
      cancel,
      whenIdle: async () => {},
    }

    const mockCtx = {
      get: (key: string) => {
        if (key === 'sessionController') {
          return {
            create: async () => ({ sessionId: 'sess-native-1' }),
            resolveAgent: async () => ({ agent: fakeAgent }),
          }
        }
        if (key === 'llm') {
          return {
            listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
            listModels: async () => [
              {
                provider: 'deepseek-official',
                id: 'deepseek-reasoner',
                name: 'DeepSeek Reasoner',
              },
            ],
            resolveModelInfo: async () => ({
              provider: 'deepseek-official',
              id: 'deepseek-reasoner',
              name: 'DeepSeek Reasoner',
              reasoning: { efforts: [{ id: 'high', name: 'High' }] },
            }),
          }
        }
        return undefined
      },
    }

    const driver = new DshNativeDriver(mockCtx as never)
    const config: HarnessConfig = { ...sampleHarness('dsh-native'), transport: 'dsh-native' }

    const probe = await driver.probe(config)
    expect(probe.status).toBe('ready')
    expect(probe.capabilities.nativeSteer).toBe(true)
    expect(probe.capabilities.inProcess).toBe(true)
    expect(probe.configOptions.some((o) => o.category === 'model')).toBe(true)
    expect(probe.configOptions.some((o) => o.category === 'thought_level')).toBe(true)

    const events: NormalizedAgentEvent[] = []
    const handle = await driver.openSession({
      config,
      cwd: process.cwd(),
      onEvent: (e) => events.push(e),
    })

    const turn = await handle.prompt('ping')
    expect(turn.stopReason).toBe('end_turn')
    expect(turn.text).toBe('hello from dsh')
    expect(turn.usage).toEqual({
      inputTokens: 250,
      outputTokens: 60,
      cachedReadTokens: 100,
      thoughtTokens: 20,
      totalTokens: 410,
    })
    expect(events.some((e) => e.type === 'message_chunk' && e.text === 'hello from dsh')).toBe(true)
    expect(events.some((e) => e.type === 'usage_update' && e.usage.totalTokens === 410)).toBe(true)

    await handle.steer('nudge', 'steer')
    expect(steer).toHaveBeenCalledTimes(1)

    await handle.setConfigOption('thought_level', 'high')
    expect(currentModel?.reasoningEffort).toBe('high')

    await handle.close()
    expect(cancel).toHaveBeenCalledWith({ kind: 'disposed' })
    await driver.dispose()
  })

  it('honors M2 OpenSessionRequest aliases (resumeExternalSessionId, modelId, effortId)', async () => {
    let selectedModel: { provider: string; model: string; reasoningEffort?: string } | undefined
    const createSpy = vi.fn(async () => ({ sessionId: 'sess-created' }))
    const cancelSpy = vi.fn()
    const resolveSpy = vi.fn(async (id: string) => ({
      agent: {
        id,
        session: { id },
        model: {
          current: () => selectedModel,
          select: (sel: { provider: string; model: string; reasoningEffort?: string }) => {
            selectedModel = sel
          },
        },
        ctx: { on: () => () => {} },
        followup: vi.fn(),
        steer: vi.fn(),
        cancel: cancelSpy,
        whenIdle: async () => {},
      },
    }))

    const mockCtx = {
      get: (key: string) => {
        if (key === 'sessionController') {
          return { create: createSpy, resolveAgent: resolveSpy }
        }
        return undefined
      },
    }

    const driver = new DshNativeDriver(mockCtx as never)
    const config: HarnessConfig = {
      ...sampleHarness('dsh-native'),
      transport: 'dsh-native',
      defaultModel: undefined,
      defaultEffort: undefined,
    }

    const handle = await driver.openSession({
      config,
      cwd: process.cwd(),
      resumeExternalSessionId: 'sess-resumed-m2',
      modelId: 'deepseek-official/deepseek-chat',
      effortId: 'medium',
    })

    expect(createSpy).not.toHaveBeenCalled()
    expect(resolveSpy).toHaveBeenCalledWith('sess-resumed-m2')
    expect(handle.sessionId).toBe('sess-resumed-m2')
    expect(selectedModel).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      reasoningEffort: 'medium',
    })

    await handle.close()
    expect(cancelSpy).toHaveBeenCalledWith({ kind: 'disposed' })
    await driver.dispose()
  })

  it('passes default provider/model AgentOptions into agents.create when spawning deterministic Swarm worker without explicit modelId', async () => {
    const createAgentCalls: Array<Record<string, unknown>> = []
    const makeFakeAgent = (sessionId: string) => ({
      id: sessionId,
      session: { id: sessionId },
      model: { current: () => undefined, select: vi.fn() },
      ctx: { on: () => () => {} },
      followup: vi.fn(),
      steer: vi.fn(),
      cancel: vi.fn(),
      whenIdle: async () => {},
    })

    // Case 1: agentDefaultModel has a real native model
    const ctxWithDefault = {
      get: (key: string) => {
        if (key === 'agentDefaultModel') {
          return {
            currentSelection: () => ({
              provider: 'deepseek-official',
              model: 'deepseek-chat',
              reasoningEffort: 'high',
            }),
          }
        }
        if (key === 'agents') {
          return {
            create: async (opts: Record<string, unknown>) => {
              createAgentCalls.push(opts)
              return { agent: makeFakeAgent(String(opts.sessionId)), dispose: async () => {} }
            },
          }
        }
        return undefined
      },
    }

    const driver1 = new DshNativeDriver(ctxWithDefault as never)
    const config: HarnessConfig = {
      ...sampleHarness('dsh-native'),
      transport: 'dsh-native',
      defaultModel: undefined,
      defaultEffort: undefined,
    }
    const h1 = await driver1.openSession({
      config,
      cwd: process.cwd(),
      extraEnv: { DSH_SWARM_NATIVE_SESSION_ID: 'swarm-worker-s1-w1' },
    })
    expect(createAgentCalls[0]).toMatchObject({
      sessionId: 'swarm-worker-s1-w1',
      options: {
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        reasoningEffort: 'high',
      },
    })
    await h1.close()
    await driver1.dispose()

    // Case 2: agentDefaultModel holds a synthetic harness:* route -> skips it and falls back to first non-harness ctx.llm model
    const ctxFallbackLlm = {
      get: (key: string) => {
        if (key === 'agentDefaultModel') {
          return {
            currentSelection: () => ({ provider: 'harness:pi', model: 'default' }),
          }
        }
        if (key === 'llm') {
          return {
            listProviders: () => [
              { id: 'harness:opencode', name: 'OpenCode' },
              { id: 'openai', name: 'OpenAI' },
            ],
            listModels: async (p: string) => (p === 'openai' ? [{ provider: 'openai', id: 'gpt-5', name: 'GPT-5' }] : []),
          }
        }
        if (key === 'agents') {
          return {
            create: async (opts: Record<string, unknown>) => {
              createAgentCalls.push(opts)
              return { agent: makeFakeAgent(String(opts.sessionId)), dispose: async () => {} }
            },
          }
        }
        return undefined
      },
    }

    const driver2 = new DshNativeDriver(ctxFallbackLlm as never)
    const h2 = await driver2.openSession({
      config,
      cwd: process.cwd(),
      extraEnv: { DSH_SWARM_NATIVE_SESSION_ID: 'swarm-worker-s1-w2' },
    })
    expect(createAgentCalls[1]).toMatchObject({
      sessionId: 'swarm-worker-s1-w2',
      options: { provider: 'openai', model: 'gpt-5' },
    })
    await h2.close()
    await driver2.dispose()
  })
})
