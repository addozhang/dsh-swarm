/**
 * Host-side DSH Bridge for Super-Agent Coordinator Tools & In-Process Worker Board Tools.
 *
 * Isolated strictly inside `src/host/dsh-bridge/`:
 * - Hooks `ctx.on('agent/created')` and also provides `syncAgent(agent)` / `syncSessionById(id)`
 *   so blank sessions switched into `mode === 'super-agent'` dynamically receive Coordinator tools
 *   & system prompt guidance before Turn 1.
 * - Registers 8 Coordinator tools (`swarm_status`, `swarm_spawn`, `swarm_post`, `swarm_read_board`,
 *   `swarm_steer`, `swarm_interrupt`, `swarm_kill`, `swarm_update_plan`) on Super-Agent sessions.
 * - Registers 4 direct in-process board tools (`board_read`, `board_post`, `publish_artifact`,
 *   `swarm_status`) on `dsh-native` Swarm Worker sessions.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { HarnessRegistry } from '../../core/harness/registry.ts'
import type {
  PermissionPolicy,
  SessionEngineConfig,
  SwarmThread,
  TeamParticipantConfig,
  WorktreePolicy,
} from '../../core/harness/types.ts'
import type { SwarmStorage } from '../../core/storage/db.ts'
import type { SwarmOrchestrator } from '../../core/swarm/orchestrator.ts'
import { resolveSessionEngineConfig } from './agent-router.ts'

export interface CoordinatorToolsBridgeOptions {
  readonly ctx: Context
  readonly orchestrator: SwarmOrchestrator
  readonly storage: SwarmStorage
  readonly registry: HarnessRegistry
}

interface AttachedAgentTools {
  readonly role: 'coordinator' | 'worker'
  readonly disposers: Array<() => void>
}

function formatJsonResult(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

async function safeToolExecute(fn: () => Promise<unknown> | unknown): Promise<string> {
  try {
    return formatJsonResult(await fn())
  } catch (error: unknown) {
    return formatJsonResult({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

function buildCoordinatorSystemPrompt(
  sessionId: string,
  storage: SwarmStorage,
  registry: HarnessRegistry,
  orchestrator: SwarmOrchestrator,
): string {
  const cfg = storage.getSessionConfig(sessionId)
  const participants: readonly TeamParticipantConfig[] =
    cfg?.participants && cfg.participants.length > 0
      ? cfg.participants
      : cfg?.teamPresetId
        ? (storage.getTeamPreset(cfg.teamPresetId)?.participants ?? [])
        : []

  const availableHarnesses = registry
    .listHarnesses()
    .filter((h) => h.config.enabled)
    .map((h) => `- ${h.config.id} (${h.config.name}, transport=${h.config.transport}, status=${h.status})`)

  const participantLines =
    participants.length > 0
      ? participants.map((p) => {
          const extras = [
            p.model ? `model=${p.model}` : undefined,
            p.effort ? `effort=${p.effort}` : undefined,
            p.worktreePolicy ? `worktree=${p.worktreePolicy}` : undefined,
            p.permissionPolicy ? `approval=${p.permissionPolicy}` : undefined,
          ]
            .filter(Boolean)
            .join(', ')
          return `- role="${p.roleName}" harnessId="${p.harnessId}" count=${p.count}${extras ? ` (${extras})` : ''}${p.rolePrompt ? ` — ${p.rolePrompt}` : ''}`
        })
      : ['- No preset participants pinned; choose appropriate enabled harnesses from the list below.']

  const currentSwarm = orchestrator.getSwarmBySession(sessionId)
  const swarmStateLine = currentSwarm
    ? `Active Swarm ID: ${currentSwarm.id} (status=${currentSwarm.status}, workers=${currentSwarm.workers.length}, boardHead=#${currentSwarm.boardHead}).`
    : 'No Swarm has been started yet; calling `swarm_spawn`, `swarm_update_plan`, or `swarm_status` will automatically initialize one for this session.'

  return [
    '## Super-Agent Swarm Coordinator Mode',
    '',
    'You are acting as the Super-Agent Coordinator orchestrating a multi-harness Swarm over a shared append-only blackboard.',
    swarmStateLine,
    '',
    '### Selected Team Participants',
    ...participantLines,
    '',
    '### Available Enabled Harnesses',
    ...(availableHarnesses.length > 0 ? availableHarnesses : ['- dsh-native (DeepSeek Harness Native)']),
    '',
    '### Coordination Protocol',
    '1. Decompose the user goal into clear, non-overlapping workstreams and publish the plan immediately via `swarm_update_plan`.',
    '2. Spawn specialized workers via `swarm_spawn` with exact `harnessId`, concise ownership `brief`, and appropriate `worktreePolicy` (`branch`/`share` for parallel writers, `inherit` for read-only researchers/verifiers).',
    '3. Coordinate asynchronously via `swarm_post` (address peers with `@worker-name` or `@all`) and inspect progress via `swarm_read_board` and `swarm_status`.',
    '4. Steer stuck workers via `swarm_steer`, stop via `swarm_interrupt`, and clean up finished workers via `swarm_kill` after landing/reviewing their deliverables.',
    '5. When all workstreams report `[done]`, synthesize a concise, verified final deliverable for the user.',
  ].join('\n')
}

/**
 * Attaches Super-Agent Coordinator tools & in-process Worker board tools to DSH `Agent`s.
 */
export class CoordinatorToolsBridge {
  private readonly attached = new Map<string, AttachedAgentTools>()
  private disposeListener: (() => void) | undefined
  private disposed = false

  constructor(private readonly options: CoordinatorToolsBridgeOptions) {}

  /** Subscribe to `agent/created` and synchronize any already-live agents. */
  install(): () => void {
    if (this.disposed) return () => {}
    if (this.disposeListener !== undefined) return () => this.dispose()

    const off = this.options.ctx.on('agent/created', ({ agent }) => {
      this.syncAgent(agent)
      return undefined
    })
    this.disposeListener = off

    const agents = this.options.ctx.get('agents') as AgentRegistry | undefined
    if (agents !== undefined && typeof agents.list === 'function') {
      for (const agent of agents.list()) {
        this.syncAgent(agent)
      }
    }

    return () => {
      this.dispose()
    }
  }

  /** Synchronize tools for a live session by ID (e.g. after `session.config.set`). */
  syncSessionById(sessionId: string): void {
    if (this.disposed) return
    const agents = this.options.ctx.get('agents') as AgentRegistry | undefined
    const agent = agents?.get(sessionId as SessionId)
    if (agent !== undefined) {
      this.syncAgent(agent)
    }
  }

  /** Attach, retain, or detach Coordinator / Worker tools on a specific DSH `Agent`. */
  syncAgent(agent: Agent): void {
    if (this.disposed) return
    const sessionId = String(agent.id)
    const workerBinding = this.options.orchestrator.getWorkerBindingForSession(sessionId)
    const engineCfg = resolveSessionEngineConfig(this.options.storage, sessionId, agent.session)
    const desiredRole: 'coordinator' | 'worker' | null =
      workerBinding !== undefined
        ? 'worker'
        : engineCfg?.mode === 'super-agent'
          ? 'coordinator'
          : null

    const existing = this.attached.get(sessionId)
    if (existing?.role === desiredRole) return

    if (existing !== undefined) {
      this.detach(sessionId)
    }
    if (desiredRole === null) return

    const disposers: Array<() => void> = []
    if (desiredRole === 'worker' && workerBinding !== undefined) {
      this.attachWorkerTools(agent, workerBinding.swarmId, workerBinding.workerName, disposers)
    } else if (desiredRole === 'coordinator') {
      this.attachCoordinatorTools(agent, sessionId, disposers)
    }

    this.attached.set(sessionId, { role: desiredRole, disposers })
    try {
      const disposeEffect = agent.ctx.effect(() => () => {
        this.detach(sessionId)
      }, 'dsh-swarm: coordinator-tools lifecycle')
      if (typeof disposeEffect === 'function') {
        disposers.push(disposeEffect)
      }
    } catch {
      // Non-fatal in minimal unit-test mocks without agent.ctx.effect
    }
  }

  private detach(sessionId: string): void {
    const entry = this.attached.get(sessionId)
    if (!entry) return
    this.attached.delete(sessionId)
    for (const fn of entry.disposers) {
      try {
        fn()
      } catch {
        // Ignore teardown errors
      }
    }
  }

  private async ensureSwarm(agent: Agent, fallbackGoal?: string) {
    const sessionId = String(agent.id)
    const cfg: SessionEngineConfig | undefined =
      resolveSessionEngineConfig(this.options.storage, sessionId, agent.session) ?? undefined
    const cwd = agent.session.header.cwd ?? process.cwd()
    return this.options.orchestrator.ensureSwarmForSession({
      sessionId,
      goal: fallbackGoal?.trim() || 'Super-Agent Swarm Session',
      cwd,
      config: cfg,
      spawnParticipants: false,
    })
  }

  private attachCoordinatorTools(agent: Agent, sessionId: string, disposers: Array<() => void>): void {
    const tools = agent.ctx.get('tools') as Context['tools'] | undefined
    const systemPrompt = agent.ctx.get('systemPrompt') as Context['systemPrompt'] | undefined
    const { orchestrator, storage, registry } = this.options

    if (tools !== undefined && typeof tools.register === 'function') {
      const register = (tool: ReturnType<typeof defineTool>): void => {
        const d = tools.register(tool)
        if (typeof d === 'function') disposers.push(d)
      }

      register(
        defineTool({
          name: 'swarm_status',
          description: 'Return the current Swarm snapshot including threads, worker roster, pending approvals, and board head.',
          parameters: {},
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          execute: async () =>
            safeToolExecute(async () => this.ensureSwarm(agent)),
        }),
      )

      register(
        defineTool({
          name: 'swarm_update_plan',
          description: 'Update the Swarm overview title, goal, and structured workstream threads shown in the Dashboard.',
          parameters: {
            title: { type: 'string', description: 'Short Swarm title for the Dashboard header.' },
            goal: { type: 'string', description: 'High-level objective of the Swarm.' },
            threads: {
              type: 'array',
              description: 'Planned workstream threads.',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  title: { type: 'string', required: true },
                  goal: { type: 'string', required: true },
                  workerNames: { type: 'array', required: true, items: { type: 'string' } },
                  status: { type: 'string', required: true, enum: ['pending', 'in_progress', 'done'] },
                },
              },
            },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          execute: async (args) =>
            safeToolExecute(async () => {
              const swarm = await this.ensureSwarm(agent, args.goal ?? args.title)
              const threads = args.threads as readonly SwarmThread[] | undefined
              return orchestrator.updatePlan(swarm.id, {
                ...(args.title !== undefined ? { title: args.title } : {}),
                ...(args.goal !== undefined ? { goal: args.goal } : {}),
                ...(threads !== undefined ? { threads } : {}),
              })
            }),
        }),
      )

      register(
        defineTool({
          name: 'swarm_spawn',
          description: 'Spawn a specialized worker on a configured harness (e.g. dsh-native, agy, opencode, omp, pi) with an optional Git worktree and initial brief.',
          parameters: {
            name: { type: 'string', required: true, description: 'Short roster name (e.g. coder, reviewer, verifier).' },
            role: { type: 'string', required: true, description: 'Role description for this worker.' },
            harnessId: { type: 'string', required: true, description: 'Target enabled harness ID.' },
            brief: { type: 'string', required: true, description: 'Complete self-contained assignment & done criteria.' },
            worktreePolicy: {
              type: 'string',
              enum: ['inherit', 'share', 'branch'],
              description: 'Workspace isolation policy: inherit (shared dir), share, or branch (dedicated git worktree).',
            },
            permissionPolicy: {
              type: 'string',
              enum: ['ask', 'auto-safe', 'auto-edit', 'yolo'],
              description: 'ACP approval callback policy for ACP harnesses.',
            },
            modelId: { type: 'string', description: 'Optional model override for this worker.' },
            effortId: { type: 'string', description: 'Optional reasoning/thinking effort override.' },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          execute: async (args) =>
            safeToolExecute(async () => {
              const swarm = await this.ensureSwarm(agent, args.brief)
              return orchestrator.spawnWorker(swarm.id, {
                name: args.name,
                role: args.role,
                harnessId: args.harnessId,
                brief: args.brief,
                ...(args.worktreePolicy !== undefined ? { worktreePolicy: args.worktreePolicy as WorktreePolicy } : {}),
                ...(args.permissionPolicy !== undefined
                  ? { permissionPolicy: args.permissionPolicy as PermissionPolicy }
                  : {}),
                ...(args.modelId !== undefined ? { modelId: args.modelId } : {}),
                ...(args.effortId !== undefined ? { effortId: args.effortId } : {}),
              })
            }),
        }),
      )

      register(
        defineTool({
          name: 'swarm_post',
          description: 'Post a message to the shared Swarm board as coordinator. Address workers with `@name` or `@all` to wake them automatically.',
          parameters: {
            text: { type: 'string', required: true, description: 'Message content to post on the board.' },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          execute: async (args) =>
            safeToolExecute(async () => {
              const swarm = await this.ensureSwarm(agent, args.text)
              return orchestrator.postBoardMessage({
                swarmId: swarm.id,
                sender: 'coordinator',
                text: args.text,
              })
            }),
        }),
      )

      register(
        defineTool({
          name: 'swarm_read_board',
          description: 'Read messages from the shared Swarm blackboard, oldest first.',
          parameters: {
            since: { type: 'number', description: 'Return only messages with seq > since (default 0).' },
            limit: { type: 'number', description: 'Maximum messages to return (default 50).' },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          execute: async (args) =>
            safeToolExecute(async () => {
              const swarm = await this.ensureSwarm(agent)
              const messages = orchestrator.listBoardMessages(swarm.id, args.since ?? 0, args.limit ?? 50)
              return { swarmId: swarm.id, head: swarm.boardHead, messages }
            }),
        }),
      )

      register(
        defineTool({
          name: 'swarm_steer',
          description: 'Send a direct steering or follow-up prompt to a worker by worker ID or roster name.',
          parameters: {
            workerId: { type: 'string', required: true, description: 'Target worker ID or roster name.' },
            text: { type: 'string', required: true, description: 'Steering instruction.' },
            mode: {
              type: 'string',
              enum: ['steer', 'follow_up', 'interrupt_and_reprompt'],
              description: 'Delivery mode (default: steer).',
            },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          execute: async (args) =>
            safeToolExecute(async () => {
              const swarm = await this.ensureSwarm(agent)
              await orchestrator.steerWorker(
                swarm.id,
                args.workerId,
                args.text,
                (args.mode as 'steer' | 'follow_up' | 'interrupt_and_reprompt' | undefined) ?? 'steer',
              )
              return { ok: true, workerId: args.workerId }
            }),
        }),
      )

      register(
        defineTool({
          name: 'swarm_interrupt',
          description: 'Interrupt/stop an active worker turn without deleting its worktree.',
          parameters: {
            workerId: { type: 'string', required: true, description: 'Target worker ID or roster name.' },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          execute: async (args) =>
            safeToolExecute(async () => {
              const swarm = await this.ensureSwarm(agent)
              await orchestrator.stopWorker(swarm.id, args.workerId)
              return { ok: true, workerId: args.workerId }
            }),
        }),
      )

      register(
        defineTool({
          name: 'swarm_kill',
          description: 'Permanently terminate a worker and optionally clean up its isolated Git worktree.',
          parameters: {
            workerId: { type: 'string', required: true, description: 'Target worker ID or roster name.' },
            cleanupWorktree: { type: 'boolean', description: 'When true, remove the worker worktree & branch.' },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          execute: async (args) =>
            safeToolExecute(async () => {
              const swarm = await this.ensureSwarm(agent)
              await orchestrator.killWorker(swarm.id, args.workerId, Boolean(args.cleanupWorktree))
              return { ok: true, workerId: args.workerId }
            }),
        }),
      )
    }

    if (systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
      const disposePrompt = systemPrompt.section({
        name: 'dsh-swarm:coordinator',
        order: 260,
        interpolate: false,
        text: () => buildCoordinatorSystemPrompt(sessionId, storage, registry, orchestrator),
      })
      if (typeof disposePrompt === 'function') disposers.push(disposePrompt)
    }
  }

  private attachWorkerTools(
    agent: Agent,
    swarmId: string,
    workerName: string,
    disposers: Array<() => void>,
  ): void {
    const tools = agent.ctx.get('tools') as Context['tools'] | undefined
    const systemPrompt = agent.ctx.get('systemPrompt') as Context['systemPrompt'] | undefined
    const inProcess = this.options.orchestrator.createInProcessBoardTools(swarmId, workerName)

    if (tools !== undefined && typeof tools.register === 'function') {
      const register = (tool: ReturnType<typeof defineTool>): void => {
        const d = tools.register(tool)
        if (typeof d === 'function') disposers.push(d)
      }

      register(
        defineTool({
          name: 'board_read',
          description: 'Read messages from the shared Swarm blackboard, oldest first.',
          parameters: {
            since: { type: 'number', description: 'Return only messages with seq > since.' },
            limit: { type: 'number', description: 'Maximum messages to return.' },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          execute: async (args) =>
            safeToolExecute(() => inProcess.board_read({ since: args.since, limit: args.limit })),
        }),
      )

      register(
        defineTool({
          name: 'board_post',
          description: 'Post a message to the shared Swarm blackboard. Address peers with `@name` or `@all`, and prefix final deliverables with `[done]`.',
          parameters: {
            text: { type: 'string', required: true, description: 'Concise message body.' },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          execute: async (args) => safeToolExecute(() => inProcess.board_post({ text: args.text })),
        }),
      )

      register(
        defineTool({
          name: 'publish_artifact',
          description: 'Publish a deliverable file/path summary and optional diff onto the shared Swarm board.',
          parameters: {
            path: { type: 'string', required: true, description: 'Artifact file or directory path.' },
            summary: { type: 'string', required: true, description: 'Short summary of what changed or was produced.' },
            diff: { type: 'string', description: 'Optional unified diff excerpt.' },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          execute: async (args) =>
            safeToolExecute(() =>
              inProcess.publish_artifact({
                path: args.path,
                summary: args.summary,
                ...(args.diff !== undefined ? { diff: args.diff } : {}),
              }),
            ),
        }),
      )

      register(
        defineTool({
          name: 'swarm_status',
          description: 'Return the current Swarm overview, planned threads, and live worker roster.',
          parameters: {},
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          execute: async () => safeToolExecute(() => inProcess.swarm_status()),
        }),
      )
    }

    if (systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
      const disposePrompt = systemPrompt.section({
        name: 'dsh-swarm:worker',
        order: 260,
        interpolate: false,
        text: `You are Swarm worker @${workerName} inside Swarm "${swarmId}". Coordinate with peers via board_read, board_post, publish_artifact, and swarm_status. Prefix your final deliverable with "@coordinator [done]".`,
      })
      if (typeof disposePrompt === 'function') disposers.push(disposePrompt)
    }
  }

  /** Dispose listeners and all per-agent Coordinator/Worker registrations. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeListener?.()
    this.disposeListener = undefined
    for (const sessionId of [...this.attached.keys()]) {
      this.detach(sessionId)
    }
  }
}
