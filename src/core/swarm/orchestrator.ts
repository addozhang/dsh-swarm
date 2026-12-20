/**
 * Pure TypeScript Super-Agent Hub & Multi-Harness Swarm Orchestrator.
 *
 * ARCHITECTURAL INVARIANT:
 * ZERO DSH or Cordis imports. Coordinates heterogeneous workers (ACP stdio/http,
 * Pi RPC, in-process native) over a shared SQLite-backed blackboard with `@mention`
 * wakeup, bounded trace rings, Git worktree isolation, and unified permission queueing.
 */

import { randomUUID } from 'node:crypto'
import type { PermissionBroker } from '../harness/permissions.ts'
import type { HarnessRegistry } from '../harness/registry.ts'
import type {
  BoardMessage,
  HarnessCapabilities,
  HarnessSessionHandle,
  HarnessTransport,
  McpServerSpec,
  NormalizedAgentEvent,
  PermissionDecision,
  PermissionPolicy,
  PermissionRequest,
  SessionEngineConfig,
  SpawnWorkerRequest,
  SwarmArtifact,
  SwarmInteractionEdge,
  SwarmOverviewEntry,
  SwarmOverviewResponse,
  SwarmSnapshot,
  SwarmStatus,
  SwarmThread,
  SwarmWorkerSnapshot,
  SwarmWorkerState,
  SwarmWorkerTraceItem,
  SwarmWsEvent,
  TeamParticipantConfig,
  TokenUsage,
  WorktreePolicy,
} from '../harness/types.ts'
import type { BoardMessageRecord, SwarmRecord, SwarmStorage, SwarmWorkerRecord } from '../storage/db.ts'
import {
  resolveBoardAttachment,
  type BoardServerHandler,
  type BoardTokenIdentity,
} from './board-server.ts'
import type { WorktreeManager } from './worktree.ts'

export type { BoardServerHandler, BoardTokenIdentity } from './board-server.ts'

/** Identity context authenticated by a scoped worker bearer token on `BoardServer`. */
export type BoardWorkerIdentity = BoardTokenIdentity

/** Structural port satisfied by `BoardServer` (`src/core/swarm/board-server.ts`). */
export interface SwarmBoardServerPort {
  readonly url?: string | null
  readonly isRunning?: boolean
  getUrl?(): string | undefined
  issueToken(identity: BoardTokenIdentity): string
  revokeToken(token: string): void | boolean
  revokeSwarm(swarmId: string): void | number
  setHandler?(handler: BoardServerHandler): void
}

/** Helper script paths used to attach the shared board to stdio-MCP and Pi-RPC workers. */
export interface SwarmBoardHelperPaths {
  readonly stdioProxyPath?: string
  readonly piExtensionPath?: string
}

/** Constructor options for `SwarmOrchestrator`. */
export interface SwarmOrchestratorOptions {
  readonly storage: SwarmStorage
  readonly registry: HarnessRegistry
  readonly worktreeManager: WorktreeManager
  readonly permissionBroker: PermissionBroker
  readonly boardServer?: SwarmBoardServerPort
  readonly helperPaths?: SwarmBoardHelperPaths
  readonly onEvent?: (event: SwarmWsEvent) => void
  readonly maxTracesPerWorker?: number
  readonly maxMentionWakeupsPerWorker?: number
}

/** Input for starting a new Swarm run. */
export interface StartSwarmInput {
  readonly sessionId: string
  readonly title?: string
  readonly goal: string
  readonly cwd?: string
  readonly config?: SessionEngineConfig
  /**
   * When true (default for Dashboard `swarm.start`), immediately spawns configured
   * `config.participants`. Set false when auto-initializing for a Coordinator chat turn
   * so the Coordinator can decompose the goal and call `swarm_spawn` itself.
   */
  readonly spawnParticipants?: boolean
}

/** Input for posting a message onto a Swarm's shared blackboard. */
export interface PostBoardMessageInput {
  readonly swarmId: string
  readonly sender: string
  readonly text: string
  readonly artifacts?: readonly SwarmArtifact[]
}

/** Input for updating a Swarm's overview plan & workstream threads. */
export interface UpdateSwarmPlanInput {
  readonly title?: string
  readonly goal?: string
  readonly threads?: readonly SwarmThread[]
}

/** In-process board tool callbacks for `dsh-native` workers (zero HTTP/MCP overhead). */
export interface InProcessBoardTools {
  readonly board_read: (params?: { readonly since?: number; readonly limit?: number }) => {
    readonly messages: readonly BoardMessage[]
    readonly head: number
  }
  readonly board_post: (params: { readonly text: string; readonly artifacts?: readonly SwarmArtifact[] }) => BoardMessage
  readonly publish_artifact: (params: {
    readonly path: string
    readonly summary: string
    readonly diff?: string
  }) => { readonly artifact: SwarmArtifact; readonly message: BoardMessage }
  readonly swarm_status: () => SwarmSnapshot | null
}

/** Resolved board attachment parameters for one worker harness. */
export interface ResolvedWorkerBoardAttachment {
  readonly mcpServers?: readonly McpServerSpec[]
  readonly extraArgs?: readonly string[]
  readonly extraEnv?: Readonly<Record<string, string>>
}

const DEFAULT_MAX_TRACES_PER_WORKER = 200
const DEFAULT_MAX_MENTION_WAKEUPS_PER_WORKER = 24
const MENTION_PATTERN = /(?:^|[\s([{"'`])@([a-zA-Z0-9][a-zA-Z0-9_-]*)/g
const DONE_PATTERN = /^\s*(?:@[\w.-]+\s+)*\[done\](?:\s|$|[:.,!;])/i

/** Parse deduplicated lowercased `@mention` targets from board message text. */
export function parseBoardMentions(text: string): string[] {
  const mentions = new Set<string>()
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const raw = match[1]?.trim().toLowerCase()
    if (raw && raw.length > 0) {
      mentions.add(raw)
    }
  }
  return [...mentions]
}

/** Detect `[done]` deliverable marker in board message text. */
export function isDoneBoardMessage(text: string): boolean {
  return DONE_PATTERN.test(text)
}

function safeNonNegTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined
}

function sumOptionalCounts(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) return undefined
  return (a ?? 0) + (b ?? 0)
}

function sanitizeTokenUsage(raw: unknown): TokenUsage | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  const inputTokens = safeNonNegTokenCount(rec['inputTokens'])
  const outputTokens = safeNonNegTokenCount(rec['outputTokens'])
  const thoughtTokens = safeNonNegTokenCount(rec['thoughtTokens'])
  const cachedReadTokens = safeNonNegTokenCount(rec['cachedReadTokens'])
  const cachedWriteTokens = safeNonNegTokenCount(rec['cachedWriteTokens'])
  const explicitTotal = safeNonNegTokenCount(rec['totalTokens'])
  const contextUsed = safeNonNegTokenCount(rec['contextUsed'])
  const contextSize = safeNonNegTokenCount(rec['contextSize'])

  const hasBilledComponents =
    inputTokens !== undefined
    || outputTokens !== undefined
    || cachedReadTokens !== undefined
    || cachedWriteTokens !== undefined
  const totalTokens =
    explicitTotal
    ?? (hasBilledComponents
      ? (inputTokens ?? 0) + (outputTokens ?? 0) + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0)
      : undefined)

  if (
    inputTokens === undefined
    && outputTokens === undefined
    && thoughtTokens === undefined
    && cachedReadTokens === undefined
    && cachedWriteTokens === undefined
    && totalTokens === undefined
    && contextUsed === undefined
    && contextSize === undefined
  ) {
    return undefined
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    ...(contextSize !== undefined ? { contextSize } : {}),
  }
}

/**
 * Pure cumulative token merger: sums cumulative billed counters (`inputTokens`,
 * `outputTokens`, `thoughtTokens`, `cachedReadTokens`, `cachedWriteTokens`, `totalTokens`)
 * while replacing `contextUsed` / `contextSize` with the latest context-window snapshot.
 */
export function mergeTokenUsage(
  prev: TokenUsage | undefined,
  delta: TokenUsage | undefined,
): TokenUsage | undefined {
  const cleanPrev = sanitizeTokenUsage(prev)
  const cleanDelta = sanitizeTokenUsage(delta)
  if (cleanPrev === undefined) return cleanDelta
  if (cleanDelta === undefined) return cleanPrev

  const inputTokens = sumOptionalCounts(cleanPrev.inputTokens, cleanDelta.inputTokens)
  const outputTokens = sumOptionalCounts(cleanPrev.outputTokens, cleanDelta.outputTokens)
  const thoughtTokens = sumOptionalCounts(cleanPrev.thoughtTokens, cleanDelta.thoughtTokens)
  const cachedReadTokens = sumOptionalCounts(cleanPrev.cachedReadTokens, cleanDelta.cachedReadTokens)
  const cachedWriteTokens = sumOptionalCounts(cleanPrev.cachedWriteTokens, cleanDelta.cachedWriteTokens)
  const totalTokens = sumOptionalCounts(cleanPrev.totalTokens, cleanDelta.totalTokens)
  const contextUsed = cleanDelta.contextUsed ?? cleanPrev.contextUsed
  const contextSize = cleanDelta.contextSize ?? cleanPrev.contextSize

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    ...(contextSize !== undefined ? { contextSize } : {}),
  }
}

/** Aggregate cumulative token counters across all workers in a Swarm (omitting per-worker context windows). */
function aggregateSwarmTokenUsage(workers: readonly SwarmWorkerSnapshot[]): TokenUsage | undefined {
  let acc: TokenUsage | undefined
  for (const worker of workers) {
    const u = worker.usage
    if (!u) continue
    const billedOnly: TokenUsage = {
      ...(u.inputTokens !== undefined ? { inputTokens: u.inputTokens } : {}),
      ...(u.outputTokens !== undefined ? { outputTokens: u.outputTokens } : {}),
      ...(u.thoughtTokens !== undefined ? { thoughtTokens: u.thoughtTokens } : {}),
      ...(u.cachedReadTokens !== undefined ? { cachedReadTokens: u.cachedReadTokens } : {}),
      ...(u.cachedWriteTokens !== undefined ? { cachedWriteTokens: u.cachedWriteTokens } : {}),
      ...(u.totalTokens !== undefined ? { totalTokens: u.totalTokens } : {}),
    }
    acc = mergeTokenUsage(acc, billedOnly)
  }
  return acc
}

function sanitizeWorkerName(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 24)
  return cleaned.length > 0 ? cleaned : fallback
}

function toTimestampMs(isoOrNum: string | number | undefined): number {
  if (typeof isoOrNum === 'number' && Number.isFinite(isoOrNum)) return isoOrNum
  if (typeof isoOrNum === 'string') {
    const parsed = Date.parse(isoOrNum)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

function normalizeArtifacts(raw: readonly Record<string, unknown>[]): SwarmArtifact[] {
  const out: SwarmArtifact[] = []
  for (const entry of raw) {
    const path = typeof entry['path'] === 'string' ? entry['path'] : ''
    const summary = typeof entry['summary'] === 'string' ? entry['summary'] : ''
    if (!path && !summary) continue
    out.push({
      id: typeof entry['id'] === 'string' ? entry['id'] : `art_${randomUUID().slice(0, 8)}`,
      path,
      summary,
      ...(typeof entry['diff'] === 'string' ? { diff: entry['diff'] } : {}),
      createdAt: toTimestampMs(entry['createdAt'] as string | number | undefined),
      author: typeof entry['author'] === 'string' ? entry['author'] : 'unknown',
    })
  }
  return out
}

function recordToBoardMessage(record: BoardMessageRecord): BoardMessage {
  return {
    seq: record.seq,
    swarmId: record.swarmId,
    sender: record.sender,
    mentions: [...record.mentions],
    text: record.text,
    artifacts: normalizeArtifacts(record.artifacts),
    isDone: isDoneBoardMessage(record.text),
    createdAt: toTimestampMs(record.createdAt),
  }
}

interface WorkerRuntime {
  snapshot: SwarmWorkerSnapshot
  handle?: HarnessSessionHandle
  repoRoot?: string
  boardToken?: string
  pendingPrompts: string[]
  activeTurnPromise?: Promise<void>
  activeTurnAbort?: AbortController
  postedDuringTurn: boolean
  wakeupCount: number
  traces: SwarmWorkerTraceItem[]
  streamingTraceByKind: {
    thought?: SwarmWorkerTraceItem
    message?: SwarmWorkerTraceItem
  }
}

interface SwarmRuntime {
  id: string
  sessionId: string
  title: string
  goal: string
  status: SwarmStatus
  coordinatorHarnessId: string
  sourceCwd: string
  threads: SwarmThread[]
  workers: Map<string, WorkerRuntime>
  pendingPermissions: Map<string, PermissionRequest>
  boardHead: number
  createdAt: number
  updatedAt: number
  configSnapshot?: SessionEngineConfig
}

/**
 * Pure TypeScript Multi-Harness Swarm Orchestrator (`SwarmOrchestrator`).
 */
export class SwarmOrchestrator {
  private readonly swarms = new Map<string, SwarmRuntime>()
  private readonly sessionToSwarmId = new Map<string, string>()
  private readonly workerSessionBindings = new Map<string, BoardWorkerIdentity>()
  private readonly maxTracesPerWorker: number
  private readonly maxMentionWakeupsPerWorker: number
  private boardServer: SwarmBoardServerPort | undefined
  private readonly helperPaths: SwarmBoardHelperPaths
  private readonly onEvent?: (event: SwarmWsEvent) => void

  constructor(private readonly options: SwarmOrchestratorOptions) {
    this.boardServer = options.boardServer
    this.helperPaths = options.helperPaths ?? {}
    this.onEvent = options.onEvent
    this.maxTracesPerWorker = options.maxTracesPerWorker ?? DEFAULT_MAX_TRACES_PER_WORKER
    this.maxMentionWakeupsPerWorker = options.maxMentionWakeupsPerWorker ?? DEFAULT_MAX_MENTION_WAKEUPS_PER_WORKER

    this.boardServer?.setHandler?.(this.createBoardServerHandler())
    this.hydrateFromStorage()
  }

  /** Attach or replace the `BoardServer` instance after construction (avoids circular init). */
  setBoardServer(server: SwarmBoardServerPort): void {
    this.boardServer = server
    server.setHandler?.(this.createBoardServerHandler())
  }

  /** Return a `BoardServerHandler` bound directly to this orchestrator. */
  createBoardServerHandler(): BoardServerHandler {
    return {
      readBoard: (identity, params) => {
        const since = params?.since ?? 0
        const limit = params?.limit ?? 100
        const messages = this.listBoardMessages(identity.swarmId, since, limit)
        const swarm = this.swarms.get(identity.swarmId)
        const worker = swarm?.workers.get(identity.workerId)
        const head = swarm?.boardHead ?? messages.at(-1)?.seq ?? since
        if (worker !== undefined && head > worker.snapshot.lastMessageSeq) {
          worker.snapshot = { ...worker.snapshot, lastMessageSeq: head, updatedAt: Date.now() }
          this.persistWorker(worker)
        }
        return { messages, head }
      },
      postMessage: (identity, params) => {
        return this.postBoardMessage({
          swarmId: identity.swarmId,
          sender: identity.workerName,
          text: params.text,
          artifacts: params.artifacts,
        })
      },
      publishArtifact: (identity, params) => {
        return this.publishArtifact({
          swarmId: identity.swarmId,
          author: identity.workerName,
          path: params.path,
          summary: params.summary,
          diff: params.diff,
        })
      },
      getStatus: (identity) => this.getSwarm(identity.swarmId),
    }
  }

  /**
   * Create direct in-process board tool callbacks for a `dsh-native` worker session
   * so it shares the exact same blackboard without HTTP/MCP overhead.
   */
  createInProcessBoardTools(swarmId: string, workerName: string): InProcessBoardTools {
    const swarm = this.swarms.get(swarmId)
    const worker = swarm
      ? [...swarm.workers.values()].find((w) => w.snapshot.name.toLowerCase() === workerName.toLowerCase())
      : undefined
    const identity: BoardWorkerIdentity = {
      swarmId,
      workerId: worker?.snapshot.id ?? workerName,
      workerName,
    }
    const handler = this.createBoardServerHandler()
    return {
      board_read: (params = {}) => handler.readBoard(identity, params) as { readonly messages: readonly BoardMessage[]; readonly head: number },
      board_post: (params) => handler.postMessage(identity, params) as BoardMessage,
      publish_artifact: (params) =>
        handler.publishArtifact(identity, params) as { readonly artifact: SwarmArtifact; readonly message: BoardMessage },
      swarm_status: () => handler.getStatus(identity) as SwarmSnapshot | null,
    }
  }

  /**
   * Lookup whether a DSH `sessionId` belongs to an in-process `dsh-native` Swarm Worker.
   */
  getWorkerBindingForSession(sessionId: string): BoardWorkerIdentity | undefined {
    return this.workerSessionBindings.get(sessionId)
  }

  /** List all persisted and active Swarms, newest first. */
  listSwarms(): SwarmSnapshot[] {
    return [...this.swarms.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((rt) => this.toSwarmSnapshot(rt))
  }

  /**
   * Compute fleet-wide metrics and per-Swarm interaction topology edges across all
   * live and persisted Swarms for the Global Control Tower (`swarm.overview`).
   */
  getOverview(): SwarmOverviewResponse {
    const swarms = this.listSwarms()
    let activeSwarms = 0
    let completedSwarms = 0
    let totalWorkers = 0
    let workingWorkers = 0
    let waitingWorkers = 0
    let pendingPermissions = 0
    let totalMessages = 0
    let totalDone = 0
    let totalTokens = 0
    const workersByHarness: Record<string, number> = {}
    const tokensByHarness: Record<string, number> = {}
    const entries: SwarmOverviewEntry[] = []

    for (const swarm of swarms) {
      if (swarm.status === 'running') activeSwarms += 1
      if (swarm.status === 'completed') completedSwarms += 1
      totalWorkers += swarm.workers.length
      pendingPermissions += swarm.pendingPermissions.length

      const workerByLower = new Map<string, SwarmWorkerSnapshot>()
      for (const worker of swarm.workers) {
        workerByLower.set(worker.name.toLowerCase(), worker)
        if (worker.state === 'working' || worker.state === 'spawning') {
          workingWorkers += 1
        } else if (worker.state === 'waiting') {
          waitingWorkers += 1
        }
        workersByHarness[worker.harnessId] = (workersByHarness[worker.harnessId] ?? 0) + 1
        const workerBilled = worker.usage?.totalTokens
        if (typeof workerBilled === 'number' && workerBilled > 0) {
          tokensByHarness[worker.harnessId] = (tokensByHarness[worker.harnessId] ?? 0) + workerBilled
        }
      }
      const swarmTokens = swarm.usage?.totalTokens ?? 0
      totalTokens += swarmTokens

      const messages = this.listBoardMessages(swarm.id, 0, 10_000)
      const messageCount = messages.length
      let doneCount = 0
      for (const msg of messages) {
        if (msg.isDone) doneCount += 1
      }
      totalMessages += messageCount
      totalDone += doneCount

      // 1. Coordinator <-> Worker edges (one per worker in the Swarm)
      const coordBoardCounts = new Map<string, number>()
      const workerDoneCounts = new Map<string, number>()
      const peerEdges = new Map<string, { from: string; to: string; count: number; doneCount: number; active: boolean }>()
      const humanEdges = new Map<string, { to: string; count: number; doneCount: number; active: boolean }>()

      for (const msg of messages) {
        const senderLower = msg.sender.toLowerCase()
        const isAll = msg.mentions.includes('all')

        if (senderLower === 'coordinator' || senderLower === 'user') {
          const targets = isAll
            ? [...workerByLower.values()]
            : msg.mentions
                .map((m) => workerByLower.get(m))
                .filter((w): w is SwarmWorkerSnapshot => w !== undefined)
          for (const target of targets) {
            const key = target.name.toLowerCase()
            coordBoardCounts.set(key, (coordBoardCounts.get(key) ?? 0) + 1)
          }
          continue
        }

        if (senderLower === 'human') {
          const targets = isAll
            ? [...workerByLower.values()]
            : msg.mentions
                .map((m) => workerByLower.get(m))
                .filter((w): w is SwarmWorkerSnapshot => w !== undefined)
          for (const target of targets) {
            const key = target.name
            const prev = humanEdges.get(key)
            const active = target.state === 'working' || target.state === 'spawning'
            if (prev) {
              prev.count += 1
              if (msg.isDone) prev.doneCount += 1
              prev.active = prev.active || active
            } else {
              humanEdges.set(key, {
                to: target.name,
                count: 1,
                doneCount: msg.isDone ? 1 : 0,
                active,
              })
            }
          }
          continue
        }

        const senderWorker = workerByLower.get(senderLower)
        if (!senderWorker) continue

        if (msg.isDone) {
          workerDoneCounts.set(senderLower, (workerDoneCounts.get(senderLower) ?? 0) + 1)
        }

        // Count worker -> coordinator/user (or untargeted / @all) posts on the coordinator-worker edge
        if (
          msg.mentions.length === 0
          || isAll
          || msg.mentions.includes('coordinator')
          || msg.mentions.includes('user')
        ) {
          coordBoardCounts.set(senderLower, (coordBoardCounts.get(senderLower) ?? 0) + 1)
        }

        // Count worker -> worker @mentions (excluding self)
        const peerTargets = isAll
          ? [...workerByLower.values()].filter((w) => w.name.toLowerCase() !== senderLower)
          : msg.mentions
              .map((m) => workerByLower.get(m))
              .filter((w): w is SwarmWorkerSnapshot => w !== undefined && w.name.toLowerCase() !== senderLower)

        for (const target of peerTargets) {
          const key = `${senderWorker.name}->${target.name}`
          const active =
            senderWorker.state === 'working'
            || senderWorker.state === 'spawning'
            || target.state === 'working'
            || target.state === 'spawning'
          const prev = peerEdges.get(key)
          if (prev) {
            prev.count += 1
            if (msg.isDone) prev.doneCount += 1
            prev.active = prev.active || active
          } else {
            peerEdges.set(key, {
              from: senderWorker.name,
              to: target.name,
              count: 1,
              doneCount: msg.isDone ? 1 : 0,
              active,
            })
          }
        }
      }

      const edges: SwarmInteractionEdge[] = []
      for (const worker of swarm.workers) {
        const key = worker.name.toLowerCase()
        edges.push({
          id: `coord:${worker.name}`,
          from: 'coordinator',
          to: worker.name,
          kind: 'coordinator-worker',
          count: Math.max(1, worker.turnCount) + (coordBoardCounts.get(key) ?? 0),
          doneCount: workerDoneCounts.get(key) ?? 0,
          active: worker.state === 'working' || worker.state === 'spawning',
        })
      }
      for (const peer of peerEdges.values()) {
        edges.push({
          id: `peer:${peer.from}->${peer.to}`,
          from: peer.from,
          to: peer.to,
          kind: 'worker-worker',
          count: peer.count,
          doneCount: peer.doneCount,
          active: peer.active,
        })
      }
      for (const human of humanEdges.values()) {
        edges.push({
          id: `human:${human.to}`,
          from: 'human',
          to: human.to,
          kind: 'human-worker',
          count: human.count,
          doneCount: human.doneCount,
          active: human.active,
        })
      }

      entries.push({
        swarm,
        messageCount,
        doneCount,
        totalTokens: swarmTokens,
        edges,
      })
    }

    return {
      totals: {
        totalSwarms: swarms.length,
        activeSwarms,
        completedSwarms,
        totalWorkers,
        workingWorkers,
        waitingWorkers,
        pendingPermissions,
        totalMessages,
        totalDone,
        totalTokens,
        workersByHarness,
        tokensByHarness,
      },
      entries,
    }
  }

  /** Return a single Swarm snapshot by ID, or `null` if unknown. */
  getSwarm(swarmId: string): SwarmSnapshot | null {
    const rt = this.swarms.get(swarmId)
    return rt ? this.toSwarmSnapshot(rt) : null
  }

  /** Return the active or latest Swarm associated with a DSH `sessionId`, or `null`. */
  getSwarmBySession(sessionId: string): SwarmSnapshot | null {
    const swarmId = this.sessionToSwarmId.get(sessionId)
    if (swarmId !== undefined) {
      return this.getSwarm(swarmId)
    }
    for (const rt of this.swarms.values()) {
      if (rt.sessionId === sessionId) {
        this.sessionToSwarmId.set(sessionId, rt.id)
        return this.toSwarmSnapshot(rt)
      }
    }
    return null
  }

  /** Return combined Swarm snapshot, board messages, and worker traces for `swarm.get`. */
  getSwarmDetail(query: { readonly swarmId?: string; readonly sessionId?: string }): {
    readonly swarm: SwarmSnapshot | null
    readonly messages: BoardMessage[]
    readonly traces: Record<string, SwarmWorkerTraceItem[]>
  } {
    const rt =
      (query.swarmId ? this.swarms.get(query.swarmId) : undefined)
      ?? (query.sessionId ? this.findRuntimeBySession(query.sessionId) : undefined)
    if (!rt) {
      return { swarm: null, messages: [], traces: {} }
    }
    const traces: Record<string, SwarmWorkerTraceItem[]> = {}
    for (const [workerId, worker] of rt.workers) {
      traces[workerId] = [...worker.traces]
    }
    return {
      swarm: this.toSwarmSnapshot(rt),
      messages: this.options.storage.listLatestBoardMessages(rt.id, 500).map(recordToBoardMessage),
      traces,
    }
  }

  /** Read ordered append-only board messages for a Swarm after `sinceSeq`. */
  listBoardMessages(swarmId: string, sinceSeq = 0, limit = 100): BoardMessage[] {
    const records = this.options.storage.listBoardMessages(swarmId, sinceSeq, limit)
    return records.map(recordToBoardMessage)
  }

  /** Return the bounded trace ring buffer for one worker. */
  getWorkerTraces(workerId: string): SwarmWorkerTraceItem[] {
    for (const rt of this.swarms.values()) {
      const worker = rt.workers.get(workerId)
      if (worker) return [...worker.traces]
    }
    return []
  }

  /**
   * Ensure a Swarm exists for `sessionId` (used by `ExternalHarnessAgent` & Coordinator tools
   * when a `super-agent` session sends its first prompt).
   */
  async ensureSwarmForSession(input: StartSwarmInput): Promise<SwarmSnapshot> {
    const existing = this.findRuntimeBySession(input.sessionId)
    if (existing !== undefined && existing.status !== 'stopped' && existing.status !== 'failed') {
      return this.toSwarmSnapshot(existing)
    }
    return this.startSwarm({
      ...input,
      spawnParticipants: input.spawnParticipants ?? false,
    })
  }

  /** Start a new persistent Swarm run, seed `#1` goal message, and optionally spawn configured participants. */
  async startSwarm(input: StartSwarmInput): Promise<SwarmSnapshot> {
    const goal = input.goal.trim()
    if (!goal) {
      throw new Error('SwarmOrchestrator: swarm goal must be non-empty')
    }

    // Stop any previously active Swarm bound to this session so its workers are never orphaned.
    const previous = this.findRuntimeBySession(input.sessionId)
    if (previous !== undefined && (previous.status === 'running' || previous.status === 'paused')) {
      await this.stopSwarm(previous.id)
    }

    const now = Date.now()
    const swarmId = `swarm_${randomUUID().slice(0, 8)}`
    const effectiveConfig =
      input.config
      ?? this.options.storage.getSessionConfig(input.sessionId)
      ?? undefined
    const coordinatorHarnessId = effectiveConfig?.coordinatorHarnessId?.trim() || 'dsh-native'
    const sourceCwd = input.cwd?.trim() || process.cwd()
    const title =
      input.title?.trim()
      || (goal.length > 64 ? `${goal.slice(0, 61)}...` : goal)

    const rt: SwarmRuntime = {
      id: swarmId,
      sessionId: input.sessionId,
      title,
      goal,
      status: 'running',
      coordinatorHarnessId,
      sourceCwd,
      threads: [],
      workers: new Map(),
      pendingPermissions: new Map(),
      boardHead: 0,
      createdAt: now,
      updatedAt: now,
      configSnapshot: effectiveConfig,
    }

    this.swarms.set(swarmId, rt)
    this.sessionToSwarmId.set(input.sessionId, swarmId)
    this.persistSwarm(rt)

    // Seed initial goal message (#1) on the shared board
    this.postBoardMessage({
      swarmId,
      sender: 'user',
      text: `Swarm goal: ${goal}`,
    })

    // Optionally spawn configured participants immediately (e.g. Dashboard "Launch Swarm")
    const shouldSpawn = input.spawnParticipants ?? true
    const participants = this.resolveParticipants(effectiveConfig)
    if (shouldSpawn && participants.length > 0) {
      const threads: SwarmThread[] = []
      const spawnTasks: Array<Promise<void>> = []

      for (const participant of participants) {
        const count = Math.max(1, Math.min(8, Math.floor(participant.count || 1)))
        const workerNames: string[] = []
        for (let i = 1; i <= count; i += 1) {
          const base = sanitizeWorkerName(participant.roleName || participant.harnessId, 'worker')
          const name = count > 1 ? `${base}-${i}` : base
          workerNames.push(name)
          const brief = this.buildParticipantBrief(title, goal, name, participant)
          spawnTasks.push(
            this.spawnWorker(swarmId, {
              name,
              role: participant.roleName || participant.harnessId,
              harnessId: participant.harnessId,
              brief,
              ...(participant.worktreePolicy !== undefined ? { worktreePolicy: participant.worktreePolicy } : {}),
              ...(participant.permissionPolicy !== undefined ? { permissionPolicy: participant.permissionPolicy } : {}),
              ...(participant.model !== undefined ? { modelId: participant.model } : {}),
              ...(participant.effort !== undefined ? { effortId: participant.effort } : {}),
            })
              .then(() => undefined)
              .catch((error: unknown) => {
                const errMsg = error instanceof Error ? error.message : String(error)
                if (this.swarms.has(swarmId) && rt.status !== 'stopped') {
                  this.postBoardMessage({
                    swarmId,
                    sender: 'coordinator',
                    text: `Failed to spawn worker @${name} (${participant.harnessId}): ${errMsg}`,
                  })
                }
              }),
          )
        }
        threads.push({
          id: `thread_${participant.id}`,
          title: participant.roleName || participant.harnessId,
          goal: participant.rolePrompt?.trim() || goal,
          workerNames,
          status: 'in_progress',
        })
      }

      if (threads.length > 0) {
        rt.threads = threads
        rt.updatedAt = Date.now()
        this.persistSwarm(rt)
        this.emitSwarmUpdated(rt)
      }

      await Promise.allSettled(spawnTasks)
    }

    const finalSnapshot = this.toSwarmSnapshot(rt)
    this.emitSwarmUpdated(rt)
    return finalSnapshot
  }

  /** Stop a Swarm, cancel all active workers, cancel pending permissions, and revoke board tokens. */
  async stopSwarm(swarmId: string): Promise<SwarmSnapshot> {
    const rt = this.requireSwarm(swarmId)
    // Mark stopped upfront so any concurrent `spawnWorker()` immediately aborts on resume.
    rt.status = 'stopped'
    rt.updatedAt = Date.now()
    const workerIds = [...rt.workers.keys()]
    await Promise.allSettled(
      workerIds.map(async (workerId) => {
        const worker = rt.workers.get(workerId)
        if (!worker || worker.snapshot.state === 'killed') return
        await this.haltWorker(rt, worker, 'stopped', false)
      }),
    )
    this.boardServer?.revokeSwarm(swarmId)
    for (const [reqId] of [...rt.pendingPermissions]) {
      this.options.permissionBroker.cancel(reqId, 'swarm_stopped')
    }
    rt.pendingPermissions.clear()
    rt.status = 'stopped'
    rt.updatedAt = Date.now()
    this.persistSwarm(rt)
    this.emitSwarmUpdated(rt)
    return this.toSwarmSnapshot(rt)
  }

  /** Update a Swarm's title, goal, and overview workstream threads. */
  updatePlan(swarmId: string, input: UpdateSwarmPlanInput): SwarmSnapshot {
    const rt = this.requireSwarm(swarmId)
    if (typeof input.title === 'string' && input.title.trim().length > 0) {
      rt.title = input.title.trim()
    }
    if (typeof input.goal === 'string' && input.goal.trim().length > 0) {
      rt.goal = input.goal.trim()
    }
    if (input.threads !== undefined) {
      rt.threads = input.threads.map((thread) => ({
        id: thread.id,
        title: thread.title,
        goal: thread.goal,
        workerNames: [...thread.workerNames],
        status: thread.status,
      }))
    }
    rt.updatedAt = Date.now()
    this.syncSwarmCompletionState(rt)
    this.persistSwarm(rt)
    this.emitSwarmUpdated(rt)
    return this.toSwarmSnapshot(rt)
  }

  /** Spawn a heterogeneous worker inside an active Swarm with worktree + board attachment. */
  async spawnWorker(
    swarmId: string,
    spec: Omit<SpawnWorkerRequest, 'swarmId'>,
  ): Promise<SwarmWorkerSnapshot> {
    const rt = this.requireSwarm(swarmId)
    if (rt.status === 'stopped') {
      throw new Error(`SwarmOrchestrator: swarm "${swarmId}" is stopped`)
    }
    const summary = this.options.registry.getHarness(spec.harnessId)
    const harnessConfig = summary?.config ?? this.options.storage.getHarness(spec.harnessId)
    if (!harnessConfig) {
      throw new Error(`SwarmOrchestrator: unknown harness "${spec.harnessId}"`)
    }
    if (!harnessConfig.enabled) {
      throw new Error(`SwarmOrchestrator: harness "${spec.harnessId}" is disabled`)
    }

    const workerId = `worker_${randomUUID().slice(0, 8)}`
    const workerName = this.allocateUniqueWorkerName(rt, spec.name || spec.role || spec.harnessId)
    const requestedWorktree: WorktreePolicy = spec.worktreePolicy ?? harnessConfig.defaultWorktreePolicy ?? 'inherit'
    const effectivePermission: PermissionPolicy =
      spec.permissionPolicy ?? harnessConfig.defaultPermissionPolicy ?? 'auto-safe'

    const prepared = await this.options.worktreeManager.prepareWorkspace({
      swarmId,
      workerId: workerName,
      sourceCwd: rt.sourceCwd,
      policy: requestedWorktree,
    })

    // Guard against stopSwarm() occurring while prepareWorkspace() was in flight.
    if (this.isSwarmStopped(rt)) {
      if (prepared.isWorktree && prepared.repoRoot) {
        await this.options.worktreeManager
          .cleanupWorktree(prepared.repoRoot, prepared.cwd, prepared.branchName)
          .catch(() => {})
      }
      throw new Error(`SwarmOrchestrator: swarm "${swarmId}" stopped during worker workspace preparation`)
    }

    const now = Date.now()
    const worktreeWarning = [prepared.warning, prepared.degradedReason].filter(Boolean).join(' ') || undefined

    const initialSnapshot: SwarmWorkerSnapshot = {
      id: workerId,
      swarmId,
      name: workerName,
      role: spec.role?.trim() || workerName,
      harnessId: harnessConfig.id,
      harnessName: harnessConfig.name,
      transport: harnessConfig.transport,
      state: 'spawning',
      ...(spec.modelId ? { model: spec.modelId } : harnessConfig.defaultModel ? { model: harnessConfig.defaultModel } : {}),
      ...(spec.effortId ? { effort: spec.effortId } : harnessConfig.defaultEffort ? { effort: harnessConfig.defaultEffort } : {}),
      ...(harnessConfig.transport === 'acp-stdio' || harnessConfig.transport === 'acp-http'
        ? { permissionPolicy: effectivePermission }
        : {}),
      worktreePolicy: prepared.effectivePolicy,
      cwd: prepared.cwd,
      isWorktree: prepared.isWorktree,
      ...(prepared.branchName !== undefined ? { worktreeBranch: prepared.branchName } : {}),
      ...(worktreeWarning !== undefined ? { worktreeWarning } : {}),
      lastMessageSeq: rt.boardHead,
      startedAt: now,
      updatedAt: now,
      turnCount: 0,
      pendingPermissionCount: 0,
    }

    const workerRuntime: WorkerRuntime = {
      snapshot: initialSnapshot,
      repoRoot: prepared.repoRoot,
      pendingPrompts: [],
      postedDuringTurn: false,
      wakeupCount: 0,
      traces: [],
      streamingTraceByKind: {},
    }

    rt.workers.set(workerId, workerRuntime)
    if (rt.status === 'idle' || rt.status === 'completed') {
      rt.status = 'running'
    }
    rt.updatedAt = now
    this.persistWorker(workerRuntime)
    this.persistSwarm(rt)
    this.pushTrace(rt, workerRuntime, {
      kind: 'status',
      title: `Spawning ${workerName}`,
      text: `Harness: ${harnessConfig.name} (${harnessConfig.transport}) · cwd: ${prepared.cwd}${worktreeWarning ? ` · ${worktreeWarning}` : ''}`,
    })
    this.emitSwarmUpdated(rt)

    const identity: BoardWorkerIdentity = { swarmId, workerId, workerName }
    const boardToken = this.boardServer?.issueToken(identity)
    workerRuntime.boardToken = boardToken
    const attachment = this.resolveBoardAttachmentForWorker(
      harnessConfig.transport,
      summary?.probe?.capabilities,
      boardToken,
    )

    // Pre-bind deterministic session ID for in-process `dsh-native` workers before `openSession()`
    // so `agent/created` always resolves the exact worker identity without any FIFO queue race.
    const deterministicNativeSessionId =
      harnessConfig.transport === 'dsh-native'
        ? `swarm-worker-${swarmId}-${workerId}`
        : undefined
    if (deterministicNativeSessionId !== undefined) {
      this.workerSessionBindings.set(deterministicNativeSessionId, identity)
    }
    const mergedExtraEnv: Record<string, string> | undefined =
      deterministicNativeSessionId !== undefined
        ? { ...(attachment.extraEnv ?? {}), DSH_SWARM_NATIVE_SESSION_ID: deterministicNativeSessionId }
        : attachment.extraEnv
          ? { ...attachment.extraEnv }
          : undefined

    try {
      const explicitModel =
        spec.modelId && spec.modelId !== 'default'
          ? spec.modelId
          : harnessConfig.defaultModel && harnessConfig.defaultModel !== 'default'
            ? harnessConfig.defaultModel
            : undefined
      const explicitEffort = spec.effortId ?? harnessConfig.defaultEffort

      const handle = await this.options.registry.openSession(harnessConfig.id, {
        cwd: prepared.cwd,
        ...(explicitModel !== undefined ? { model: explicitModel, modelId: explicitModel } : {}),
        ...(explicitEffort !== undefined ? { effort: explicitEffort, effortId: explicitEffort } : {}),
        permissionPolicy: effectivePermission,
        ...(attachment.mcpServers !== undefined ? { mcpServers: attachment.mcpServers } : {}),
        ...(attachment.extraArgs !== undefined ? { extraArgs: attachment.extraArgs } : {}),
        ...(mergedExtraEnv !== undefined ? { extraEnv: mergedExtraEnv } : {}),
        onEvent: (event) => {
          this.handleWorkerAgentEvent(rt, workerRuntime, event)
        },
        onPermissionRequest: (request) => {
          return this.handleWorkerPermissionRequest(rt, workerRuntime, effectivePermission, request)
        },
      })

      // Guard against stopSwarm() / stopWorker() / killWorker() while openSession() was in flight!
      const haltedDuringSpawn =
        this.isSwarmStopped(rt)
        || workerRuntime.snapshot.state === 'killed'
        || workerRuntime.snapshot.state === 'stopped'
      if (haltedDuringSpawn) {
        if (deterministicNativeSessionId !== undefined) {
          this.workerSessionBindings.delete(deterministicNativeSessionId)
        }
        this.workerSessionBindings.delete(handle.sessionId)
        if (workerRuntime.boardToken !== undefined) {
          this.boardServer?.revokeToken(workerRuntime.boardToken)
          workerRuntime.boardToken = undefined
        }
        workerRuntime.pendingPrompts.length = 0
        await handle.cancel().catch(() => {})
        await handle.close().catch(() => {})
        if (workerRuntime.snapshot.state === 'killed' && prepared.isWorktree && prepared.repoRoot) {
          await this.options.worktreeManager
            .cleanupWorktree(prepared.repoRoot, prepared.cwd, prepared.branchName)
            .catch(() => {})
        }
        return { ...workerRuntime.snapshot }
      }

      if (harnessConfig.transport === 'dsh-native') {
        if (deterministicNativeSessionId !== undefined && handle.sessionId !== deterministicNativeSessionId) {
          this.workerSessionBindings.delete(deterministicNativeSessionId)
        }
        this.workerSessionBindings.set(handle.sessionId, identity)
      }

      workerRuntime.handle = handle
      workerRuntime.snapshot = {
        ...workerRuntime.snapshot,
        externalSessionId: handle.sessionId,
        state: 'waiting',
        updatedAt: Date.now(),
      }
      this.persistWorker(workerRuntime)
      this.emitSwarmUpdated(rt)

      // Dispatch the initial brief first, followed by any `@mention` wakeups buffered while spawning.
      const bufferedWakeups = workerRuntime.pendingPrompts.splice(0, workerRuntime.pendingPrompts.length)
      if (spec.brief.trim().length > 0) {
        const assignmentPrompt = this.formatWorkerInitialBrief(rt, workerRuntime.snapshot, spec.brief)
        this.enqueueWorkerPrompt(rt, workerRuntime, assignmentPrompt)
      }
      for (const queued of bufferedWakeups) {
        this.enqueueWorkerPrompt(rt, workerRuntime, queued)
      }

      return { ...workerRuntime.snapshot }
    } catch (error: unknown) {
      if (deterministicNativeSessionId !== undefined) {
        this.workerSessionBindings.delete(deterministicNativeSessionId)
      }
      if (boardToken !== undefined) {
        this.boardServer?.revokeToken(boardToken)
        workerRuntime.boardToken = undefined
      }
      // Clean up newly created Git worktree so failed spawns never leak worktrees on disk.
      if (prepared.isWorktree && prepared.repoRoot) {
        await this.options.worktreeManager
          .cleanupWorktree(prepared.repoRoot, prepared.cwd, prepared.branchName)
          .catch(() => {})
      }
      const message = error instanceof Error ? error.message : String(error)
      workerRuntime.snapshot = {
        ...workerRuntime.snapshot,
        state: 'error',
        error: message,
        updatedAt: Date.now(),
      }
      this.persistWorker(workerRuntime)
      this.pushTrace(rt, workerRuntime, {
        kind: 'error',
        title: 'Worker spawn failed',
        text: message,
      })
      this.emitSwarmUpdated(rt)
      throw error
    }
  }

  /** Send a steer or follow-up prompt to an existing worker (accepts worker ID or name). */
  async steerWorker(
    swarmId: string,
    workerIdOrName: string,
    text: string,
    mode: 'steer' | 'follow_up' | 'interrupt_and_reprompt' = 'steer',
  ): Promise<void> {
    const rt = this.requireSwarm(swarmId)
    const worker = this.requireWorker(rt, workerIdOrName)
    if (worker.snapshot.state === 'killed' || worker.snapshot.state === 'stopped') {
      throw new Error(`SwarmOrchestrator: worker "${worker.snapshot.name}" is ${worker.snapshot.state} and cannot be steered`)
    }
    const trimmed = text.trim()
    if (!trimmed) return

    // Human or coordinator explicit steer resets anti-loop wakeup budget
    worker.wakeupCount = 0

    this.pushTrace(rt, worker, {
      kind: 'status',
      title: `Steer (${mode})`,
      text: trimmed,
    })

    // Only call live mid-turn handle.steer() on transports with native steer (`pi-rpc`, `dsh-native`).
    // ACP harnesses lack native steer; route them through the serialized prompt queue so replies are never dropped.
    const supportsNativeSteer =
      worker.snapshot.transport === 'pi-rpc' || worker.snapshot.transport === 'dsh-native'
    if (
      supportsNativeSteer
      && worker.handle !== undefined
      && worker.activeTurnPromise !== undefined
      && mode === 'steer'
    ) {
      try {
        await worker.handle.steer(trimmed, 'steer')
        return
      } catch {
        // Fall through to queued prompt if harness doesn't support live mid-turn steer
      }
    }

    if (worker.handle !== undefined && worker.activeTurnPromise !== undefined && mode === 'interrupt_and_reprompt') {
      worker.activeTurnAbort?.abort('interrupt_and_reprompt')
      await worker.handle.cancel().catch(() => {})
    }

    if (worker.handle === undefined && worker.snapshot.state === 'spawning') {
      worker.pendingPrompts.push(trimmed)
      return
    }

    this.enqueueWorkerPrompt(rt, worker, trimmed)
  }

  /** Interrupt a running worker without deleting its worktree or history (accepts worker ID or name). */
  async stopWorker(swarmId: string, workerIdOrName: string): Promise<void> {
    const rt = this.requireSwarm(swarmId)
    const worker = this.requireWorker(rt, workerIdOrName)
    await this.haltWorker(rt, worker, 'stopped', false)
  }

  /** Permanently terminate a worker, close its handle, revoke its token, and optionally remove its worktree. */
  async killWorker(swarmId: string, workerIdOrName: string, cleanupWorktree = false): Promise<void> {
    const rt = this.requireSwarm(swarmId)
    const worker = this.requireWorker(rt, workerIdOrName)
    await this.haltWorker(rt, worker, 'killed', cleanupWorktree)
  }

  /** Capture a git diff & status summary from a worker's working directory or worktree. */
  async diffWorker(
    swarmId: string,
    workerIdOrName: string,
  ): Promise<{ readonly diff: string; readonly stat: string; readonly worktreePath: string }> {
    const rt = this.requireSwarm(swarmId)
    const worker = this.requireWorker(rt, workerIdOrName)
    const result = await this.options.worktreeManager.diffWorktree(worker.snapshot.cwd)
    return {
      diff: result.patch,
      stat: result.stat || result.statusShort,
      worktreePath: result.worktreePath,
    }
  }

  /**
   * Append a message onto the shared Swarm blackboard, broadcast `swarm.board.message`,
   * and asynchronously wake every `@mentioned` (or `@all`) worker except the sender.
   */
  postBoardMessage(input: PostBoardMessageInput): BoardMessage {
    const rt = this.requireSwarm(input.swarmId)
    const sender = input.sender.trim() || 'user'
    const text = input.text.trim()
    const mentions = parseBoardMentions(text)
    const artifacts = input.artifacts ? [...input.artifacts] : []

    const persisted = this.options.storage.appendBoardMessage({
      swarmId: input.swarmId,
      sender,
      mentions,
      text,
      artifacts: artifacts.map((art) => ({ ...art })),
    })
    const message = recordToBoardMessage(persisted)

    rt.boardHead = Math.max(rt.boardHead, message.seq)
    rt.updatedAt = message.createdAt

    // Mark if a worker posted during its active turn so we avoid auto-posting a duplicate summary
    const senderLower = sender.toLowerCase()
    for (const worker of rt.workers.values()) {
      if (worker.snapshot.name.toLowerCase() === senderLower) {
        worker.postedDuringTurn = true
        if (message.seq > worker.snapshot.lastMessageSeq) {
          worker.snapshot = { ...worker.snapshot, lastMessageSeq: message.seq, updatedAt: message.createdAt }
          this.persistWorker(worker)
        }
        break
      }
    }

    this.persistSwarm(rt)
    this.emit({ type: 'swarm.board.message', swarmId: rt.id, message })
    this.emitSwarmUpdated(rt)

    // Wake mentioned workers asynchronously (never self-wake; bounded anti-loop budget)
    if (mentions.length > 0 && rt.status === 'running') {
      this.wakeMentionedWorkers(rt, message)
    }

    return message
  }

  /** Publish a deliverable artifact onto the shared blackboard. */
  publishArtifact(input: {
    readonly swarmId: string
    readonly author: string
    readonly path: string
    readonly summary: string
    readonly diff?: string
  }): { readonly artifact: SwarmArtifact; readonly message: BoardMessage } {
    const artifact: SwarmArtifact = {
      id: `art_${randomUUID().slice(0, 8)}`,
      path: input.path.trim(),
      summary: input.summary.trim(),
      ...(input.diff !== undefined ? { diff: input.diff } : {}),
      createdAt: Date.now(),
      author: input.author.trim() || 'worker',
    }
    const message = this.postBoardMessage({
      swarmId: input.swarmId,
      sender: artifact.author,
      text: `Published artifact \`${artifact.path}\`: ${artifact.summary}`,
      artifacts: [artifact],
    })
    return { artifact, message }
  }

  /** Resolve a pending worker permission request from Dashboard UI or RPC. */
  resolvePermission(requestId: string, decision: PermissionDecision): boolean {
    return this.options.permissionBroker.resolve(requestId, decision)
  }

  /** Stop all Swarms and close any remaining open worker handles on plugin unload. */
  async dispose(): Promise<void> {
    const allSwarms = [...this.swarms.values()]
    await Promise.allSettled(
      allSwarms.map(async (rt) => {
        if (rt.status === 'running' || rt.status === 'paused') {
          await this.stopSwarm(rt.id)
          return
        }
        // Also close any lingering handles on completed/stopped swarms without altering their status.
        const openWorkers = [...rt.workers.values()].filter((w) => w.handle !== undefined)
        if (openWorkers.length === 0) return
        await Promise.allSettled(
          openWorkers.map((w) =>
            this.haltWorker(rt, w, w.snapshot.state === 'killed' ? 'killed' : 'stopped', false),
          ),
        )
        this.boardServer?.revokeSwarm(rt.id)
      }),
    )
  }

  // ── Internal helpers ───────────────────────────────────────────────────────

  private hydrateFromStorage(): void {
    const storedSwarms = this.options.storage.listSwarms()
    for (const record of storedSwarms) {
      const cfg = record.config
      const threads = Array.isArray(cfg['threads']) ? (cfg['threads'] as SwarmThread[]) : []
      const coordinatorHarnessId =
        typeof cfg['coordinatorHarnessId'] === 'string' ? cfg['coordinatorHarnessId'] : 'dsh-native'
      const sourceCwd = typeof cfg['sourceCwd'] === 'string' ? cfg['sourceCwd'] : process.cwd()
      const boardHead = this.options.storage.getMaxBoardSeq(record.id)
      const restoredStatus: SwarmStatus =
        record.status === 'running' || record.status === 'paused'
          ? 'stopped'
          : (record.status as SwarmStatus)

      const rt: SwarmRuntime = {
        id: record.id,
        sessionId: record.sessionId ?? record.id,
        title: record.title,
        goal: record.goal,
        status: restoredStatus,
        coordinatorHarnessId,
        sourceCwd,
        threads,
        workers: new Map(),
        pendingPermissions: new Map(),
        boardHead,
        createdAt: toTimestampMs(record.createdAt),
        updatedAt: toTimestampMs(record.updatedAt),
        ...(cfg['engineConfig'] && typeof cfg['engineConfig'] === 'object'
          ? { configSnapshot: cfg['engineConfig'] as SessionEngineConfig }
          : {}),
      }

      const storedWorkers = this.options.storage.listWorkers(record.id)
      for (const wRec of storedWorkers) {
        const meta = wRec.meta
        const rawState = wRec.state as SwarmWorkerState
        const restoredState: SwarmWorkerState =
          rawState === 'spawning' || rawState === 'working' || rawState === 'waiting_permission' || rawState === 'waiting'
            ? 'stopped'
            : rawState

        const snapshot: SwarmWorkerSnapshot = {
          id: wRec.id,
          swarmId: wRec.swarmId,
          name: typeof meta['name'] === 'string' ? meta['name'] : wRec.role,
          role: wRec.role,
          harnessId: wRec.harnessId,
          harnessName: typeof meta['harnessName'] === 'string' ? meta['harnessName'] : wRec.harnessId,
          transport: (typeof meta['transport'] === 'string' ? meta['transport'] : 'acp-stdio') as HarnessTransport,
          state: restoredState,
          ...(typeof meta['model'] === 'string' ? { model: meta['model'] } : {}),
          ...(typeof meta['effort'] === 'string' ? { effort: meta['effort'] } : {}),
          ...(typeof meta['permissionPolicy'] === 'string'
            ? { permissionPolicy: meta['permissionPolicy'] as PermissionPolicy }
            : {}),
          worktreePolicy: (typeof meta['worktreePolicy'] === 'string'
            ? meta['worktreePolicy']
            : 'inherit') as WorktreePolicy,
          cwd: wRec.worktreePath ?? (typeof meta['cwd'] === 'string' ? meta['cwd'] : sourceCwd),
          isWorktree: meta['isWorktree'] === true,
          ...(typeof meta['worktreeBranch'] === 'string' ? { worktreeBranch: meta['worktreeBranch'] } : {}),
          ...(typeof meta['worktreeWarning'] === 'string' ? { worktreeWarning: meta['worktreeWarning'] } : {}),
          ...(wRec.externalSessionId !== undefined ? { externalSessionId: wRec.externalSessionId } : {}),
          lastMessageSeq: typeof meta['lastMessageSeq'] === 'number' ? meta['lastMessageSeq'] : boardHead,
          startedAt: typeof meta['startedAt'] === 'number' ? meta['startedAt'] : toTimestampMs(wRec.updatedAt),
          updatedAt: toTimestampMs(wRec.updatedAt),
          turnCount: typeof meta['turnCount'] === 'number' ? meta['turnCount'] : 0,
          ...(sanitizeTokenUsage(meta['usage']) !== undefined
            ? { usage: sanitizeTokenUsage(meta['usage'])! }
            : {}),
          ...(typeof meta['error'] === 'string' ? { error: meta['error'] } : {}),
          pendingPermissionCount: 0,
        }

        const workerRt: WorkerRuntime = {
          snapshot,
          ...(typeof meta['repoRoot'] === 'string' ? { repoRoot: meta['repoRoot'] } : {}),
          pendingPrompts: [],
          postedDuringTurn: false,
          wakeupCount: 0,
          traces: [],
          streamingTraceByKind: {},
        }
        rt.workers.set(wRec.id, workerRt)
        if (restoredState !== rawState) {
          this.persistWorker(workerRt)
        }
      }

      if (restoredStatus !== record.status) {
        this.persistSwarm(rt)
      }

      this.swarms.set(rt.id, rt)
      if (record.sessionId && !this.sessionToSwarmId.has(record.sessionId)) {
        this.sessionToSwarmId.set(record.sessionId, rt.id)
      }
    }
  }

  private findRuntimeBySession(sessionId: string): SwarmRuntime | undefined {
    const mappedId = this.sessionToSwarmId.get(sessionId)
    if (mappedId !== undefined) {
      const rt = this.swarms.get(mappedId)
      if (rt) return rt
    }
    for (const rt of this.swarms.values()) {
      if (rt.sessionId === sessionId) {
        this.sessionToSwarmId.set(sessionId, rt.id)
        return rt
      }
    }
    return undefined
  }

  private isSwarmStopped(rt: SwarmRuntime): boolean {
    return rt.status === 'stopped'
  }

  private requireSwarm(swarmId: string): SwarmRuntime {
    const rt = this.swarms.get(swarmId)
    if (!rt) {
      throw new Error(`SwarmOrchestrator: swarm "${swarmId}" not found`)
    }
    return rt
  }

  private requireWorker(rt: SwarmRuntime, workerIdOrName: string): WorkerRuntime {
    const direct = rt.workers.get(workerIdOrName)
    if (direct) return direct
    const normalized = workerIdOrName.trim().toLowerCase().replace(/^@/, '')
    for (const worker of rt.workers.values()) {
      if (worker.snapshot.name.toLowerCase() === normalized) {
        return worker
      }
    }
    throw new Error(`SwarmOrchestrator: worker "${workerIdOrName}" not found in swarm "${rt.id}"`)
  }

  private allocateUniqueWorkerName(rt: SwarmRuntime, rawName: string): string {
    const base = sanitizeWorkerName(rawName, 'worker')
    const existingNames = new Set(
      [...rt.workers.values()].map((w) => w.snapshot.name.toLowerCase()),
    )
    if (!existingNames.has(base)) return base
    for (let suffix = 2; suffix < 100; suffix += 1) {
      const candidate = `${base.slice(0, 21)}-${suffix}`
      if (!existingNames.has(candidate)) return candidate
    }
    return `${base.slice(0, 18)}-${randomUUID().slice(0, 4)}`
  }

  private resolveParticipants(config?: SessionEngineConfig): readonly TeamParticipantConfig[] {
    if (config?.participants && config.participants.length > 0) {
      return config.participants
    }
    if (config?.teamPresetId) {
      const preset = this.options.storage.getTeamPreset(config.teamPresetId)
      if (preset && preset.participants.length > 0) {
        return preset.participants
      }
    }
    return []
  }

  private buildParticipantBrief(
    title: string,
    goal: string,
    workerName: string,
    participant: TeamParticipantConfig,
  ): string {
    const lines = [
      `You are Swarm worker @${workerName} (role: ${participant.roleName || participant.harnessId}) working on: ${title}`,
      `Overall Swarm Goal: ${goal}`,
    ]
    if (participant.rolePrompt?.trim()) {
      lines.push(`Role instructions: ${participant.rolePrompt.trim()}`)
    }
    lines.push(
      'Coordinate with the team on the shared Swarm board using `board_read`, `board_post`, `publish_artifact`, and `swarm_status`.',
      'Prefix your final deliverable post with `@coordinator [done] <summary>`.',
    )
    return lines.join('\n\n')
  }

  private formatWorkerInitialBrief(
    rt: SwarmRuntime,
    worker: SwarmWorkerSnapshot,
    brief: string,
  ): string {
    return [
      `[Swarm "${rt.title}" · Worker @${worker.name} · Role: ${worker.role}]`,
      `Workspace: ${worker.cwd}${worker.worktreeBranch ? ` (branch: ${worker.worktreeBranch})` : ''}`,
      '',
      brief.trim(),
      '',
      'Use `board_read` / `board_post` / `publish_artifact` / `swarm_status` to coordinate with peers.',
      'Address peers by `@name` when handing off, and prefix your final deliverable with `@coordinator [done]`.',
    ].join('\n')
  }

  private getBoardServerUrl(): string | undefined {
    if (!this.boardServer) return undefined
    if (this.boardServer.isRunning === false) return undefined
    try {
      const raw = this.boardServer.getUrl?.() ?? this.boardServer.url ?? undefined
      return typeof raw === 'string' && raw.length > 0 ? raw : undefined
    } catch {
      return undefined
    }
  }

  private resolveBoardAttachmentForWorker(
    transport: HarnessTransport,
    capabilities: HarnessCapabilities | undefined,
    workerToken: string | undefined,
  ): ResolvedWorkerBoardAttachment {
    if (transport === 'dsh-native') {
      return {}
    }
    const serverUrl = this.getBoardServerUrl()
    if (!serverUrl || !workerToken) {
      return {}
    }

    const attachment = resolveBoardAttachment({
      capabilities,
      transport,
      serverUrl,
      workerToken,
      stdioProxyPath: this.helperPaths.stdioProxyPath ?? '',
      piExtensionPath: this.helperPaths.piExtensionPath ?? '',
    })

    switch (attachment.kind) {
      case 'in-process':
        return {}
      case 'pi-extension':
        return {
          ...(attachment.extensionPath ? { extraArgs: attachment.extraArgs } : {}),
          extraEnv: attachment.extraEnv,
        }
      case 'acp-http':
        return { mcpServers: [attachment.mcpServer] }
      case 'acp-stdio':
        return this.helperPaths.stdioProxyPath ? { mcpServers: [attachment.mcpServer] } : {}
    }
  }

  private enqueueWorkerPrompt(rt: SwarmRuntime, worker: WorkerRuntime, prompt: string): void {
    if (worker.snapshot.state === 'killed' || !worker.handle) return
    worker.pendingPrompts.push(prompt)
    if (worker.activeTurnPromise === undefined) {
      worker.activeTurnPromise = this.drainWorkerPrompts(rt, worker).finally(() => {
        worker.activeTurnPromise = undefined
      })
    }
  }

  private async drainWorkerPrompts(rt: SwarmRuntime, worker: WorkerRuntime): Promise<void> {
    while (worker.pendingPrompts.length > 0) {
      if (worker.snapshot.state === 'killed' || worker.snapshot.state === 'stopped' && !worker.handle) {
        worker.pendingPrompts.length = 0
        break
      }
      const nextPrompt = worker.pendingPrompts.shift()
      if (nextPrompt === undefined || !worker.handle) break

      const abort = new AbortController()
      worker.activeTurnAbort = abort
      worker.postedDuringTurn = false
      worker.streamingTraceByKind = {}
      worker.snapshot = {
        ...worker.snapshot,
        state: 'working',
        turnCount: worker.snapshot.turnCount + 1,
        error: undefined,
        updatedAt: Date.now(),
      }
      this.persistWorker(worker)
      this.emitSwarmUpdated(rt)

      try {
        const result = await worker.handle.prompt(nextPrompt, abort.signal)
        worker.streamingTraceByKind = {}

        if (result.usage !== undefined) {
          const mergedUsage = mergeTokenUsage(worker.snapshot.usage, result.usage)
          if (mergedUsage !== undefined) {
            worker.snapshot = {
              ...worker.snapshot,
              usage: mergedUsage,
              updatedAt: Date.now(),
            }
          }
        }

        if (result.text.trim().length > 0 && !this.hasRecentMessageTrace(worker, result.text)) {
          this.pushTrace(rt, worker, {
            kind: 'message',
            text: result.text,
          })
        }

        if (result.stopReason === 'error') {
          const errText = result.error ?? 'Worker turn ended with error'
          worker.snapshot = {
            ...worker.snapshot,
            state: 'error',
            error: errText,
            updatedAt: Date.now(),
          }
          this.pushTrace(rt, worker, { kind: 'error', title: 'Turn error', text: errText })
        } else if (abort.signal.aborted || result.stopReason === 'cancelled') {
          if (worker.snapshot.state !== 'killed') {
            worker.snapshot = { ...worker.snapshot, state: 'stopped', updatedAt: Date.now() }
          }
        } else {
          // If the worker produced a substantive reply without calling `board_post`,
          // mirror it to the shared board so Coordinator & Dashboard always observe completion.
          if (!worker.postedDuringTurn && result.text.trim().length > 0 && rt.status === 'running') {
            this.postBoardMessage({
              swarmId: rt.id,
              sender: worker.snapshot.name,
              text: result.text.trim(),
            })
          }
          if (worker.snapshot.state !== 'killed' && worker.snapshot.state !== 'stopped') {
            worker.snapshot = { ...worker.snapshot, state: 'waiting', updatedAt: Date.now() }
          }
        }
      } catch (error: unknown) {
        worker.streamingTraceByKind = {}
        if (abort.signal.aborted) {
          if (worker.snapshot.state !== 'killed') {
            worker.snapshot = { ...worker.snapshot, state: 'stopped', updatedAt: Date.now() }
          }
        } else {
          const errMsg = error instanceof Error ? error.message : String(error)
          worker.snapshot = {
            ...worker.snapshot,
            state: 'error',
            error: errMsg,
            updatedAt: Date.now(),
          }
          this.pushTrace(rt, worker, { kind: 'error', title: 'Worker execution failed', text: errMsg })
        }
      } finally {
        worker.activeTurnAbort = undefined
        this.persistWorker(worker)
        this.syncSwarmCompletionState(rt)
        this.persistSwarm(rt)
        this.emitSwarmUpdated(rt)
      }
    }
  }

  private hasRecentMessageTrace(worker: WorkerRuntime, text: string): boolean {
    const last = worker.traces.at(-1)
    return last !== undefined && last.kind === 'message' && last.text?.trim() === text.trim()
  }

  private wakeMentionedWorkers(rt: SwarmRuntime, trigger: BoardMessage): void {
    const senderLower = trigger.sender.toLowerCase()
    const isAll = trigger.mentions.includes('all')

    for (const worker of rt.workers.values()) {
      const state = worker.snapshot.state
      if (state === 'killed' || state === 'stopped' || state === 'error') continue
      if (!worker.handle && state !== 'spawning') continue
      const nameLower = worker.snapshot.name.toLowerCase()
      if (nameLower === senderLower) continue
      if (!isAll && !trigger.mentions.includes(nameLower)) continue

      if (worker.wakeupCount >= this.maxMentionWakeupsPerWorker) {
        this.pushTrace(rt, worker, {
          kind: 'status',
          title: 'Wakeup cap reached',
          text: `Paused auto-wakeup after ${this.maxMentionWakeupsPerWorker} board mentions; steer manually to resume.`,
        })
        continue
      }
      worker.wakeupCount += 1

      const unread = this.listBoardMessages(rt.id, worker.snapshot.lastMessageSeq, 50)
      const batch = unread.length > 0 ? unread : [trigger]
      const latestSeq = batch.at(-1)?.seq ?? trigger.seq
      worker.snapshot = {
        ...worker.snapshot,
        lastMessageSeq: Math.max(worker.snapshot.lastMessageSeq, latestSeq),
        updatedAt: Date.now(),
      }
      this.persistWorker(worker)

      const formattedFeed = batch
        .map((m) => `#${m.seq} @${m.sender}: ${m.text}`)
        .join('\n')

      const wakeupPrompt = [
        `[Swarm Board Update — mentioned by @${trigger.sender} in #${trigger.seq}]`,
        formattedFeed,
        '',
        `Respond via \`board_post\` addressing @${trigger.sender} (or @coordinator). Prefix final deliverables with \`[done]\`.`,
      ].join('\n')

      if (!worker.handle && state === 'spawning') {
        // Buffer wakeup until openSession() completes so mentions arriving during spawn are never lost.
        worker.pendingPrompts.push(wakeupPrompt)
      } else {
        this.enqueueWorkerPrompt(rt, worker, wakeupPrompt)
      }
    }
  }

  private handleWorkerAgentEvent(
    rt: SwarmRuntime,
    worker: WorkerRuntime,
    event: NormalizedAgentEvent,
  ): void {
    const ts = toTimestampMs(event.timestamp)
    switch (event.type) {
      case 'thought_chunk': {
        if (!event.text) return
        const existing = worker.streamingTraceByKind.thought
        if (existing !== undefined) {
          const updated: SwarmWorkerTraceItem = {
            ...existing,
            text: `${existing.text ?? ''}${event.text}`,
            timestamp: ts,
          }
          worker.streamingTraceByKind.thought = updated
          this.replaceOrPushTrace(rt, worker, updated)
        } else {
          const item = this.pushTrace(rt, worker, {
            kind: 'thought',
            text: event.text,
            timestamp: ts,
          })
          worker.streamingTraceByKind.thought = item
        }
        break
      }
      case 'message_chunk': {
        if (!event.text) return
        const existing = worker.streamingTraceByKind.message
        if (existing !== undefined) {
          const updated: SwarmWorkerTraceItem = {
            ...existing,
            text: `${existing.text ?? ''}${event.text}`,
            timestamp: ts,
          }
          worker.streamingTraceByKind.message = updated
          this.replaceOrPushTrace(rt, worker, updated)
        } else {
          const item = this.pushTrace(rt, worker, {
            kind: 'message',
            text: event.text,
            timestamp: ts,
          })
          worker.streamingTraceByKind.message = item
        }
        break
      }
      case 'tool_call': {
        worker.streamingTraceByKind = {}
        let inputPreview: string | undefined
        if (event.rawInput !== undefined) {
          try {
            inputPreview = typeof event.rawInput === 'string'
              ? event.rawInput
              : JSON.stringify(event.rawInput)
          } catch {
            inputPreview = undefined
          }
        }
        this.pushTrace(rt, worker, {
          kind: 'tool_call',
          toolCallId: event.toolCallId,
          toolKind: event.kind,
          title: event.title,
          status: event.status,
          ...(inputPreview !== undefined ? { text: inputPreview.slice(0, 600) } : {}),
          timestamp: ts,
        })
        break
      }
      case 'tool_call_update': {
        const outputPreview =
          typeof event.rawOutput === 'string'
            ? event.rawOutput.slice(0, 600)
            : event.rawOutput !== undefined
              ? (() => {
                  try {
                    return JSON.stringify(event.rawOutput).slice(0, 600)
                  } catch {
                    return undefined
                  }
                })()
              : undefined
        const existingIdx = worker.traces.findLastIndex(
          (item) => item.kind === 'tool_call' && item.toolCallId === event.toolCallId,
        )
        if (existingIdx !== -1) {
          const prev = worker.traces[existingIdx]!
          const updated: SwarmWorkerTraceItem = {
            ...prev,
            ...(event.title !== undefined ? { title: event.title } : {}),
            ...(event.kind !== undefined ? { toolKind: event.kind } : {}),
            ...(event.status !== undefined ? { status: event.status } : {}),
            ...(outputPreview !== undefined ? { text: outputPreview } : {}),
            ...(event.diff !== undefined ? { diff: event.diff } : {}),
            timestamp: ts,
          }
          worker.traces[existingIdx] = updated
          this.emit({ type: 'swarm.worker.trace', swarmId: rt.id, workerId: worker.snapshot.id, item: updated })
        } else {
          this.pushTrace(rt, worker, {
            kind: 'tool_call',
            toolCallId: event.toolCallId,
            ...(event.title !== undefined ? { title: event.title } : {}),
            ...(event.kind !== undefined ? { toolKind: event.kind } : {}),
            ...(event.status !== undefined ? { status: event.status } : {}),
            ...(outputPreview !== undefined ? { text: outputPreview } : {}),
            ...(event.diff !== undefined ? { diff: event.diff } : {}),
            timestamp: ts,
          })
        }
        break
      }
      case 'plan': {
        const summary = event.entries.map((e) => `[${e.status}] ${e.content}`).join('\n')
        this.pushTrace(rt, worker, {
          kind: 'plan',
          title: 'Plan update',
          text: summary,
          timestamp: ts,
        })
        break
      }
      case 'usage_update': {
        // Apply ONLY context-window occupancy (`contextUsed` / `contextSize`) on live `usage_update`
        // so cumulative billed turn tokens are merged exactly once when `handle.prompt()` resolves.
        const ctxUsed = safeNonNegTokenCount(event.usage.contextUsed)
        const ctxSize = safeNonNegTokenCount(event.usage.contextSize)
        if (ctxUsed !== undefined || ctxSize !== undefined) {
          const prev = worker.snapshot.usage
          if (prev?.contextUsed !== ctxUsed || prev?.contextSize !== ctxSize) {
            const nextUsage = mergeTokenUsage(prev, {
              ...(ctxUsed !== undefined ? { contextUsed: ctxUsed } : {}),
              ...(ctxSize !== undefined ? { contextSize: ctxSize } : {}),
            })
            if (nextUsage !== undefined) {
              worker.snapshot = {
                ...worker.snapshot,
                usage: nextUsage,
                updatedAt: ts,
              }
              this.persistWorker(worker)
              this.emitSwarmUpdated(rt)
            }
          }
        }
        break
      }
      case 'error': {
        this.pushTrace(rt, worker, {
          kind: 'error',
          title: 'Harness error',
          text: event.message,
          timestamp: ts,
        })
        break
      }
      default:
        break
    }
  }

  private async handleWorkerPermissionRequest(
    rt: SwarmRuntime,
    worker: WorkerRuntime,
    policy: PermissionPolicy,
    request: PermissionRequest,
  ): Promise<PermissionDecision> {
    const signal = worker.activeTurnAbort?.signal
    return this.options.permissionBroker.request(
      {
        harnessId: request.harnessId,
        sessionId: request.sessionId,
        workerId: worker.snapshot.id,
        ...(request.toolCallId !== undefined ? { toolCallId: request.toolCallId } : {}),
        title: request.title,
        toolKind: request.toolKind,
        ...(request.rawInput !== undefined ? { rawInput: request.rawInput } : {}),
        options: request.options,
      },
      policy,
      {
        signal,
        onPending: (pendingReq) => {
          rt.pendingPermissions.set(pendingReq.requestId, pendingReq)
          worker.snapshot = {
            ...worker.snapshot,
            state: 'waiting_permission',
            pendingPermissionCount: worker.snapshot.pendingPermissionCount + 1,
            updatedAt: Date.now(),
          }
          this.persistWorker(worker)
          this.pushTrace(rt, worker, {
            kind: 'permission',
            title: `Approval needed: ${pendingReq.title}`,
            toolKind: pendingReq.toolKind,
            status: 'pending',
            text: `Permission request ${pendingReq.requestId} (${pendingReq.toolKind})`,
          })
          this.emit({ type: 'swarm.permission.requested', swarmId: rt.id, request: pendingReq })
          this.emitSwarmUpdated(rt)
        },
        onResolved: (requestId, decision) => {
          rt.pendingPermissions.delete(requestId)
          const nextPending = Math.max(0, worker.snapshot.pendingPermissionCount - 1)
          const nextState: SwarmWorkerState =
            worker.snapshot.state === 'killed' || worker.snapshot.state === 'stopped'
              ? worker.snapshot.state
              : nextPending > 0
                ? 'waiting_permission'
                : worker.activeTurnPromise !== undefined
                  ? 'working'
                  : 'waiting'
          worker.snapshot = {
            ...worker.snapshot,
            state: nextState,
            pendingPermissionCount: nextPending,
            updatedAt: Date.now(),
          }
          this.persistWorker(worker)
          this.pushTrace(rt, worker, {
            kind: 'permission',
            title: `Approval ${decision.outcome}`,
            status: decision.outcome,
            text: decision.outcome === 'selected' ? `Selected option: ${decision.optionId}` : (decision.reason ?? 'cancelled'),
          })
          this.emit({ type: 'swarm.permission.resolved', swarmId: rt.id, requestId })
          this.emitSwarmUpdated(rt)
        },
      },
    )
  }

  private async haltWorker(
    rt: SwarmRuntime,
    worker: WorkerRuntime,
    targetState: 'stopped' | 'killed',
    cleanupWorktree: boolean,
  ): Promise<void> {
    // Mark halted immediately so concurrent `spawnWorker()` / `wakeMentionedWorkers()` observe it right away.
    worker.snapshot = {
      ...worker.snapshot,
      state: targetState,
      pendingPermissionCount: 0,
      updatedAt: Date.now(),
    }
    worker.pendingPrompts.length = 0
    worker.activeTurnAbort?.abort(targetState)

    // Cancel any pending permission prompts belonging to this worker
    for (const [reqId, req] of [...rt.pendingPermissions]) {
      if (req.workerId === worker.snapshot.id) {
        this.options.permissionBroker.cancel(reqId, `worker_${targetState}`)
      }
    }

    // Always close and release live handles, native session bindings, and board tokens on BOTH stop & kill.
    const handle = worker.handle
    worker.handle = undefined
    if (worker.snapshot.externalSessionId) {
      this.workerSessionBindings.delete(worker.snapshot.externalSessionId)
    }
    if (worker.boardToken !== undefined) {
      this.boardServer?.revokeToken(worker.boardToken)
      worker.boardToken = undefined
    }

    if (handle !== undefined) {
      await handle.cancel().catch(() => {})
      await handle.close().catch(() => {})
    }

    if (worker.activeTurnPromise !== undefined) {
      await worker.activeTurnPromise.catch(() => {})
    }

    if (targetState === 'killed' && cleanupWorktree && worker.snapshot.isWorktree && worker.repoRoot) {
      await this.options.worktreeManager
        .cleanupWorktree(worker.repoRoot, worker.snapshot.cwd, worker.snapshot.worktreeBranch)
        .catch(() => {})
    }

    worker.snapshot = {
      ...worker.snapshot,
      state: targetState,
      pendingPermissionCount: 0,
      updatedAt: Date.now(),
    }
    this.persistWorker(worker)
    this.syncSwarmCompletionState(rt)
    this.persistSwarm(rt)
    this.pushTrace(rt, worker, {
      kind: 'status',
      title: targetState === 'killed' ? 'Worker killed' : 'Worker stopped',
    })
    this.emitSwarmUpdated(rt)
  }

  /**
   * Automatically transition a running Swarm to `'completed'` once every planned
   * workstream thread is `'done'` and zero workers remain active.
   */
  private syncSwarmCompletionState(rt: SwarmRuntime): void {
    if (rt.status !== 'running' || rt.threads.length === 0) return
    if (!rt.threads.every((t) => t.status === 'done')) return
    const hasActiveWorker = [...rt.workers.values()].some(
      (w) =>
        w.snapshot.state === 'spawning'
        || w.snapshot.state === 'working'
        || w.snapshot.state === 'waiting'
        || w.snapshot.state === 'waiting_permission',
    )
    if (!hasActiveWorker) {
      rt.status = 'completed'
      rt.updatedAt = Date.now()
    }
  }

  private pushTrace(
    rt: SwarmRuntime,
    worker: WorkerRuntime,
    input: Omit<SwarmWorkerTraceItem, 'id' | 'workerId' | 'timestamp'> & { readonly timestamp?: number },
  ): SwarmWorkerTraceItem {
    const item: SwarmWorkerTraceItem = {
      id: `tr_${randomUUID().slice(0, 8)}`,
      workerId: worker.snapshot.id,
      kind: input.kind,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
      ...(input.toolKind !== undefined ? { toolKind: input.toolKind } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.diff !== undefined ? { diff: input.diff } : {}),
      timestamp: input.timestamp ?? Date.now(),
    }
    worker.traces.push(item)
    if (worker.traces.length > this.maxTracesPerWorker) {
      worker.traces.splice(0, worker.traces.length - this.maxTracesPerWorker)
    }
    this.emit({ type: 'swarm.worker.trace', swarmId: rt.id, workerId: worker.snapshot.id, item })
    return item
  }

  private replaceOrPushTrace(
    rt: SwarmRuntime,
    worker: WorkerRuntime,
    updated: SwarmWorkerTraceItem,
  ): void {
    const idx = worker.traces.findLastIndex((t) => t.id === updated.id)
    if (idx !== -1) {
      worker.traces[idx] = updated
    } else {
      worker.traces.push(updated)
      if (worker.traces.length > this.maxTracesPerWorker) {
        worker.traces.splice(0, worker.traces.length - this.maxTracesPerWorker)
      }
    }
    this.emit({ type: 'swarm.worker.trace', swarmId: rt.id, workerId: worker.snapshot.id, item: updated })
  }

  private toSwarmSnapshot(rt: SwarmRuntime): SwarmSnapshot {
    const workers = [...rt.workers.values()].map((w) => ({ ...w.snapshot }))
    const usage = aggregateSwarmTokenUsage(workers)
    return {
      id: rt.id,
      sessionId: rt.sessionId,
      title: rt.title,
      goal: rt.goal,
      status: rt.status,
      coordinatorHarnessId: rt.coordinatorHarnessId,
      sourceCwd: rt.sourceCwd,
      threads: rt.threads.map((t) => ({ ...t, workerNames: [...t.workerNames] })),
      workers,
      pendingPermissions: [...rt.pendingPermissions.values()],
      boardHead: rt.boardHead,
      ...(usage !== undefined ? { usage } : {}),
      createdAt: rt.createdAt,
      updatedAt: rt.updatedAt,
    }
  }

  private persistSwarm(rt: SwarmRuntime): void {
    const record: SwarmRecord = {
      id: rt.id,
      sessionId: rt.sessionId,
      title: rt.title,
      goal: rt.goal,
      status: rt.status,
      config: {
        coordinatorHarnessId: rt.coordinatorHarnessId,
        sourceCwd: rt.sourceCwd,
        threads: rt.threads,
        ...(rt.configSnapshot !== undefined ? { engineConfig: rt.configSnapshot } : {}),
      },
      createdAt: new Date(rt.createdAt).toISOString(),
      updatedAt: new Date(rt.updatedAt).toISOString(),
    }
    this.options.storage.saveSwarm(record)
  }

  private persistWorker(worker: WorkerRuntime): void {
    const snap = worker.snapshot
    const record: SwarmWorkerRecord = {
      id: snap.id,
      swarmId: snap.swarmId,
      harnessId: snap.harnessId,
      ...(snap.externalSessionId !== undefined ? { externalSessionId: snap.externalSessionId } : {}),
      role: snap.role,
      state: snap.state,
      worktreePath: snap.cwd,
      meta: {
        name: snap.name,
        harnessName: snap.harnessName,
        transport: snap.transport,
        ...(snap.model !== undefined ? { model: snap.model } : {}),
        ...(snap.effort !== undefined ? { effort: snap.effort } : {}),
        ...(snap.permissionPolicy !== undefined ? { permissionPolicy: snap.permissionPolicy } : {}),
        worktreePolicy: snap.worktreePolicy,
        cwd: snap.cwd,
        isWorktree: snap.isWorktree,
        ...(snap.worktreeBranch !== undefined ? { worktreeBranch: snap.worktreeBranch } : {}),
        ...(snap.worktreeWarning !== undefined ? { worktreeWarning: snap.worktreeWarning } : {}),
        ...(worker.repoRoot !== undefined ? { repoRoot: worker.repoRoot } : {}),
        lastMessageSeq: snap.lastMessageSeq,
        startedAt: snap.startedAt,
        turnCount: snap.turnCount,
        ...(snap.usage !== undefined ? { usage: snap.usage } : {}),
        ...(snap.error !== undefined ? { error: snap.error } : {}),
      },
      updatedAt: new Date(snap.updatedAt).toISOString(),
    }
    this.options.storage.saveWorker(record)
  }

  private emit(event: SwarmWsEvent): void {
    try {
      this.onEvent?.(event)
    } catch {
      // Non-fatal; never let transport listener errors interrupt orchestration.
    }
  }

  private emitSwarmUpdated(rt: SwarmRuntime): void {
    this.emit({ type: 'swarm.updated', swarm: this.toSwarmSnapshot(rt) })
  }
}
