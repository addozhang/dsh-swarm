import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type {
  Agent,
  AgentFactory,
  AgentHandle,
  AgentRegistry,
  AssistantStreamFrame,
  ModelSelection,
} from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { PermissionBroker } from '../../src/core/harness/permissions.ts'
import type { HarnessRegistry } from '../../src/core/harness/registry.ts'
import type {
  HarnessConfig,
  HarnessSessionHandle,
  NormalizedAgentEvent,
  OpenSessionRequest,
  PermissionDecision,
  PermissionRequest,
  PromptTurnResult,
} from '../../src/core/harness/types.ts'
import { SWARM_SCHEMA_VERSION, SwarmStorage } from '../../src/core/storage/db.ts'
import {
  EXTERNAL_SESSION_RECORD_TYPE,
  ExternalHarnessAgent,
  SwarmAgentRouter,
} from '../../src/host/dsh-bridge/agent-router.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

function makeSampleHarness(id = 'opencode'): HarnessConfig {
  return {
    id,
    name: 'OpenCode',
    enabled: true,
    transport: 'acp-stdio',
    command: 'opencode',
    args: ['acp'],
    env: [],
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'inherit',
    injectBoardMcp: true,
    maxConcurrency: 2,
    idleTtlMs: 300_000,
    updatedAt: '2026-12-19T12:00:00.000Z',
  }
}

interface FakeSessionHarness {
  readonly session: Session
  readonly events: Array<{ type: string; seq: number; data: unknown; surfaceOp?: unknown; ignorable?: true }>
  readonly appendPluginRecord: (session: Session, type: string, data: unknown) => void
}

function createFakeSession(id: string, cwd = '/tmp/project', initialEvents: FakeSessionHarness['events'] = []): FakeSessionHarness {
  const events: FakeSessionHarness['events'] = [...initialEvents]
  const session = {
    id: SessionId(id),
    header: {
      version: 4 as const,
      id: SessionId(id),
      createdAt: Date.now(),
      isSeeded: false,
      cwd,
    },
    get seq() {
      return events.length
    },
    snapshotEvents() {
      return events as unknown as readonly SessionEvent[]
    },
    requestHeader() {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i]?.type === 'request/header') {
          return (events[i]?.data as { header?: unknown })?.header
        }
      }
      return undefined
    },
    requestContext() {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i]?.type === 'request/context') {
          return events[i]?.data
        }
      }
      return undefined
    },
    append(type: string, data: unknown, opts?: { surfaceOp?: unknown }) {
      const ev = {
        type,
        seq: SessionSeq(events.length),
        time: Date.now(),
        data,
        ...(opts?.surfaceOp !== undefined ? { surfaceOp: opts.surfaceOp } : {}),
      }
      events.push(ev)
      return ev
    },
  } as unknown as Session

  const appendPluginRecord = (_s: Session, type: string, data: unknown): void => {
    events.push({
      type,
      seq: events.length,
      data,
      ignorable: true,
    })
  }

  return { session, events, appendPluginRecord }
}

interface FakeAgentEnv {
  readonly rootCtx: Context
  readonly rootAgents: AgentRegistry
  readonly emittedStatuses: Array<{ agent: Agent; status: string }>
  readonly emittedFrames: AssistantStreamFrame[]
  readonly approvalSpy: ReturnType<typeof vi.fn>
  readonly nativeFollowup: ReturnType<typeof vi.fn>
  readonly nativeSteer: ReturnType<typeof vi.fn>
  readonly nativeCancel: ReturnType<typeof vi.fn>
  readonly getRegisteredFactory: () => AgentFactory | undefined
  readonly createNativeAgent: (session: Session) => Agent
}

function createFakeAgentEnv(approvalOutcome: string = 'allowed-once'): FakeAgentEnv {
  let registeredFactory: AgentFactory | undefined
  const store = new Map<string, Agent>()
  const emittedStatuses: Array<{ agent: Agent; status: string }> = []
  const emittedFrames: AssistantStreamFrame[] = []
  const approvalSpy = vi.fn(async (_req: unknown) => approvalOutcome)
  const nativeFollowup = vi.fn()
  const nativeSteer = vi.fn()
  const nativeCancel = vi.fn()

  const rootAgents = {
    get: (id: string) => store.get(String(id)),
    setFactory: (factory: AgentFactory) => {
      if (registeredFactory !== undefined) throw new Error('an agent factory is already registered')
      registeredFactory = factory
      return () => {
        if (registeredFactory === factory) registeredFactory = undefined
      }
    },
    enter: (agent: Agent) => {
      store.set(String(agent.id), agent)
      return () => {
        store.delete(String(agent.id))
      }
    },
    announce: async () => {},
    withInitiator: <T>(_agent: Agent, op: () => T): T => op(),
    turnBoundaryOf: (session: Session) => {
      // oxlint-disable-next-line typescript/no-deprecated
      const evs = session.snapshotEvents() as unknown as Array<{ type: string; data?: { turn?: number } }>
      let lastTurn = 0
      for (const e of evs) {
        if (e.type === 'turn/start' && typeof e.data?.turn === 'number') {
          lastTurn = Math.max(lastTurn, e.data.turn)
        }
      }
      return { openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: null, lastTurn }
    },
  } as unknown as AgentRegistry

  const disposers: Array<() => unknown> = []
  const agentCtx = {
    emit: (event: string, payload: unknown) => {
      if (event === 'agent/status') {
        emittedStatuses.push(payload as { agent: Agent; status: string })
      } else if (event === 'agent/assistant-stream') {
        emittedFrames.push((payload as { frame: AssistantStreamFrame }).frame)
      }
    },
    waterfall: async (event: string, req: unknown, next: () => Promise<unknown>) => {
      if (event === 'approval/request') {
        return approvalSpy(req)
      }
      return next()
    },
  } as unknown as Context

  const rootCtx = {
    agents: rootAgents,
    effect: (fn: () => (() => unknown) | void) => {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return () => {}
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as Context

  const createNativeAgent = (session: Session): Agent => {
    let selectedModel: ModelSelection | undefined = {
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }
    let recordedSelection: ModelSelection | undefined
    return {
      id: session.id,
      options: {},
      session,
      status: 'idle',
      ctx: agentCtx,
      inbox: {
        nextTurn: [],
        nextStep: [],
        clear: () => {},
        append: () => {},
        prepend: () => {},
        replace: () => false,
        remove: () => false,
        splice: () => [],
      },
      model: {
        current: () => selectedModel,
        select: (sel: Readonly<ModelSelection>) => {
          selectedModel = { ...sel }
          if (
            recordedSelection === undefined
            || recordedSelection.provider !== sel.provider
            || recordedSelection.model !== sel.model
            || recordedSelection.reasoningEffort !== sel.reasoningEffort
          ) {
            recordedSelection = { ...sel }
            session.append('model/selection', {
              provider: sel.provider,
              model: sel.model,
              ...(sel.reasoningEffort !== undefined ? { reasoningEffort: sel.reasoningEffort } : {}),
            })
          }
        },
      },
      send: (msg, target) => {
        if (target === 'next-step') nativeSteer(msg)
        else nativeFollowup(msg)
      },
      followup: nativeFollowup,
      steer: nativeSteer,
      inject: () => {},
      cancel: nativeCancel,
      whenIdle: async () => {},
      runMaintenance: <T>(task: (signal: AbortSignal) => Promise<T>) => task(new AbortController().signal),
    }
  }

  return {
    rootCtx,
    rootAgents,
    emittedStatuses,
    emittedFrames,
    approvalSpy,
    nativeFollowup,
    nativeSteer,
    nativeCancel,
    getRegisteredFactory: () => registeredFactory,
    createNativeAgent,
  }
}

describe('SwarmStorage v1 -> v2 migration (session_configs)', () => {
  it('migrates an existing v1 database to v2 and supports session_configs CRUD', async () => {
    const dir = await makeTempDir('dsh-swarm-v1-to-v2-')
    const dbPath = join(dir, 'swarm.db')

    // Create a genuine v1 database (without session_configs table)
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE harnesses (id TEXT PRIMARY KEY, config_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE probe_cache (harness_id TEXT PRIMARY KEY, result_json TEXT NOT NULL, probed_at TEXT NOT NULL);
      CREATE TABLE team_presets (id TEXT PRIMARY KEY, preset_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE swarms (id TEXT PRIMARY KEY, session_id TEXT, title TEXT NOT NULL, goal TEXT NOT NULL, status TEXT NOT NULL, config_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE swarm_workers (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, harness_id TEXT NOT NULL, external_session_id TEXT, role TEXT NOT NULL, state TEXT NOT NULL, worktree_path TEXT, meta_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE board_messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, swarm_id TEXT NOT NULL, sender TEXT NOT NULL, mentions_json TEXT NOT NULL, text TEXT NOT NULL, artifacts_json TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO schema_version (version, applied_at) VALUES (1, '2026-12-19T12:00:00.000Z');
      INSERT INTO harnesses (id, config_json, updated_at) VALUES ('opencode', '${JSON.stringify(makeSampleHarness('opencode'))}', '2026-12-19T12:00:00.000Z');
    `)
    raw.close()

    const storage = new SwarmStorage(dbPath)
    try {
      expect(storage.getSchemaVersion()).toBe(SWARM_SCHEMA_VERSION)
      expect(SWARM_SCHEMA_VERSION).toBe(2)
      // Existing v1 row survived migration
      expect(storage.getHarness('opencode')?.name).toBe('OpenCode')

      // New v2 session_configs CRUD
      expect(storage.getSessionConfig('sess-1')).toBeNull()
      storage.saveSessionConfig('sess-1', {
        mode: 'single',
        harnessId: 'opencode',
        modelId: 'anthropic/claude-sonnet-4',
        permissionPolicy: 'auto-safe',
      })
      const saved = storage.getSessionConfig('sess-1')
      expect(saved?.mode).toBe('single')
      expect(saved?.harnessId).toBe('opencode')
      expect(saved?.modelId).toBe('anthropic/claude-sonnet-4')
      expect(typeof saved?.updatedAt).toBe('number')

      expect(storage.deleteSessionConfig('sess-1')).toBe(true)
      expect(storage.deleteSessionConfig('sess-1')).toBe(false)
      expect(storage.getSessionConfig('sess-1')).toBeNull()
    } finally {
      storage.close()
    }
  })
})

describe('SwarmAgentRouter & ExternalHarnessAgent', () => {
  it('passes native sessions directly through to the captured AgentLoop factory', async () => {
    const storage = new SwarmStorage(':memory:')
    const env = createFakeAgentEnv()
    const fakeSession = createFakeSession('sess-native')
    const nativeAgent = env.createNativeAgent(fakeSession.session)
    const nativeDispose = vi.fn(async () => {})

    const router = new SwarmAgentRouter(
      env.rootCtx,
      {
        storage,
        registry: { openSession: vi.fn() } as unknown as HarnessRegistry,
        appendRecord: fakeSession.appendPluginRecord,
      },
      async (_ctx, shimAgents) => {
        const fakeNativeFactory: AgentFactory = {
          createAgent: async () => {
            const detach = shimAgents.enter(nativeAgent)
            await shimAgents.announce(nativeAgent, 'startup')
            return {
              agent: nativeAgent,
              dispose: async () => {
                detach()
                await nativeDispose()
              },
            }
          },
          resume: async () => ({ agent: nativeAgent, dispose: nativeDispose }),
          createFromData: async () => ({ agent: nativeAgent, dispose: nativeDispose }),
        }
        shimAgents.setFactory(fakeNativeFactory)
        return undefined
      },
    )

    await router.start()
    const factory = env.getRegisteredFactory()
    expect(factory).toBeDefined()

    const handle = await factory!.createAgent(env.rootCtx, { sessionId: SessionId('sess-native') })
    expect(handle.agent).toBeInstanceOf(ExternalHarnessAgent)
    expect(env.rootAgents.get(SessionId('sess-native'))).toBe(handle.agent)

    const userMsg = createUserMessage({ content: [{ type: 'text', text: 'hello native' }], source: { kind: 'user' } })
    handle.agent.followup(userMsg)
    expect(env.nativeFollowup).toHaveBeenCalledWith(userMsg)

    await handle.dispose()
    expect(nativeDispose).toHaveBeenCalledTimes(1)
    storage.close()
  })

  it('routes external single-harness sessions with V4 events, live stream frames, multi-turn reuse, permissions, model.select, and cold resume', async () => {
    const storage = new SwarmStorage(':memory:')
    storage.saveHarness(makeSampleHarness('opencode'))
    const env = createFakeAgentEnv('allowed-once')
    const fakeSession = createFakeSession('sess-ext-1', '/tmp/workspace')
    const nativeAgent = env.createNativeAgent(fakeSession.session)

    let capturedRequest: OpenSessionRequest | undefined
    const setConfigOptionSpy = vi.fn(async () => [])
    const cancelSpy = vi.fn(async () => {})
    const closeSpy = vi.fn(async () => {})
    let turnNumber = 0

    const openSessionSpy = vi.fn(async (_harnessId: string, req: Omit<OpenSessionRequest, 'config' | 'env'>) => {
      capturedRequest = { ...req, config: makeSampleHarness('opencode') }
      const handle: HarnessSessionHandle = {
        sessionId: 'acp-ext-session-42',
        harnessId: 'opencode',
        cwd: req.cwd,
        configOptions: () => [],
        prompt: async (text: string): Promise<PromptTurnResult> => {
          turnNumber += 1
          const ts = new Date().toISOString()
          req.onEvent?.({ type: 'thought_chunk', text: `thinking ${turnNumber}`, timestamp: ts })
          if (turnNumber === 1) {
            // Test permission bridge: 'read' auto-allowed, 'execute' goes through approval/request
            const readDecision = await req.onPermissionRequest?.({
              requestId: 'perm-read',
              harnessId: 'opencode',
              sessionId: 'acp-ext-session-42',
              title: 'read_file',
              toolKind: 'read',
              options: [
                { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'deny-1', name: 'Reject', kind: 'reject_once' },
              ],
              createdAt: ts,
            })
            expect(readDecision).toEqual({ outcome: 'selected', optionId: 'allow-1' })
            expect(env.approvalSpy).not.toHaveBeenCalled()

            const execDecision = await req.onPermissionRequest?.({
              requestId: 'perm-exec',
              harnessId: 'opencode',
              sessionId: 'acp-ext-session-42',
              toolCallId: 'tc-1',
              title: 'bash',
              toolKind: 'execute',
              options: [
                { optionId: 'allow-exec', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'deny-exec', name: 'Reject', kind: 'reject_once' },
              ],
              createdAt: ts,
            })
            expect(env.approvalSpy).toHaveBeenCalledTimes(1)
            expect(execDecision).toEqual({ outcome: 'selected', optionId: 'allow-exec' })

            req.onEvent?.({
              type: 'tool_call',
              toolCallId: 'tc-1',
              title: 'bash',
              kind: 'execute',
              status: 'in_progress',
              rawInput: { command: 'ls' },
              timestamp: ts,
            })
            req.onEvent?.({
              type: 'tool_call_update',
              toolCallId: 'tc-1',
              status: 'completed',
              rawOutput: 'README.md',
              timestamp: ts,
            })
          }
          req.onEvent?.({ type: 'message_chunk', text: `reply:${text}`, timestamp: ts })
          return { stopReason: 'end_turn', text: `reply:${text}` }
        },
        steer: async () => {},
        cancel: cancelSpy,
        setConfigOption: setConfigOptionSpy,
        close: closeSpy,
      }
      return handle
    })

    const ensureSyntheticModelSpy = vi.fn()
    const router = new SwarmAgentRouter(
      env.rootCtx,
      {
        storage,
        registry: { openSession: openSessionSpy } as unknown as HarnessRegistry,
        permissionBroker: new PermissionBroker(),
        ensureSyntheticModel: ensureSyntheticModelSpy,
        appendRecord: fakeSession.appendPluginRecord,
      },
      async (_ctx, shimAgents) => {
        const fakeNativeFactory: AgentFactory = {
          createAgent: async () => {
            const detach = shimAgents.enter(nativeAgent)
            return { agent: nativeAgent, dispose: async () => { detach() } }
          },
          resume: async () => {
            const detach = shimAgents.enter(nativeAgent)
            return { agent: nativeAgent, dispose: async () => { detach() } }
          },
          createFromData: async () => ({ agent: nativeAgent, dispose: async () => {} }),
        }
        shimAgents.setFactory(fakeNativeFactory)
        return undefined
      },
    )

    await router.start()
    const factory = env.getRegisteredFactory()!
    // Create blank session BEFORE user selects OpenCode in Hero!
    const handle = await factory.createAgent(env.rootCtx, { sessionId: SessionId('sess-ext-1') })

    // User switches session to OpenCode in EmptyHero
    storage.saveSessionConfig('sess-ext-1', {
      mode: 'single',
      harnessId: 'opencode',
      modelId: 'anthropic/claude-sonnet-4',
      effortId: 'high',
      permissionPolicy: 'auto-safe',
    })

    // Turn 1
    handle.agent.followup(
      createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } }),
    )
    await handle.agent.whenIdle()

    expect(env.nativeFollowup).not.toHaveBeenCalled()
    expect(openSessionSpy).toHaveBeenCalledTimes(1)
    expect(capturedRequest?.modelId).toBe('anthropic/claude-sonnet-4')
    expect(capturedRequest?.effortId).toBe('high')

    // Verify exact V4 durable event sequence matching native AgentLoop:
    // `model/selection` synced, `step/start` precedes protected `system/message` head + `user/message`,
    // `request/header` & `request/context` logged!
    const eventTypes = fakeSession.events.map((e) => e.type)
    expect(eventTypes).toEqual([
      'model/selection',
      'turn/start',
      'step/start',
      'system/message',
      'user/message',
      EXTERNAL_SESSION_RECORD_TYPE,
      'request/header',
      'request/context',
      'tool/call',
      'tool/result',
      'assistant/message',
      'step/end',
      'turn/end',
    ])
    const sysHeadEv = fakeSession.events.find((e) => e.type === 'system/message')
    expect(sysHeadEv?.surfaceOp).toBe('append')
    expect((sysHeadEv?.data as { message: { role: string; content: unknown[]; source: { kind: string } } }).message).toMatchObject({
      role: 'system',
      content: [],
      source: { kind: 'system-prompt' },
    })
    const modelSelEv = fakeSession.events.find((e) => e.type === 'model/selection')
    expect(modelSelEv?.data).toEqual({
      provider: 'harness:opencode',
      model: 'anthropic/claude-sonnet-4',
    })
    const reqHeaderEv = fakeSession.events.find((e) => e.type === 'request/header')
    expect(reqHeaderEv?.data).toEqual({
      header: {
        config: {
          provider: 'harness:opencode',
          model: 'anthropic/claude-sonnet-4',
        },
      },
      reason: 'initial',
    })
    const reqCtxEv = fakeSession.events.find((e) => e.type === 'request/context')
    expect(reqCtxEv?.data).toEqual({
      provider: 'harness:opencode',
      model: 'anthropic/claude-sonnet-4',
    })
    const assistantEv = fakeSession.events.find((e) => e.type === 'assistant/message')
    expect(assistantEv?.surfaceOp).toBe('append')
    expect((assistantEv?.data as { message: { source: { provider: string; model: string } } }).message.source).toEqual({
      kind: 'model',
      provider: 'harness:opencode',
      model: 'anthropic/claude-sonnet-4',
    })
    const bindingEv = fakeSession.events.find((e) => e.type === EXTERNAL_SESSION_RECORD_TYPE)
    expect(bindingEv?.ignorable).toBe(true)
    expect((bindingEv?.data as { externalSessionId: string }).externalSessionId).toBe('acp-ext-session-42')
    expect(ensureSyntheticModelSpy).toHaveBeenCalledWith('opencode', 'anthropic/claude-sonnet-4')

    // Verify live streaming frames + status transitions
    expect(env.emittedStatuses.map((s) => s.status)).toEqual(['running', 'idle'])
    expect(env.emittedFrames.some((f) => f.type === 'start')).toBe(true)
    expect(env.emittedFrames.some((f) => f.type === 'chunk' && f.chunk.type === 'reasoning-delta')).toBe(true)
    expect(env.emittedFrames.some((f) => f.type === 'chunk' && f.chunk.type === 'text-delta')).toBe(true)
    expect(env.emittedFrames.some((f) => f.type === 'end' && f.outcome.kind === 'committed')).toBe(true)

    // Turn 2 reuses the SAME warm handle, still streams, and emits consistent step/start -> user/message -> assistant/message -> step/end -> turn/end
    const framesBeforeTurn2 = env.emittedFrames.length
    const eventsBeforeTurn2 = fakeSession.events.length
    handle.agent.followup(
      createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } }),
    )
    await handle.agent.whenIdle()
    expect(openSessionSpy).toHaveBeenCalledTimes(1) // Reused warm handle!
    expect(env.emittedFrames.slice(framesBeforeTurn2).some((f) => f.type === 'chunk' && f.chunk.type === 'text-delta')).toBe(true)
    expect(fakeSession.events.slice(eventsBeforeTurn2).map((e) => e.type)).toEqual([
      'turn/start',
      'step/start',
      'user/message',
      'assistant/message',
      'step/end',
      'turn/end',
    ])

    // model.select forwards to handle.setConfigOption, persists to storage, and ensures synthetic catalog entry
    handle.agent.model.select({
      provider: 'harness:opencode',
      model: 'openai/gpt-5',
      reasoningEffort: brandString<ReasoningEffortId>('medium'),
    })
    expect(ensureSyntheticModelSpy).toHaveBeenCalledWith('opencode', 'openai/gpt-5')
    expect(setConfigOptionSpy).toHaveBeenCalledWith('model', 'openai/gpt-5')
    expect(setConfigOptionSpy).toHaveBeenCalledWith('thought_level', 'medium')
    expect(storage.getSessionConfig('sess-ext-1')?.modelId).toBe('openai/gpt-5')
    expect(storage.getSessionConfig('sess-ext-1')?.effortId).toBe('medium')

    await handle.dispose()
    expect(closeSpy).toHaveBeenCalledTimes(1)

    // Cold resume on a fresh ExternalHarnessAgent immediately syncs model/selection and reads plugin:dsh-swarm/external-session!
    const resumedNative = env.createNativeAgent(fakeSession.session)
    const resumedAgent = new ExternalHarnessAgent(resumedNative, env.rootAgents, {
      storage,
      registry: { openSession: openSessionSpy } as unknown as HarnessRegistry,
      ensureSyntheticModel: ensureSyntheticModelSpy,
      appendRecord: fakeSession.appendPluginRecord,
    })
    expect(resumedAgent.model.current()).toEqual({
      provider: 'harness:opencode',
      model: 'openai/gpt-5',
    })
    const eventsBeforeResumeTurn = fakeSession.events.length
    resumedAgent.followup(
      createUserMessage({ content: [{ type: 'text', text: 'after reload' }], source: { kind: 'user' } }),
    )
    await resumedAgent.whenIdle()
    expect(openSessionSpy).toHaveBeenCalledTimes(2)
    expect(capturedRequest?.resumeExternalSessionId).toBe('acp-ext-session-42')
    const resumedHeader = fakeSession.events.slice(eventsBeforeResumeTurn).find((e) => e.type === 'request/header')
    expect(resumedHeader?.data).toEqual({
      header: {
        config: {
          provider: 'harness:opencode',
          model: 'openai/gpt-5',
        },
      },
      reason: 'resume',
    })
    await resumedAgent.closeExternal()

    storage.close()
  })

  it('initializes model/selection on create/resume, promotes live handle models, and records exact usage', async () => {
    const storage = new SwarmStorage(':memory:')
    storage.saveHarness(makeSampleHarness('pi'))
    storage.saveSessionConfig('sess-pi-sync', {
      mode: 'single',
      harnessId: 'pi',
    })

    const env = createFakeAgentEnv()
    const fakeSession = createFakeSession('sess-pi-sync', '/tmp/project')
    const nativeAgent = env.createNativeAgent(fakeSession.session)
    const ensureSyntheticModelSpy = vi.fn()
    const setConfigOptionSpy = vi.fn(async () => [])

    const openSessionSpy = vi.fn(async () => ({
      sessionId: 'pi-live-1',
      harnessId: 'pi',
      cwd: '/tmp/project',
      configOptions: () => [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select' as const,
          currentValue: 'anthropic/claude-sonnet-4-5',
          options: [
            { value: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking',
          category: 'thought_level',
          type: 'select' as const,
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
      prompt: async (): Promise<PromptTurnResult> => ({
        stopReason: 'end_turn',
        text: 'PI_OK',
        usage: {
          inputTokens: 120,
          outputTokens: 30,
          cachedReadTokens: 40,
          cachedWriteTokens: 10,
          thoughtTokens: 12,
          totalTokens: 200,
        },
      }),
      steer: async () => {},
      cancel: async () => {},
      setConfigOption: setConfigOptionSpy,
      close: async () => {},
    }))

    // Construction immediately emits model/selection for unprobed Pi (`harness:pi` / `default`)
    const agent = new ExternalHarnessAgent(nativeAgent, env.rootAgents, {
      storage,
      registry: { openSession: openSessionSpy } as unknown as HarnessRegistry,
      ensureSyntheticModel: ensureSyntheticModelSpy,
      appendRecord: fakeSession.appendPluginRecord,
    })

    expect(agent.model.current()).toEqual({ provider: 'harness:pi', model: 'default' })
    expect(ensureSyntheticModelSpy).toHaveBeenCalledWith('pi', 'default')
    expect(fakeSession.events.map((e) => e.type)).toEqual(['model/selection'])
    expect(fakeSession.events[0]?.data).toEqual({ provider: 'harness:pi', model: 'default' })

    // Selecting 'default' must NOT overwrite session_configs.modelId or call setConfigOption('model', 'default')
    agent.model.select({ provider: 'harness:pi', model: 'default' })
    expect(storage.getSessionConfig('sess-pi-sync')?.modelId).toBeUndefined()
    expect(setConfigOptionSpy).not.toHaveBeenCalled()

    // Selecting a native provider must NOT corrupt external harness session_configs.modelId
    agent.model.select({ provider: 'deepseek-official', model: 'deepseek-chat' })
    expect(storage.getSessionConfig('sess-pi-sync')?.harnessId).toBe('pi')
    expect(storage.getSessionConfig('sess-pi-sync')?.modelId).toBeUndefined()

    // Running Turn 1 discovers the live model/effort from handle.configOptions() and promotes selection + request/header + usage!
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hi pi' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(ensureSyntheticModelSpy).toHaveBeenCalledWith('pi', 'anthropic/claude-sonnet-4-5')
    expect(agent.model.current()).toEqual({
      provider: 'harness:pi',
      model: 'anthropic/claude-sonnet-4-5',
      reasoningEffort: 'high',
    })
    const reqHeader = fakeSession.events.find((e) => e.type === 'request/header')
    expect(reqHeader?.data).toEqual({
      header: {
        config: {
          provider: 'harness:pi',
          model: 'anthropic/claude-sonnet-4-5',
          reasoningEffort: 'high',
        },
      },
      reason: 'initial',
    })
    const assistantEv = fakeSession.events.find((e) => e.type === 'assistant/message')
    expect((assistantEv?.data as { message: { source: unknown }; usage?: unknown }).message.source).toEqual({
      kind: 'model',
      provider: 'harness:pi',
      model: 'anthropic/claude-sonnet-4-5',
    })
    expect((assistantEv?.data as { usage?: unknown }).usage).toEqual({
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 40,
      cacheWriteTokens: 10,
      reasoningTokens: 12,
      totalTokens: 200,
    })

    await agent.closeExternal()
    storage.close()
  })

  it('propagates cancel() to active external handle and logs aborted turn/end', async () => {
    const storage = new SwarmStorage(':memory:')
    storage.saveHarness(makeSampleHarness('agy'))
    storage.saveSessionConfig('sess-cancel', { mode: 'single', harnessId: 'agy' })

    const env = createFakeAgentEnv()
    const fakeSession = createFakeSession('sess-cancel')
    const nativeAgent = env.createNativeAgent(fakeSession.session)

    let releasePrompt!: (res: PromptTurnResult) => void
    const cancelSpy = vi.fn(async () => {
      releasePrompt({ stopReason: 'cancelled', text: 'partial' })
    })

    const openSessionSpy = vi.fn(async () => ({
      sessionId: 'agy-1',
      harnessId: 'agy',
      cwd: '/tmp/project',
      configOptions: () => [],
      prompt: (_text: string, signal?: AbortSignal) =>
        new Promise<PromptTurnResult>((resolve) => {
          releasePrompt = resolve
          signal?.addEventListener('abort', () => resolve({ stopReason: 'cancelled', text: 'partial' }), { once: true })
        }),
      steer: async () => {},
      cancel: cancelSpy,
      setConfigOption: async () => [],
      close: async () => {},
    }))

    const agent = new ExternalHarnessAgent(nativeAgent, env.rootAgents, {
      storage,
      registry: { openSession: openSessionSpy } as unknown as HarnessRegistry,
      appendRecord: fakeSession.appendPluginRecord,
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'long task' }], source: { kind: 'user' } }))
    // Let openSession microtask start
    await new Promise((r) => setTimeout(r, 10))
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()

    expect(cancelSpy).toHaveBeenCalled()
    const turnEndEv = fakeSession.events.find((e) => e.type === 'turn/end')
    expect(turnEndEv?.data).toEqual({
      turn: 1,
      reason: { kind: 'aborted', reason: { kind: 'user' } },
    })

    await agent.closeExternal()
    storage.close()
  })

  it('guards model.select against missing harnesses, queues ACP steer safely, and restores idle on disposed-session append failure', async () => {
    const storage = new SwarmStorage(':memory:')
    storage.saveHarness(makeSampleHarness('opencode'))

    const env = createFakeAgentEnv()
    const fakeSession = createFakeSession('sess-guards')
    const nativeAgent = env.createNativeAgent(fakeSession.session)

    let releaseTurn1!: () => void
    const acpSteerSpy = vi.fn(async () => {})
    const prompts: string[] = []
    const openSessionSpy = vi.fn(async () => ({
      sessionId: 'oc-guard-1',
      harnessId: 'opencode',
      cwd: '/tmp/project',
      configOptions: () => [],
      prompt: async (text: string): Promise<PromptTurnResult> => {
        prompts.push(text)
        if (prompts.length === 1) {
          await new Promise<void>((resolve) => {
            releaseTurn1 = resolve
          })
        }
        return { stopReason: 'end_turn', text: `ok:${text}` }
      },
      steer: acpSteerSpy,
      cancel: async () => {},
      setConfigOption: async () => [],
      close: async () => {},
    }))

    const agent = new ExternalHarnessAgent(nativeAgent, env.rootAgents, {
      storage,
      registry: { openSession: openSessionSpy } as unknown as HarnessRegistry,
      appendRecord: fakeSession.appendPluginRecord,
    })

    // Selecting a non-existent harness:<id> must NOT persist a bogus session_configs entry (`!== undefined` check)
    agent.model.select({ provider: 'harness:does-not-exist', model: 'phantom' })
    expect(storage.getSessionConfig('sess-guards')).toBeNull()

    // Now configure real opencode and verify mid-turn ACP steer queues cleanly instead of calling handle.steer()
    storage.saveSessionConfig('sess-guards', { mode: 'single', harnessId: 'opencode' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn-1' }], source: { kind: 'user' } }))
    await new Promise((r) => setTimeout(r, 10))
    agent.steer(createUserMessage({ content: [{ type: 'text', text: 'turn-2-steer' }], source: { kind: 'user' } }))
    releaseTurn1()
    await agent.whenIdle()

    expect(acpSteerSpy).not.toHaveBeenCalled()
    expect(prompts).toEqual(['turn-1', 'turn-2-steer'])
    expect(fakeSession.events.filter((e) => e.type === 'turn/end')).toHaveLength(2)

    // Verify finally block still emits 'idle' even if session.append throws on step/end
    const origAppend = fakeSession.session.append
    ;(fakeSession.session as { append: unknown }).append = (type: string, data: unknown, opts?: unknown) => {
      if (type === 'step/end') throw new Error('session disposed')
      return (origAppend as unknown as (t: string, d: unknown, o?: unknown) => unknown)(type, data, opts)
    }
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn-3' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(agent.status).toBe('idle')
    expect(env.emittedStatuses.at(-1)?.status).toBe('idle')

    await agent.closeExternal()
    storage.close()
  })

  it('captures real AgentLoop under a real Cordis Context/Service without tracker bypass', async () => {
    const storage = new SwarmStorage(':memory:')
    let rootFactory: AgentFactory | undefined

    class RealStyleAgentsService extends Service {
      constructor(ctx: Context) {
        super(ctx, 'agents')
      }
      setFactory(factory: AgentFactory) {
        if (rootFactory !== undefined) throw new Error('an agent factory is already registered')
        rootFactory = factory
        return () => {
          if (rootFactory === factory) rootFactory = undefined
        }
      }
    }

    const root = new Context()
    const agentsFork = root.plugin(RealStyleAgentsService)
    await agentsFork.await()
    for (const svc of ['sessions', 'llm', 'tools', 'systemPrompt', 'sessionProjections', 'sessionData']) {
      root.provide(svc as never, {
        register: async () => ({ readerFor: () => ({}) }),
        variable: () => {},
      } as never)
    }

    let routerStarted = false
    const routerFork = root.plugin({
      name: 'test-real-router',
      inject: ['agents', 'sessions', 'llm', 'tools', 'systemPrompt', 'sessionProjections', 'sessionData'] as const,
      async apply(ctx: Context) {
        const router = new SwarmAgentRouter(ctx, {
          storage,
          registry: { openSession: vi.fn() } as unknown as HarnessRegistry,
        })
        await router.start()
        routerStarted = true
      },
    })
    await routerFork.await()

    expect(routerStarted).toBe(true)
    expect(rootFactory).toBeDefined()
    // Calling createAgent must NOT throw "native AgentLoop factory is not initialized"
    // (it reaches the real captured AgentLoop factory, which only fails on our minimal mock sessionData)
    await expect(
      rootFactory!.createAgent(root, { sessionId: SessionId('smoke-1') }),
    ).rejects.not.toThrow(/native AgentLoop factory is not initialized/)

    await routerFork.dispose()
    storage.close()
  })
})
