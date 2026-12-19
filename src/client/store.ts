/**
 * React-free observable store for `dsh-swarm` Web UI (`src/client/store.ts`).
 *
 * ARCHITECTURAL INVARIANT:
 * ZERO DSH or Cordis imports. Consumes only `SwarmClientRpc`,
 * `ClientSlotHealthSource`, and frozen types from `src/core/harness/types.ts`.
 */

import type {
  AcpRegistryAgent,
  BoardMessage,
  CompatBridgeStatus,
  CompatReport,
  ConfigOption,
  CredentialStatus,
  HarnessConfigInput,
  HarnessSummary,
  PermissionDecision,
  SessionEngineConfig,
  SpawnWorkerRequest,
  SwarmArtifact,
  SwarmOverviewResponse,
  SwarmSnapshot,
  SwarmWorkerTraceItem,
  TeamPreset,
  TeamPresetInput,
} from '../core/harness/types.ts'
import type { SwarmClientRpc, SwarmWsConnectionState } from './dsh-bridge/rpc.ts'
import type { ClientSlotHealthSource } from './dsh-bridge/slots.ts'
import { formatMessage, type MessageKey } from './i18n/messages.ts'

export interface AcpRegistryState {
  readonly loading: boolean
  readonly agents: readonly AcpRegistryAgent[]
  readonly fetchedAt?: string
  readonly error?: string
}

export interface SwarmToastState {
  readonly seq: number
  readonly text: string
  readonly key?: MessageKey
  readonly params?: Readonly<Record<string, string | number>>
  readonly tone?: 'success'
}

export type SettingsSubtab = 'harnesses' | 'presets'
export type SwarmsMainTab = 'harnesses' | 'dashboard'

export interface WorkerDiffData {
  readonly diff: string
  readonly stat: string
  readonly worktreePath: string
}

export interface SwarmClientState {
  readonly loading: boolean
  readonly loaded: boolean
  readonly initialAttempted: boolean
  readonly harnesses: readonly HarnessSummary[]
  readonly selectedHarnessId: string | null
  readonly probingIds: ReadonlySet<string>
  readonly scanning: boolean
  readonly saving: boolean
  readonly acpRegistry: AcpRegistryState
  readonly importingAgentId: string | null
  readonly teamPresets: readonly TeamPreset[]
  readonly credentials: Readonly<Record<string, CredentialStatus>>
  readonly sessionConfigs: Readonly<Record<string, SessionEngineConfig>>
  readonly sessionConfigLoading: Readonly<Record<string, boolean>>
  readonly sessionConfigAttempted: Readonly<Record<string, boolean>>
  readonly harnessModels: Readonly<Record<string, readonly ConfigOption[]>>
  readonly harnessModelsLoading: Readonly<Record<string, boolean>>
  readonly swarms: readonly SwarmSnapshot[]
  readonly swarmsById: Readonly<Record<string, SwarmSnapshot>>
  readonly swarmIdBySession: Readonly<Record<string, string>>
  readonly swarmAttemptedBySession: Readonly<Record<string, boolean>>
  readonly swarmsListAttempted: boolean
  readonly boardMessages: Readonly<Record<string, readonly BoardMessage[]>>
  readonly workerTraces: Readonly<Record<string, readonly SwarmWorkerTraceItem[]>>
  readonly selectedSwarmId: string | null
  readonly selectedWorkerId: string | null
  readonly swarmLoading: boolean
  readonly workerDiffs: Readonly<Record<string, WorkerDiffData>>
  readonly overview: SwarmOverviewResponse | null
  readonly overviewLoading: boolean
  readonly overviewAttempted: boolean
  readonly settingsSubtab: SettingsSubtab
  readonly mainTab: SwarmsMainTab
  readonly hostCompat: CompatReport | null
  readonly clientBridges: readonly CompatBridgeStatus[]
  readonly compat: CompatReport | null
  readonly wsState: SwarmWsConnectionState
  readonly error: string | null
  readonly toast: SwarmToastState | null
}

function mergeCompat(
  hostCompat: CompatReport | null,
  clientBridges: readonly CompatBridgeStatus[],
): CompatReport | null {
  if (hostCompat === null && clientBridges.length === 0) return null
  if (hostCompat === null) {
    return {
      pluginVersion: '0.1.0',
      supportedRange: '>=0.2.1 <1.0.0',
      bridges: [...clientBridges],
    }
  }
  return {
    ...hostCompat,
    bridges: [...hostCompat.bridges, ...clientBridges],
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const MAX_WORKER_TRACES = 250

function sortSwarms(map: Readonly<Record<string, SwarmSnapshot>>): readonly SwarmSnapshot[] {
  return Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt)
}

function mergeBoardMessage(
  existing: readonly BoardMessage[] | undefined,
  incoming: BoardMessage,
): readonly BoardMessage[] {
  const list = existing ?? []
  const idx = list.findIndex((m) => m.seq === incoming.seq)
  if (idx >= 0) {
    return list.map((m, i) => (i === idx ? incoming : m))
  }
  return [...list, incoming].sort((a, b) => a.seq - b.seq)
}

function mergeWorkerTrace(
  existing: readonly SwarmWorkerTraceItem[] | undefined,
  incoming: SwarmWorkerTraceItem,
): readonly SwarmWorkerTraceItem[] {
  const list = existing ?? []
  const idx = list.findIndex(
    (item) =>
      item.id === incoming.id ||
      (incoming.kind === 'tool_call' &&
        incoming.toolCallId !== undefined &&
        item.kind === 'tool_call' &&
        item.toolCallId === incoming.toolCallId),
  )
  const next =
    idx >= 0
      ? list.map((item, i) => (i === idx ? { ...item, ...incoming } : item))
      : [...list, incoming]
  return next.length > MAX_WORKER_TRACES ? next.slice(next.length - MAX_WORKER_TRACES) : next
}

export class SwarmClientStore {
  private readonly listeners = new Set<() => void>()
  private readonly disposers: Array<() => void> = []
  private toastSeq = 0
  private disposed = false
  private hasConnectedOnce = false
  private swarmLoadingCount = 0
  private overviewRefreshTimer: ReturnType<typeof setTimeout> | null = null
  private snapshot: SwarmClientState

  constructor(
    private readonly rpc: SwarmClientRpc,
    private readonly slotHealth?: ClientSlotHealthSource,
  ) {
    const initialClientBridges = slotHealth?.getBridges() ?? []
    const initialWsState = rpc.getConnectionState()
    this.hasConnectedOnce = initialWsState === 'connected'
    this.snapshot = {
      loading: false,
      loaded: false,
      initialAttempted: false,
      harnesses: [],
      selectedHarnessId: null,
      probingIds: new Set<string>(),
      scanning: false,
      saving: false,
      acpRegistry: { loading: false, agents: [] },
      importingAgentId: null,
      teamPresets: [],
      credentials: {},
      sessionConfigs: {},
      sessionConfigLoading: {},
      sessionConfigAttempted: {},
      harnessModels: {},
      harnessModelsLoading: {},
      swarms: [],
      swarmsById: {},
      swarmIdBySession: {},
      swarmAttemptedBySession: {},
      swarmsListAttempted: false,
      boardMessages: {},
      workerTraces: {},
      selectedSwarmId: null,
      selectedWorkerId: null,
      swarmLoading: false,
      workerDiffs: {},
      overview: null,
      overviewLoading: false,
      overviewAttempted: false,
      settingsSubtab: 'harnesses',
      mainTab: 'harnesses',
      hostCompat: null,
      clientBridges: initialClientBridges,
      compat: mergeCompat(null, initialClientBridges),
      wsState: initialWsState,
      error: null,
      toast: null,
    }

    this.disposers.push(
      rpc.subscribeConnection((wsState) => {
        const prev = this.snapshot.wsState
        this.patch({ wsState })
        if (wsState === 'connected') {
          if (this.hasConnectedOnce && prev !== 'connected') {
            this.resyncAfterReconnect()
          }
          this.hasConnectedOnce = true
        }
      }),
    )

    this.disposers.push(
      rpc.subscribeEvents((event) => {
        switch (event.type) {
          case 'connected':
            this.patchCompat(event.compat)
            break
          case 'compat.changed':
            this.patchCompat(event.compat)
            break
          case 'harnesses.changed': {
            const nextSelected = this.resolveSelectedId(event.harnesses, this.snapshot.selectedHarnessId)
            this.patch({ harnesses: event.harnesses, selectedHarnessId: nextSelected })
            break
          }
          case 'harness.probed': {
            const updated = this.snapshot.harnesses.map((item) =>
              item.config.id === event.harnessId
                ? { ...item, probe: event.probe, status: event.probe.status }
                : item,
            )
            const nextModels =
              event.probe.configOptions.length > 0
                ? { ...this.snapshot.harnessModels, [event.harnessId]: event.probe.configOptions }
                : this.snapshot.harnessModels
            this.patch({ harnesses: updated, harnessModels: nextModels })
            break
          }
          case 'presets.changed':
            this.patch({ teamPresets: event.presets })
            break
          case 'session-config.updated':
            this.patch({
              sessionConfigs: {
                ...this.snapshot.sessionConfigs,
                [event.sessionId]: event.config,
              },
              sessionConfigAttempted: {
                ...this.snapshot.sessionConfigAttempted,
                [event.sessionId]: true,
              },
            })
            break
          case 'swarm.updated':
            this.upsertSwarmSnapshot(event.swarm)
            this.scheduleOverviewRefresh()
            break
          case 'swarm.board.message': {
            const nextMessages = mergeBoardMessage(
              this.snapshot.boardMessages[event.swarmId],
              event.message,
            )
            const existingSwarm = this.snapshot.swarmsById[event.swarmId]
            const nextSwarmsById =
              existingSwarm !== undefined && event.message.seq > existingSwarm.boardHead
                ? {
                    ...this.snapshot.swarmsById,
                    [event.swarmId]: { ...existingSwarm, boardHead: event.message.seq },
                  }
                : this.snapshot.swarmsById
            this.patch({
              boardMessages: {
                ...this.snapshot.boardMessages,
                [event.swarmId]: nextMessages,
              },
              ...(nextSwarmsById !== this.snapshot.swarmsById
                ? { swarmsById: nextSwarmsById, swarms: sortSwarms(nextSwarmsById) }
                : {}),
            })
            this.scheduleOverviewRefresh()
            break
          }
          case 'swarm.worker.trace': {
            const nextTraces = mergeWorkerTrace(
              this.snapshot.workerTraces[event.workerId],
              event.item,
            )
            this.patch({
              workerTraces: {
                ...this.snapshot.workerTraces,
                [event.workerId]: nextTraces,
              },
            })
            break
          }
          case 'swarm.permission.requested': {
            const existingSwarm = this.snapshot.swarmsById[event.swarmId]
            if (existingSwarm !== undefined) {
              const already = existingSwarm.pendingPermissions.some(
                (p) => p.requestId === event.request.requestId,
              )
              if (!already) {
                const updatedSwarm: SwarmSnapshot = {
                  ...existingSwarm,
                  pendingPermissions: [...existingSwarm.pendingPermissions, event.request],
                }
                this.upsertSwarmSnapshot(updatedSwarm)
              }
            }
            this.scheduleOverviewRefresh()
            break
          }
          case 'swarm.permission.resolved': {
            const existingSwarm = this.snapshot.swarmsById[event.swarmId]
            if (existingSwarm !== undefined) {
              const updatedSwarm: SwarmSnapshot = {
                ...existingSwarm,
                pendingPermissions: existingSwarm.pendingPermissions.filter(
                  (p) => p.requestId !== event.requestId,
                ),
              }
              this.upsertSwarmSnapshot(updatedSwarm)
            }
            this.scheduleOverviewRefresh()
            break
          }
          case 'agent.event':
            // Reserved for future live turn instrumentation.
            break
        }
      }),
    )

    if (slotHealth !== undefined) {
      this.disposers.push(
        slotHealth.subscribe(() => {
          const clientBridges = slotHealth.getBridges()
          this.patch({
            clientBridges,
            compat: mergeCompat(this.snapshot.hostCompat, clientBridges),
          })
        }),
      )
    }
  }

  getSnapshot = (): SwarmClientState => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private patch(partial: Partial<SwarmClientState>): void {
    if (this.disposed) return
    this.snapshot = { ...this.snapshot, ...partial }
    this.emit()
  }

  private patchCompat(hostCompat: CompatReport): void {
    this.patch({
      hostCompat,
      compat: mergeCompat(hostCompat, this.snapshot.clientBridges),
    })
  }

  private resolveSelectedId(harnesses: readonly HarnessSummary[], current: string | null): string | null {
    if (current !== null && harnesses.some((h) => h.config.id === current)) {
      return current
    }
    return harnesses[0]?.config.id ?? null
  }

  private showToast(
    key: MessageKey,
    params?: Readonly<Record<string, string | number>>,
    tone?: 'success',
  ): void {
    this.toastSeq += 1
    this.patch({
      toast: {
        seq: this.toastSeq,
        key,
        ...(params === undefined ? {} : { params }),
        text: formatMessage('en', key, params),
        ...(tone === undefined ? {} : { tone }),
      },
    })
  }

  private beginSwarmLoading(): void {
    this.swarmLoadingCount += 1
    if (!this.snapshot.swarmLoading) {
      this.patch({ swarmLoading: true })
    }
  }

  private endSwarmLoading(): void {
    this.swarmLoadingCount = Math.max(0, this.swarmLoadingCount - 1)
    if (this.swarmLoadingCount === 0 && this.snapshot.swarmLoading) {
      this.patch({ swarmLoading: false })
    }
  }

  private resyncAfterReconnect(): void {
    if (this.disposed) return
    if (this.snapshot.loaded && !this.snapshot.loading) {
      void this.loadInitial()
    }
    if (this.snapshot.overviewAttempted && !this.snapshot.overviewLoading) {
      void this.loadOverview()
    }
    if (this.snapshot.selectedSwarmId !== null) {
      void this.loadSwarm({ swarmId: this.snapshot.selectedSwarmId })
    }
  }

  dismissError = (): void => {
    this.patch({ error: null })
  }

  dismissToast = (): void => {
    this.patch({ toast: null })
  }

  setSettingsSubtab = (settingsSubtab: SettingsSubtab): void => {
    this.patch({ settingsSubtab, mainTab: 'harnesses' })
  }

  setMainTab = (mainTab: SwarmsMainTab): void => {
    this.patch({ mainTab })
  }

  selectSwarm = (swarmId: string | null): void => {
    const swarm = swarmId !== null ? this.snapshot.swarmsById[swarmId] : undefined
    const nextWorkerId =
      swarm !== undefined &&
      this.snapshot.selectedWorkerId !== null &&
      swarm.workers.some((w) => w.id === this.snapshot.selectedWorkerId)
        ? this.snapshot.selectedWorkerId
        : (swarm?.workers[0]?.id ?? null)
    this.patch({ selectedSwarmId: swarmId, selectedWorkerId: nextWorkerId })
  }

  selectWorker = (workerId: string | null): void => {
    this.patch({ selectedWorkerId: workerId })
  }

  private upsertSwarmSnapshot(swarm: SwarmSnapshot): void {
    const nextById: Record<string, SwarmSnapshot> = {
      ...this.snapshot.swarmsById,
      [swarm.id]: swarm,
    }
    const nextBySession: Record<string, string> = {
      ...this.snapshot.swarmIdBySession,
      [swarm.sessionId]: swarm.id,
    }
    const nextSelectedSwarm = this.snapshot.selectedSwarmId ?? swarm.id
    const nextSelectedWorker =
      nextSelectedSwarm === swarm.id
        ? this.snapshot.selectedWorkerId !== null &&
          swarm.workers.some((w) => w.id === this.snapshot.selectedWorkerId)
          ? this.snapshot.selectedWorkerId
          : (swarm.workers[0]?.id ?? null)
        : this.snapshot.selectedWorkerId

    this.patch({
      swarmsById: nextById,
      swarms: sortSwarms(nextById),
      swarmIdBySession: nextBySession,
      swarmAttemptedBySession: {
        ...this.snapshot.swarmAttemptedBySession,
        [swarm.sessionId]: true,
      },
      selectedSwarmId: nextSelectedSwarm,
      selectedWorkerId: nextSelectedWorker,
    })
  }

  selectHarness = (id: string | null): void => {
    this.patch({ selectedHarnessId: id })
    if (id !== null) {
      const target = this.snapshot.harnesses.find((h) => h.config.id === id)
      const refs = target?.config.env.map((e) => e.credentialRef).filter((r): r is string => Boolean(r)) ?? []
      if (refs.length > 0) {
        void this.describeCredentials(refs)
      }
    }
  }

  loadInitial = async (): Promise<void> => {
    if (this.snapshot.loading) return
    this.patch({ loading: true, initialAttempted: true, error: null })
    try {
      const [harnessesRes, presetsRes, compatRes] = await Promise.all([
        this.rpc.call('harnesses.list', {}),
        this.rpc.call('presets.list', {}),
        this.rpc.call('compat.status', {}),
      ])
      const selectedHarnessId = this.resolveSelectedId(harnessesRes.harnesses, this.snapshot.selectedHarnessId)
      this.patch({
        loaded: true,
        harnesses: harnessesRes.harnesses,
        selectedHarnessId,
        teamPresets: presetsRes.presets,
        hostCompat: compatRes.compat,
        compat: mergeCompat(compatRes.compat, this.snapshot.clientBridges),
      })
      const allRefs = harnessesRes.harnesses
        .flatMap((h) => h.config.env)
        .map((e) => e.credentialRef)
        .filter((r): r is string => Boolean(r))
      if (allRefs.length > 0) {
        await this.describeCredentials([...new Set(allRefs)])
      }
    } catch (error: unknown) {
      this.patch({ error: errorMessage(error) })
    } finally {
      this.patch({ loading: false })
    }
  }

  scanLocal = async (): Promise<void> => {
    if (this.snapshot.scanning) return
    this.patch({ scanning: true, error: null })
    try {
      const res = await this.rpc.call('harnesses.scan', {})
      const foundCount = res.scanned.filter((s) => s.found).length
      const selectedHarnessId = this.resolveSelectedId(res.harnesses, this.snapshot.selectedHarnessId)
      this.patch({
        scanning: false,
        harnesses: res.harnesses,
        selectedHarnessId,
      })
      this.showToast('toast.scanComplete', { count: foundCount }, 'success')
    } catch (error: unknown) {
      this.patch({ scanning: false, error: errorMessage(error) })
    }
  }

  upsertHarness = async (config: HarnessConfigInput): Promise<HarnessSummary | undefined> => {
    this.patch({ saving: true, error: null })
    try {
      const res = await this.rpc.call('harnesses.upsert', { config })
      const exists = this.snapshot.harnesses.some((h) => h.config.id === res.harness.config.id)
      const nextHarnesses = exists
        ? this.snapshot.harnesses.map((h) => (h.config.id === res.harness.config.id ? res.harness : h))
        : [...this.snapshot.harnesses, res.harness]
      this.patch({
        saving: false,
        harnesses: nextHarnesses,
        selectedHarnessId: res.harness.config.id,
      })
      this.showToast('toast.harnessSaved', { name: res.harness.config.name }, 'success')
      return res.harness
    } catch (error: unknown) {
      this.patch({ saving: false, error: errorMessage(error) })
      return undefined
    }
  }

  deleteHarness = async (id: string): Promise<boolean> => {
    this.patch({ saving: true, error: null })
    try {
      const res = await this.rpc.call('harnesses.delete', { id })
      if (res.deleted) {
        const nextHarnesses = this.snapshot.harnesses.filter((h) => h.config.id !== id)
        const selectedHarnessId = this.resolveSelectedId(
          nextHarnesses,
          this.snapshot.selectedHarnessId === id ? null : this.snapshot.selectedHarnessId,
        )
        this.patch({ saving: false, harnesses: nextHarnesses, selectedHarnessId })
        this.showToast('toast.harnessRemoved', undefined, 'success')
      } else {
        this.patch({ saving: false })
      }
      return res.deleted
    } catch (error: unknown) {
      this.patch({ saving: false, error: errorMessage(error) })
      return false
    }
  }

  probeHarness = async (id: string, deep = true): Promise<void> => {
    const nextProbing = new Set(this.snapshot.probingIds)
    nextProbing.add(id)
    this.patch({ probingIds: nextProbing, error: null })
    try {
      const res = await this.rpc.call('harnesses.probe', { id, deep })
      const nextHarnesses = this.snapshot.harnesses.map((h) => (h.config.id === id ? res.harness : h))
      const afterProbing = new Set(this.snapshot.probingIds)
      afterProbing.delete(id)
      this.patch({ probingIds: afterProbing, harnesses: nextHarnesses })
      if (res.probe.status === 'ready') {
        this.showToast('toast.probeSucceeded', { name: res.harness.config.name }, 'success')
      } else if (res.probe.error !== undefined) {
        this.showToast('toast.probeFinished', { status: res.probe.status, error: res.probe.error })
      }
    } catch (error: unknown) {
      const afterProbing = new Set(this.snapshot.probingIds)
      afterProbing.delete(id)
      this.patch({ probingIds: afterProbing, error: errorMessage(error) })
    }
  }

  fetchAcpRegistry = async (refresh = false): Promise<void> => {
    this.patch({
      acpRegistry: { ...this.snapshot.acpRegistry, loading: true, error: undefined },
    })
    try {
      const res = await this.rpc.call('harnesses.registry.fetch', { refresh })
      this.patch({
        acpRegistry: {
          loading: false,
          agents: res.agents,
          fetchedAt: res.fetchedAt,
          ...(res.error === undefined ? {} : { error: res.error }),
        },
      })
    } catch (error: unknown) {
      this.patch({
        acpRegistry: {
          ...this.snapshot.acpRegistry,
          loading: false,
          error: errorMessage(error),
        },
      })
    }
  }

  importRegistryAgent = async (agentId: string, probe = true): Promise<HarnessSummary | undefined> => {
    this.patch({ importingAgentId: agentId, error: null })
    try {
      const res = await this.rpc.call('harnesses.registry.import', { agentId, probe })
      const exists = this.snapshot.harnesses.some((h) => h.config.id === res.harness.config.id)
      const nextHarnesses = exists
        ? this.snapshot.harnesses.map((h) => (h.config.id === res.harness.config.id ? res.harness : h))
        : [...this.snapshot.harnesses, res.harness]
      this.patch({
        importingAgentId: null,
        harnesses: nextHarnesses,
        selectedHarnessId: res.harness.config.id,
      })
      this.showToast('toast.imported', { name: res.harness.config.name }, 'success')
      return res.harness
    } catch (error: unknown) {
      this.patch({ importingAgentId: null, error: errorMessage(error) })
      return undefined
    }
  }

  upsertTeamPreset = async (preset: TeamPresetInput): Promise<TeamPreset | undefined> => {
    this.patch({ saving: true, error: null })
    try {
      const res = await this.rpc.call('presets.upsert', { preset })
      const exists = this.snapshot.teamPresets.some((p) => p.id === res.preset.id)
      const nextPresets = exists
        ? this.snapshot.teamPresets.map((p) => (p.id === res.preset.id ? res.preset : p))
        : [...this.snapshot.teamPresets, res.preset]
      this.patch({ saving: false, teamPresets: nextPresets })
      this.showToast('toast.presetSaved', { name: res.preset.name }, 'success')
      return res.preset
    } catch (error: unknown) {
      this.patch({ saving: false, error: errorMessage(error) })
      return undefined
    }
  }

  deleteTeamPreset = async (id: string): Promise<boolean> => {
    this.patch({ saving: true, error: null })
    try {
      const res = await this.rpc.call('presets.delete', { id })
      if (res.deleted) {
        this.patch({
          saving: false,
          teamPresets: this.snapshot.teamPresets.filter((p) => p.id !== id),
        })
        this.showToast('toast.presetDeleted', undefined, 'success')
      } else {
        this.patch({ saving: false })
      }
      return res.deleted
    } catch (error: unknown) {
      this.patch({ saving: false, error: errorMessage(error) })
      return false
    }
  }

  describeCredentials = async (refs: readonly string[]): Promise<void> => {
    if (refs.length === 0) return
    try {
      const res = await this.rpc.call('credentials.describe', { refs })
      this.patch({
        credentials: { ...this.snapshot.credentials, ...res.statuses },
      })
    } catch {
      // Credential service may be degraded; non-fatal for viewing config.
    }
  }

  setCredential = async (ref: string, value: string): Promise<boolean> => {
    this.patch({ error: null })
    try {
      const res = await this.rpc.call('credentials.set', { ref, value })
      this.patch({
        credentials: { ...this.snapshot.credentials, [ref]: res.status },
      })
      this.showToast('toast.secretStored', { ref }, 'success')
      return true
    } catch (error: unknown) {
      this.patch({ error: errorMessage(error) })
      return false
    }
  }

  unsetCredential = async (ref: string): Promise<boolean> => {
    this.patch({ error: null })
    try {
      const res = await this.rpc.call('credentials.unset', { ref })
      this.patch({
        credentials: { ...this.snapshot.credentials, [ref]: res.status },
      })
      this.showToast('toast.secretCleared', { ref }, 'success')
      return true
    } catch (error: unknown) {
      this.patch({ error: errorMessage(error) })
      return false
    }
  }

  loadSessionConfig = async (
    sessionId: string,
    force = false,
  ): Promise<SessionEngineConfig | null> => {
    if (sessionId.trim() === '') return null
    if (
      !force &&
      (this.snapshot.sessionConfigLoading[sessionId] === true ||
        this.snapshot.sessionConfigAttempted[sessionId] === true)
    ) {
      return this.snapshot.sessionConfigs[sessionId] ?? null
    }
    this.patch({
      sessionConfigLoading: { ...this.snapshot.sessionConfigLoading, [sessionId]: true },
      sessionConfigAttempted: { ...this.snapshot.sessionConfigAttempted, [sessionId]: true },
    })
    try {
      const res = await this.rpc.call('session.config.get', { sessionId })
      if (res.config !== null) {
        this.patch({
          sessionConfigs: { ...this.snapshot.sessionConfigs, [sessionId]: res.config },
        })
      } else if (sessionId in this.snapshot.sessionConfigs) {
        const nextConfigs = { ...this.snapshot.sessionConfigs }
        delete nextConfigs[sessionId]
        this.patch({ sessionConfigs: nextConfigs })
      }
      return res.config
    } catch {
      // Degrade silently for passive session config fetches so chat composer stays clean.
      return this.snapshot.sessionConfigs[sessionId] ?? null
    } finally {
      this.patch({
        sessionConfigLoading: { ...this.snapshot.sessionConfigLoading, [sessionId]: false },
      })
    }
  }

  setSessionConfig = async (
    sessionId: string,
    config: SessionEngineConfig,
  ): Promise<SessionEngineConfig | undefined> => {
    if (sessionId.trim() === '') return undefined
    const previous = this.snapshot.sessionConfigs[sessionId]
    this.patch({
      sessionConfigs: { ...this.snapshot.sessionConfigs, [sessionId]: config },
      sessionConfigAttempted: { ...this.snapshot.sessionConfigAttempted, [sessionId]: true },
      error: null,
    })
    try {
      const res = await this.rpc.call('session.config.set', { sessionId, config })
      this.patch({
        sessionConfigs: { ...this.snapshot.sessionConfigs, [sessionId]: res.config },
      })
      return res.config
    } catch (error: unknown) {
      const reverted = { ...this.snapshot.sessionConfigs }
      if (previous !== undefined) {
        reverted[sessionId] = previous
      } else {
        delete reverted[sessionId]
      }
      const message = errorMessage(error)
      this.patch({ sessionConfigs: reverted, error: message })
      this.showToast('toast.sessionEngineFailed', { error: message })
      return undefined
    }
  }

  loadHarnessModels = async (
    harnessId: string,
    refresh = false,
  ): Promise<readonly ConfigOption[]> => {
    if (harnessId.trim() === '') return []
    if (this.snapshot.harnessModelsLoading[harnessId] === true) {
      return this.snapshot.harnessModels[harnessId] ?? []
    }
    this.patch({
      harnessModelsLoading: { ...this.snapshot.harnessModelsLoading, [harnessId]: true },
    })
    try {
      const res = await this.rpc.call('session.models.list', { harnessId, refresh })
      this.patch({
        harnessModels: { ...this.snapshot.harnessModels, [harnessId]: res.configOptions },
      })
      return res.configOptions
    } catch (error: unknown) {
      const fallback =
        this.snapshot.harnessModels[harnessId] ??
        this.snapshot.harnesses.find((h) => h.config.id === harnessId)?.probe?.configOptions ??
        []
      if (refresh) {
        this.showToast('toast.modelsRefreshFailed', { error: errorMessage(error) })
      }
      return fallback
    } finally {
      this.patch({
        harnessModelsLoading: { ...this.snapshot.harnessModelsLoading, [harnessId]: false },
      })
    }
  }

  loadSwarms = async (): Promise<readonly SwarmSnapshot[]> => {
    this.beginSwarmLoading()
    this.patch({ swarmsListAttempted: true, error: null })
    try {
      const res = await this.rpc.call('swarm.list', {})
      const nextById: Record<string, SwarmSnapshot> = { ...this.snapshot.swarmsById }
      const nextBySession: Record<string, string> = { ...this.snapshot.swarmIdBySession }
      for (const s of res.swarms) {
        nextById[s.id] = s
        nextBySession[s.sessionId] = s.id
      }
      const sorted = sortSwarms(nextById)
      const selectedSwarmId =
        this.snapshot.selectedSwarmId !== null && this.snapshot.selectedSwarmId in nextById
          ? this.snapshot.selectedSwarmId
          : (sorted[0]?.id ?? null)
      const activeSwarm = selectedSwarmId !== null ? nextById[selectedSwarmId] : undefined
      const selectedWorkerId =
        activeSwarm !== undefined &&
        this.snapshot.selectedWorkerId !== null &&
        activeSwarm.workers.some((w) => w.id === this.snapshot.selectedWorkerId)
          ? this.snapshot.selectedWorkerId
          : (activeSwarm?.workers[0]?.id ?? null)
      this.patch({
        swarmsById: nextById,
        swarms: sorted,
        swarmIdBySession: nextBySession,
        selectedSwarmId,
        selectedWorkerId,
      })
      return sorted
    } catch (error: unknown) {
      this.patch({ error: errorMessage(error) })
      return this.snapshot.swarms
    } finally {
      this.endSwarmLoading()
    }
  }

  loadSwarm = async (query: {
    readonly swarmId?: string
    readonly sessionId?: string
  }): Promise<SwarmSnapshot | null> => {
    if (query.swarmId === undefined && query.sessionId === undefined) return null
    this.beginSwarmLoading()
    if (query.sessionId !== undefined) {
      this.patch({
        swarmAttemptedBySession: {
          ...this.snapshot.swarmAttemptedBySession,
          [query.sessionId]: true,
        },
      })
    }
    try {
      const res = await this.rpc.call('swarm.get', query)
      if (res.swarm === null) return null
      this.upsertSwarmSnapshot(res.swarm)
      this.patch({
        boardMessages: {
          ...this.snapshot.boardMessages,
          [res.swarm.id]: [...res.messages].sort((a, b) => a.seq - b.seq),
        },
        workerTraces: {
          ...this.snapshot.workerTraces,
          ...res.traces,
        },
      })
      return res.swarm
    } catch {
      return null
    } finally {
      this.endSwarmLoading()
    }
  }

  startSwarm = async (input: {
    readonly sessionId: string
    readonly title?: string
    readonly goal: string
    readonly cwd?: string
    readonly config?: SessionEngineConfig
  }): Promise<SwarmSnapshot | undefined> => {
    this.beginSwarmLoading()
    this.patch({ error: null })
    try {
      const res = await this.rpc.call('swarm.start', input)
      this.upsertSwarmSnapshot(res.swarm)
      this.patch({
        selectedSwarmId: res.swarm.id,
        selectedWorkerId: res.swarm.workers[0]?.id ?? null,
      })
      this.showToast('toast.swarmLaunched', { title: res.swarm.title }, 'success')
      void this.loadSwarm({ swarmId: res.swarm.id })
      return res.swarm
    } catch (error: unknown) {
      const message = errorMessage(error)
      this.patch({ error: message })
      this.showToast('toast.swarmLaunchFailed', { error: message })
      return undefined
    } finally {
      this.endSwarmLoading()
    }
  }

  stopSwarm = async (swarmId: string): Promise<SwarmSnapshot | undefined> => {
    this.patch({ error: null })
    try {
      const res = await this.rpc.call('swarm.stop', { swarmId })
      this.upsertSwarmSnapshot(res.swarm)
      this.showToast('toast.swarmStopped', { title: res.swarm.title }, 'success')
      return res.swarm
    } catch (error: unknown) {
      const message = errorMessage(error)
      this.patch({ error: message })
      this.showToast('toast.swarmStopFailed', { error: message })
      return undefined
    }
  }

  spawnWorker = async (request: SpawnWorkerRequest): Promise<boolean> => {
    this.patch({ error: null })
    try {
      const res = await this.rpc.call('swarm.worker.spawn', request)
      const existing = this.snapshot.swarmsById[request.swarmId]
      if (existing !== undefined) {
        const workers = existing.workers.some((w) => w.id === res.worker.id)
          ? existing.workers.map((w) => (w.id === res.worker.id ? res.worker : w))
          : [...existing.workers, res.worker]
        this.upsertSwarmSnapshot({ ...existing, workers })
      }
      this.patch({ selectedWorkerId: res.worker.id })
      this.showToast('toast.workerSpawned', { name: res.worker.name }, 'success')
      return true
    } catch (error: unknown) {
      const message = errorMessage(error)
      this.patch({ error: message })
      this.showToast('toast.workerSpawnFailed', { error: message })
      return false
    }
  }

  steerWorker = async (
    swarmId: string,
    workerId: string,
    text: string,
    mode?: 'steer' | 'follow_up' | 'interrupt_and_reprompt',
  ): Promise<boolean> => {
    const trimmed = text.trim()
    if (trimmed === '') return false
    try {
      await this.rpc.call('swarm.worker.steer', {
        swarmId,
        workerId,
        text: trimmed,
        ...(mode === undefined ? {} : { mode }),
      })
      this.showToast('toast.steerSent', undefined, 'success')
      return true
    } catch (error: unknown) {
      const message = errorMessage(error)
      this.patch({ error: message })
      this.showToast('toast.steerFailed', { error: message })
      return false
    }
  }

  stopWorker = async (swarmId: string, workerId: string): Promise<boolean> => {
    try {
      await this.rpc.call('swarm.worker.stop', { swarmId, workerId })
      this.showToast('toast.workerInterrupted', undefined, 'success')
      return true
    } catch (error: unknown) {
      const message = errorMessage(error)
      this.patch({ error: message })
      return false
    }
  }

  killWorker = async (
    swarmId: string,
    workerId: string,
    cleanupWorktree = false,
  ): Promise<boolean> => {
    try {
      await this.rpc.call('swarm.worker.kill', { swarmId, workerId, cleanupWorktree })
      const existing = this.snapshot.swarmsById[swarmId]
      if (existing !== undefined) {
        const workers = existing.workers.map((w) =>
          w.id === workerId ? { ...w, state: 'killed' as const } : w,
        )
        this.upsertSwarmSnapshot({ ...existing, workers })
      }
      this.showToast('toast.workerKilled', undefined, 'success')
      return true
    } catch (error: unknown) {
      const message = errorMessage(error)
      this.patch({ error: message })
      return false
    }
  }

  fetchWorkerDiff = async (
    swarmId: string,
    workerId: string,
  ): Promise<WorkerDiffData | undefined> => {
    try {
      const res = await this.rpc.call('swarm.worker.diff', { swarmId, workerId })
      this.patch({
        workerDiffs: {
          ...this.snapshot.workerDiffs,
          [workerId]: res,
        },
      })
      return res
    } catch (error: unknown) {
      this.showToast('toast.diffFailed', { error: errorMessage(error) })
      return undefined
    }
  }

  postBoardMessage = async (
    swarmId: string,
    text: string,
    sender = 'human',
    artifacts?: readonly SwarmArtifact[],
  ): Promise<BoardMessage | undefined> => {
    const trimmed = text.trim()
    if (trimmed === '') return undefined
    try {
      const res = await this.rpc.call('swarm.board.post', {
        swarmId,
        text: trimmed,
        sender,
        ...(artifacts === undefined ? {} : { artifacts }),
      })
      this.patch({
        boardMessages: {
          ...this.snapshot.boardMessages,
          [swarmId]: mergeBoardMessage(this.snapshot.boardMessages[swarmId], res.message),
        },
      })
      return res.message
    } catch (error: unknown) {
      const message = errorMessage(error)
      this.patch({ error: message })
      this.showToast('toast.boardPostFailed', { error: message })
      return undefined
    }
  }

  private scheduleOverviewRefresh(): void {
    if (!this.snapshot.overviewAttempted || this.disposed) return
    if (this.overviewRefreshTimer !== null) return
    this.overviewRefreshTimer = setTimeout(() => {
      this.overviewRefreshTimer = null
      if (!this.disposed) {
        void this.loadOverview()
      }
    }, 250)
  }

  loadOverview = async (): Promise<SwarmOverviewResponse | null> => {
    this.patch({ overviewLoading: true, overviewAttempted: true, error: null })
    try {
      const overview = await this.rpc.call('swarm.overview', {})
      const nextById: Record<string, SwarmSnapshot> = { ...this.snapshot.swarmsById }
      const nextBySession: Record<string, string> = { ...this.snapshot.swarmIdBySession }
      for (const entry of overview.entries) {
        nextById[entry.swarm.id] = entry.swarm
        nextBySession[entry.swarm.sessionId] = entry.swarm.id
      }
      this.patch({
        overview,
        swarmsById: nextById,
        swarms: sortSwarms(nextById),
        swarmIdBySession: nextBySession,
      })
      return overview
    } catch (error: unknown) {
      this.patch({ error: errorMessage(error) })
      return this.snapshot.overview
    } finally {
      this.patch({ overviewLoading: false })
    }
  }

  resolvePermission = async (
    requestId: string,
    decision: PermissionDecision,
  ): Promise<boolean> => {
    try {
      await this.rpc.call('swarm.permission.resolve', { requestId, decision })
      // Optimistically clear from any cached swarm snapshot.
      const nextById: Record<string, SwarmSnapshot> = { ...this.snapshot.swarmsById }
      let changed = false
      for (const [id, swarm] of Object.entries(nextById)) {
        if (swarm.pendingPermissions.some((p) => p.requestId === requestId)) {
          nextById[id] = {
            ...swarm,
            pendingPermissions: swarm.pendingPermissions.filter((p) => p.requestId !== requestId),
          }
          changed = true
        }
      }
      if (changed) {
        this.patch({ swarmsById: nextById, swarms: sortSwarms(nextById) })
      }
      return true
    } catch (error: unknown) {
      const message = errorMessage(error)
      this.patch({ error: message })
      this.showToast('toast.permissionFailed', { error: message })
      return false
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.overviewRefreshTimer !== null) {
      clearTimeout(this.overviewRefreshTimer)
      this.overviewRefreshTimer = null
    }
    for (const dispose of this.disposers.splice(0)) {
      dispose()
    }
    this.listeners.clear()
  }
}
