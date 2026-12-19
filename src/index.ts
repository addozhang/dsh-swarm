/**
 * Host Cordis plugin entrypoint for `dsh-swarm`.
 *
 * Composes the DSH-agnostic core (`SwarmStorage`, `HarnessRegistry`, `AcpDriver`,
 * `PiRpcDriver`, `WorktreeManager`, `PermissionBroker`) with the thin DSH
 * anti-corruption bridges (`DshCredentialBridge`, `DshNativeDriver`,
 * `SwarmTransport`, `probeHostCompat`), and exposes `ctx.harnessRegistry` for
 * Tier-2 third-party plugin extensions.
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent, AgentRegistry, ModelSelection } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import Schema from '@deepseek-ai/schemastery'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AcpDriver } from './core/harness/acp-driver.ts'
import { PermissionBroker } from './core/harness/permissions.ts'
import { PiRpcDriver } from './core/harness/pi-rpc-driver.ts'
import { DEFAULT_IDLE_TTL_MS, DEFAULT_MAX_CONCURRENCY } from './core/harness/presets.ts'
import { DEFAULT_ACP_REGISTRY_URL, HarnessRegistry } from './core/harness/registry.ts'
import type {
  CompatBridgeStatus,
  CompatReport,
  CredentialStatus,
  HarnessDriver,
  HarnessPresetDescriptor,
  HarnessTransport,
  PermissionPolicy,
  SessionEngineConfig,
  WorktreePolicy,
} from './core/harness/types.ts'
import { resolveDefaultDbPath, SwarmStorage } from './core/storage/db.ts'
import { BoardServer } from './core/swarm/board-server.ts'
import { SwarmOrchestrator } from './core/swarm/orchestrator.ts'
import { resolveDefaultWorktreeBaseDir, WorktreeManager } from './core/swarm/worktree.ts'
import { probeHostCompat } from './host/dsh-bridge/compat.ts'
import { CoordinatorToolsBridge } from './host/dsh-bridge/coordinator-tools.ts'
import { DshCredentialBridge } from './host/dsh-bridge/credentials.ts'
import { DshNativeDriver } from './host/dsh-bridge/dsh-native-driver.ts'
import {
  HARNESS_PROVIDER_PREFIX,
  resolveSyntheticModelSelection,
  SyntheticHarnessLlmBridge,
  type SyntheticModelSelection,
} from './host/dsh-bridge/synthetic-llm.ts'
import { SwarmTransport, type SwarmRpcHandlers } from './host/dsh-bridge/transport.ts'

export * from './core/harness/types.ts'
export { HarnessRegistry } from './core/harness/registry.ts'
export { SwarmStorage } from './core/storage/db.ts'
export { BoardServer } from './core/swarm/board-server.ts'
export { SwarmOrchestrator } from './core/swarm/orchestrator.ts'
export { WorktreeManager } from './core/swarm/worktree.ts'
export { PermissionBroker } from './core/harness/permissions.ts'

export const name = 'dsh-swarm'

export const Config = Schema.object({
  stateDir: Schema.string()
    .description('Directory storing dsh-swarm SQLite state and worktrees (defaults to $DSH_HOME/dsh-swarm).'),
  defaultIdleTtlMs: Schema.natural()
    .default(DEFAULT_IDLE_TTL_MS)
    .volatile()
    .description('Idle timeout in milliseconds before pooled harness processes are evicted.'),
  defaultMaxConcurrency: Schema.natural()
    .default(DEFAULT_MAX_CONCURRENCY)
    .volatile()
    .description('Default maximum concurrent sessions per harness.'),
  defaultPermissionPolicy: Schema.union(['ask', 'auto-safe', 'auto-edit', 'yolo'] as const)
    .default('auto-safe')
    .volatile()
    .description('Default permission policy applied to newly configured harnesses.'),
  defaultWorktreePolicy: Schema.union(['inherit', 'share', 'branch'] as const)
    .default('branch')
    .volatile()
    .description('Default workspace isolation policy for swarm workers.'),
  acpRegistryUrl: Schema.string()
    .default(DEFAULT_ACP_REGISTRY_URL)
    .volatile()
    .description('URL of the ACP Agent Registry index JSON.'),
})

export type SwarmPluginConfig = ReturnType<typeof Config>

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Public Tier-2 service allowing external plugins to register custom drivers & harness presets. */
    harnessRegistry: HarnessRegistryService
  }
}

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    /** Per-session harness/super-agent selection mirrored into the DSH session log. */
    'plugin:dsh-swarm/engine-config': SessionEngineConfig
  }
}

/**
 * Cordis Service facade over `HarnessRegistry` so Tier-2 plugins can register
 * custom `HarnessDriver`s or `HarnessPresetDescriptor`s with automatic Cordis
 * effect disposal on plugin unload.
 */
export class HarnessRegistryService extends Service {
  constructor(
    ctx: Context,
    readonly registry: HarnessRegistry,
    readonly worktreeManager: WorktreeManager,
    readonly permissionBroker: PermissionBroker,
    readonly storage: SwarmStorage,
    readonly orchestrator: SwarmOrchestrator,
    private readonly getCompatFn: () => CompatReport,
    private readonly ensureSyntheticModelFn?: (harnessId: string, modelId: string) => void,
    private readonly syncCoordinatorToolsFn?: (agent: Agent) => void,
  ) {
    super(ctx, 'harnessRegistry')
  }

  /** Register a Tier-2 protocol driver scoped to the calling plugin's lifetime. */
  registerDriver(driver: HarnessDriver): () => void
  registerDriver(transport: HarnessTransport, driver: HarnessDriver): () => void
  registerDriver(first: HarnessDriver | HarnessTransport, second?: HarnessDriver): () => void {
    return this.ctx.effect(() => {
      if (typeof first === 'string') {
        return this.registry.registerDriver(first, second!)
      }
      return this.registry.registerDriver(first)
    }, 'harnessRegistry.registerDriver()')
  }

  /** Register a Tier-1/Tier-2 harness preset descriptor scoped to the calling plugin's lifetime. */
  registerPreset(preset: HarnessPresetDescriptor): () => void {
    return this.ctx.effect(() => this.registry.registerPreset(preset), 'harnessRegistry.registerPreset()')
  }

  /** Return the current DSH Host compatibility snapshot. */
  compat(): CompatReport {
    return this.getCompatFn()
  }

  /** Ensure a session-selected model ID is registered in the synthetic LLM catalog. */
  ensureSyntheticModel(harnessId: string, modelId: string): void {
    this.ensureSyntheticModelFn?.(harnessId, modelId)
  }

  /** Synchronize Coordinator / in-process Swarm Worker tools on a live DSH Agent. */
  syncCoordinatorTools(agent: Agent): void {
    this.syncCoordinatorToolsFn?.(agent)
  }
}

const ENTRY_DIR = dirname(fileURLToPath(import.meta.url))

function resolveBuiltHelperPath(filename: string): string {
  const candidates = [
    resolve(ENTRY_DIR, filename),
    resolve(ENTRY_DIR, '../lib', filename),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]!
}

interface AgentDefaultModelHandle {
  currentSelection?: () => ModelSelection
  saveSelection?: (selection: Readonly<ModelSelection>) => Promise<void>
}

interface SessionControllerSelectHandle {
  selectModel?: (request: {
    sessionId: string
    provider: string
    model: string
    reasoningEffort?: string
  }) => Promise<unknown>
}

function toDshModelSelection(selection: SyntheticModelSelection): ModelSelection {
  return {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort !== undefined
      ? { reasoningEffort: brandString<ReasoningEffortId>(selection.reasoningEffort) }
      : {}),
  }
}

/**
 * Sync DSH's native session-local `ModelSelect` state when `session.config.set`
 * switches between an external harness (`harness:<id>`) and `dsh-native`,
 * without overwriting the user's global `agent-default-model` with a synthetic route.
 */
async function syncSessionNativeModelSelection(
  ctx: Context,
  sessionId: string,
  config: SessionEngineConfig,
  registry: HarnessRegistry,
  syntheticLlm: SyntheticHarnessLlmBridge | undefined,
): Promise<void> {
  const defaultModelSvc = ctx.get('agentDefaultModel') as AgentDefaultModelHandle | undefined
  let target: ModelSelection | undefined
  let isSynthetic = false

  if (config.mode === 'single' && config.harnessId && config.harnessId !== 'dsh-native') {
    const summary = registry.getHarness(config.harnessId)
    if (!summary) return
    const resolved = resolveSyntheticModelSelection(summary, config, summary.probe)
    syntheticLlm?.ensureModel(config.harnessId, resolved.model)
    target = toDshModelSelection(resolved)
    isSynthetic = true
  } else {
    const nativeDefault = defaultModelSvc?.currentSelection?.()
    if (nativeDefault && !nativeDefault.provider.startsWith(HARNESS_PROVIDER_PREFIX)) {
      target = nativeDefault
    }
  }

  if (!target) return

  // 1. Prefer live Agent (updates both session log projection AND active external handle).
  const agents = ctx.get('agents') as AgentRegistry | undefined
  const liveAgent = agents?.get(sessionId as SessionId)
  if (liveAgent !== undefined) {
    try {
      liveAgent.model.select(target)
      return
    } catch {
      // Fall through to live Session append.
    }
  }

  // 2. Otherwise update the live Session directly (streams modelSelection projection without touching global defaults).
  const sessions = ctx.get('sessions') as SessionStore | undefined
  const liveSession = sessions?.get(sessionId as SessionId)
  if (liveSession !== undefined) {
    try {
      liveSession.append('model/selection', target)
      return
    } catch {
      // Fall through to SessionController for cold persisted sessions.
    }
  }

  // 3. Cold persisted session on disk: call SessionController.selectModel, restoring global default if synthetic.
  const controller = ctx.get('sessionController') as SessionControllerSelectHandle | undefined
  if (typeof controller?.selectModel !== 'function') return
  const prevDefault = isSynthetic ? defaultModelSvc?.currentSelection?.() : undefined
  try {
    await controller.selectModel({
      sessionId,
      provider: target.provider,
      model: target.model,
      ...(target.reasoningEffort !== undefined ? { reasoningEffort: target.reasoningEffort } : {}),
    })
    if (
      isSynthetic &&
      prevDefault &&
      !prevDefault.provider.startsWith(HARNESS_PROVIDER_PREFIX) &&
      typeof defaultModelSvc?.saveSelection === 'function'
    ) {
      void defaultModelSvc.saveSelection(prevDefault).catch(() => {})
    }
  } catch {
    // Expected for unsaved/blank draft sessions; ExternalHarnessAgent applies selection on create/resume.
  }
}

function readVolatileValue<T>(value: unknown, fallback: T): T {
  if (value !== null && typeof value === 'object' && 'get' in value && typeof (value as { get?: unknown }).get === 'function') {
    const resolved = (value as { get: () => unknown }).get()
    return (resolved === undefined ? fallback : resolved) as T
  }
  return (value === undefined ? fallback : value) as T
}

export function apply(ctx: Context, config: SwarmPluginConfig): void {
  const stateDir = typeof config.stateDir === 'string' && config.stateDir.trim().length > 0
    ? config.stateDir.trim()
    : undefined
  const dbPath = stateDir ? join(stateDir, 'swarm.db') : resolveDefaultDbPath()
  const worktreeBaseDir = stateDir ? join(stateDir, 'worktrees') : resolveDefaultWorktreeBaseDir()
  const acpRegistryUrl = readVolatileValue<string>(config.acpRegistryUrl, DEFAULT_ACP_REGISTRY_URL)

  const storage = new SwarmStorage(dbPath)
  const credentials = new DshCredentialBridge(ctx)
  const permissionBroker = new PermissionBroker()
  const worktreeManager = new WorktreeManager({ defaultBaseDir: worktreeBaseDir })

  const acpStdioDriver = new AcpDriver({ transport: 'acp-stdio', permissionBroker })
  const acpHttpDriver = new AcpDriver({ transport: 'acp-http', permissionBroker })
  const piRpcDriver = new PiRpcDriver()
  const dshNativeDriver = new DshNativeDriver(ctx)

  let transport: SwarmTransport | undefined
  let syntheticLlm: SyntheticHarnessLlmBridge | undefined
  const registry = new HarnessRegistry({
    storage,
    credentials,
    drivers: [acpStdioDriver, acpHttpDriver, piRpcDriver, dshNativeDriver],
    acpRegistryUrl,
    onChange: () => {
      syntheticLlm?.refresh()
      transport?.broadcast({ type: 'harnesses.changed', harnesses: registry.listHarnesses() })
    },
  })

  registry.seedDefaults()

  syntheticLlm = new SyntheticHarnessLlmBridge({
    ctx,
    listHarnesses: () => registry.listHarnesses(),
  })
  syntheticLlm.install()

  let disposed = false

  const boardServer = new BoardServer()
  let boardServerError: string | undefined
  const boardServerReady = boardServer
    .start()
    .then(() => {
      if (disposed) {
        void boardServer.stop().catch(() => {})
        return
      }
      boardServerError = undefined
    })
    .catch((error: unknown) => {
      boardServerError = error instanceof Error ? error.message : String(error)
    })

  const orchestrator = new SwarmOrchestrator({
    storage,
    registry,
    worktreeManager,
    permissionBroker,
    boardServer,
    helperPaths: {
      stdioProxyPath: resolveBuiltHelperPath('board-mcp-stdio.js'),
      piExtensionPath: resolveBuiltHelperPath('pi-board-ext.js'),
    },
    onEvent: (event) => {
      transport?.broadcast(event)
    },
  })

  const coordinatorTools = new CoordinatorToolsBridge({
    ctx,
    orchestrator,
    storage,
    registry,
  })
  coordinatorTools.install()

  const getBoardCompat = (): CompatBridgeStatus => {
    if (boardServerError !== undefined) {
      return {
        name: 'board.mcp',
        side: 'host',
        status: 'degraded',
        detail: boardServerError,
      }
    }
    if (boardServer.isRunning) {
      return {
        name: 'board.mcp',
        side: 'host',
        status: 'active',
        detail: `Loopback MCP/REST board server listening on ${boardServer.url}`,
      }
    }
    return {
      name: 'board.mcp',
      side: 'host',
      status: 'degraded',
      detail: 'Board server starting',
    }
  }

  const getCompat = (): CompatReport => probeHostCompat(
    ctx,
    [
      ...(syntheticLlm ? [syntheticLlm.compatStatus()] : []),
      getBoardCompat(),
    ],
  )

  const service = new HarnessRegistryService(
    ctx,
    registry,
    worktreeManager,
    permissionBroker,
    storage,
    orchestrator,
    getCompat,
    (harnessId, modelId) => syntheticLlm?.ensureModel(harnessId, modelId),
    (agent) => coordinatorTools.syncAgent(agent),
  )
  void service

  const handlers: SwarmRpcHandlers = {
    'harnesses.list': async () => ({ harnesses: registry.listHarnesses() }),
    'harnesses.scan': async () => {
      const result = await registry.scanLocal()
      syntheticLlm?.refresh()
      transport?.broadcast({ type: 'harnesses.changed', harnesses: result.harnesses })
      return result
    },
    'harnesses.upsert': async ({ config: input }) => {
      const harness = registry.upsertHarness(input)
      return { harness }
    },
    'harnesses.delete': async ({ id }) => {
      const deleted = registry.deleteHarness(id)
      return { deleted }
    },
    'harnesses.probe': async ({ id, deep }, signal) => {
      const result = await registry.probeHarness(id, { deep, signal })
      syntheticLlm?.refresh()
      transport?.broadcast({ type: 'harness.probed', harnessId: id, probe: result.probe })
      return result
    },
    'harnesses.registry.fetch': async ({ refresh }) => {
      return await registry.fetchAcpRegistry({ refresh })
    },
    'harnesses.registry.import': async ({ agentId, probe }) => {
      const result = await registry.importFromAcpRegistry(agentId, { probe })
      syntheticLlm?.refresh()
      if (result.probe) {
        transport?.broadcast({
          type: 'harness.probed',
          harnessId: result.harness.config.id,
          probe: result.probe,
        })
      }
      return result
    },
    'presets.list': async () => ({ presets: registry.listTeamPresets() }),
    'presets.upsert': async ({ preset }) => {
      const saved = registry.upsertTeamPreset(preset)
      transport?.broadcast({ type: 'presets.changed', presets: registry.listTeamPresets() })
      return { preset: saved }
    },
    'presets.delete': async ({ id }) => {
      const deleted = registry.deleteTeamPreset(id)
      if (deleted) {
        transport?.broadcast({ type: 'presets.changed', presets: registry.listTeamPresets() })
      }
      return { deleted }
    },
    'compat.status': async () => ({ compat: getCompat() }),
    'credentials.describe': async ({ refs }) => {
      const statuses: Record<string, CredentialStatus> = {}
      for (const ref of refs) {
        statuses[ref] = await credentials.describe(ref)
      }
      return { statuses }
    },
    'credentials.set': async ({ ref, value }) => {
      await credentials.set(ref, value)
      return { status: await credentials.describe(ref) }
    },
    'credentials.unset': async ({ ref }) => {
      await credentials.unset(ref)
      return { status: await credentials.describe(ref) }
    },
    'session.config.get': async ({ sessionId }) => {
      return { config: storage.getSessionConfig(sessionId) }
    },
    'session.config.set': async ({ sessionId, config: nextConfig }) => {
      const saved: SessionEngineConfig = {
        ...nextConfig,
        updatedAt: Date.now(),
      }
      storage.saveSessionConfig(sessionId, saved)
      const sessions = ctx.get('sessions') as SessionStore | undefined
      const liveSession = sessions?.get(sessionId as SessionId)
      if (liveSession !== undefined) {
        try {
          appendPluginRecord(liveSession, 'plugin:dsh-swarm/engine-config', saved)
        } catch {
          // Non-fatal if the session is unentered/disposed; SQLite stays authoritative.
        }
      }
      await syncSessionNativeModelSelection(ctx, sessionId, saved, registry, syntheticLlm)
      coordinatorTools.syncSessionById(sessionId)
      transport?.broadcast({ type: 'session-config.updated', sessionId, config: saved })
      return { config: saved }
    },
    'session.models.list': async ({ harnessId, refresh }) => {
      const before = storage.getProbeCache(harnessId)?.probedAt
      const result = await registry.getCachedOrProbeConfigOptions(harnessId, Boolean(refresh))
      const after = storage.getProbeCache(harnessId)
      if (after && after.probedAt !== before) {
        syntheticLlm?.refresh()
        transport?.broadcast({ type: 'harness.probed', harnessId, probe: after })
      }
      return result
    },
    'swarm.list': async () => ({ swarms: orchestrator.listSwarms() }),
    'swarm.get': async (payload) => orchestrator.getSwarmDetail(payload),
    'swarm.start': async (payload) => {
      await boardServerReady
      const swarm = await orchestrator.startSwarm(payload)
      return { swarm }
    },
    'swarm.stop': async ({ swarmId }) => {
      const swarm = await orchestrator.stopSwarm(swarmId)
      return { swarm }
    },
    'swarm.worker.spawn': async (payload) => {
      await boardServerReady
      const worker = await orchestrator.spawnWorker(payload.swarmId, payload)
      return { worker }
    },
    'swarm.worker.steer': async ({ swarmId, workerId, text, mode }) => {
      await orchestrator.steerWorker(swarmId, workerId, text, mode)
      return { ok: true }
    },
    'swarm.worker.stop': async ({ swarmId, workerId }) => {
      await orchestrator.stopWorker(swarmId, workerId)
      return { ok: true }
    },
    'swarm.worker.kill': async ({ swarmId, workerId, cleanupWorktree }) => {
      await orchestrator.killWorker(swarmId, workerId, cleanupWorktree)
      return { ok: true }
    },
    'swarm.worker.diff': async ({ swarmId, workerId }) => {
      return await orchestrator.diffWorker(swarmId, workerId)
    },
    'swarm.board.post': async ({ swarmId, text, sender, artifacts }) => {
      const message = orchestrator.postBoardMessage({
        swarmId,
        sender: sender?.trim() || 'human',
        text,
        artifacts,
      })
      return { message }
    },
    'swarm.permission.resolve': async ({ requestId, decision }) => {
      orchestrator.resolvePermission(requestId, decision)
      return { ok: true }
    },
    'swarm.overview': async () => orchestrator.getOverview(),
  }

  transport = new SwarmTransport({ ctx, handlers, getCompat })
  transport.install()

  // Run an initial non-blocking local CLI scan so auto-detected harnesses populate immediately.
  // Guarded by `disposed` so fast plugin unload/HMR never races `storage.close()`.
  const initialScan = Promise.resolve()
    .then(async () => {
      if (disposed) return
      const result = await registry.scanLocal()
      if (disposed) return
      syntheticLlm?.refresh()
      transport?.broadcast({ type: 'harnesses.changed', harnesses: result.harnesses })
    })
    .catch(() => {
      // Non-fatal; user can click [Rescan Local] anytime (or plugin unloaded mid-scan).
    })
  void initialScan

  ctx.effect(() => async () => {
    disposed = true
    coordinatorTools.dispose()
    await orchestrator.dispose()
    await boardServer.stop()
    permissionBroker.cancelAll('dsh-swarm unloading')
    await syntheticLlm?.dispose()
    await transport?.dispose()
    await registry.dispose()
    storage.close()
  }, 'dsh-swarm.lifecycle()')
}

export default { name, Config, apply }
