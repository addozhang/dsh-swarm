/**
 * Real-Time 3-Pane Antigravity-inspired Swarm Dashboard (`src/client/views/SwarmDashboardView.tsx`).
 *
 * ZERO DSH or Cordis imports — consumes only `SwarmClientStore`,
 * `../dsh-bridge/atoms.tsx`, `./format.ts`, and frozen types from `../../core/harness/types.ts`.
 *
 * Reusable inside both per-session `conversation.view` ('swarm') and global `main['swarms']`.
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type {
  BoardMessage,
  HarnessSummary,
  PermissionDecision,
  PermissionOption,
  PermissionPolicy,
  PermissionRequest,
  SwarmArtifact,
  SwarmSnapshot,
  SwarmStatus,
  SwarmWorkerSnapshot,
  SwarmWorkerState,
  SwarmWorkerTraceItem,
  WorktreePolicy,
} from '../../core/harness/types.ts'
import type { SettingsSubtab, SwarmClientStore } from '../store.ts'
import {
  Button,
  DiffBlock,
  MarkdownText,
  Modal,
  Pill,
  StateDot,
  Tag,
  type StateDotState,
  type TagTone,
} from '../dsh-bridge/atoms.tsx'
import { useI18n } from '../i18n/context.tsx'
import {
  formatModelDisplayLabel,
  formatTokenCount,
  formatTokenUsageSummary,
  formatTokenUsageTooltip,
  isAcpTransport,
  resolveEffectiveTotalTokens,
} from './format.ts'
import { shortHarnessLabel } from './HarnessComposerSeat.tsx'

export interface SwarmDashboardViewProps {
  readonly store: SwarmClientStore
  readonly sessionId?: string
  readonly swarmId?: string
  readonly embedded?: boolean
  readonly onOpenWorkerSidebar?: (swarmId: string, workerId: string) => void
  readonly onOpenSettings?: (subtab?: SettingsSubtab) => void
}

type BoardFilterMode = 'all' | 'done'

const WORKTREE_OPTIONS: ReadonlyArray<{ value: WorktreePolicy; label: string }> = [
  { value: 'share', label: 'Share worktree' },
  { value: 'branch', label: 'Isolated branch' },
  { value: 'inherit', label: 'Inherit workspace' },
]

export function workerStateToDot(state: SwarmWorkerState): StateDotState {
  switch (state) {
    case 'spawning':
    case 'working':
      return 'ongoing'
    case 'waiting_permission':
      return 'warning'
    case 'waiting':
      return 'done'
    case 'error':
      return 'error'
    case 'stopped':
    case 'killed':
      return 'idle'
  }
}

export function workerStateTone(state: SwarmWorkerState): TagTone {
  switch (state) {
    case 'spawning':
    case 'working':
      return 'info'
    case 'waiting_permission':
      return 'warning'
    case 'waiting':
      return 'success'
    case 'error':
      return 'danger'
    case 'stopped':
    case 'killed':
      return 'neutral'
  }
}

export function workerStateLabel(state: SwarmWorkerState): string {
  switch (state) {
    case 'spawning':
      return 'Spawning'
    case 'working':
      return 'Working'
    case 'waiting_permission':
      return 'Needs approval'
    case 'waiting':
      return 'Waiting'
    case 'stopped':
      return 'Stopped'
    case 'error':
      return 'Error'
    case 'killed':
      return 'Killed'
  }
}

function swarmStatusTone(status: SwarmStatus): TagTone {
  switch (status) {
    case 'running':
      return 'info'
    case 'completed':
      return 'success'
    case 'paused':
      return 'warning'
    case 'failed':
      return 'danger'
    case 'idle':
    case 'stopped':
      return 'neutral'
  }
}

function formatTime(epochMs: number): string {
  try {
    return new Date(epochMs).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch {
    return ''
  }
}

function resolveOptionDecision(
  request: PermissionRequest,
  targetKind: PermissionOption['kind'],
): PermissionDecision {
  const match = request.options.find((opt) => opt.kind === targetKind)
  if (match !== undefined) {
    return { outcome: 'selected', optionId: match.optionId }
  }
  if (targetKind === 'reject_once' || targetKind === 'reject_always') {
    return { outcome: 'cancelled', reason: 'Denied by user in Swarm Dashboard' }
  }
  const fallback = request.options[0]
  if (fallback !== undefined) {
    return { outcome: 'selected', optionId: fallback.optionId }
  }
  return { outcome: 'selected', optionId: targetKind }
}

export function PermissionRequestCard({
  request,
  workerName,
  onResolve,
}: {
  readonly request: PermissionRequest
  readonly workerName?: string
  readonly onResolve: (requestId: string, decision: PermissionDecision) => Promise<boolean>
}) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)

  const handleDecision = async (decision: PermissionDecision): Promise<void> => {
    setBusy(true)
    try {
      await onResolve(request.requestId, decision)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="dsh-swarm-perm-card" data-swarm-permission-card={request.requestId}>
      <div className="dsh-swarm-perm-card__top">
        <div className="dsh-swarm-perm-card__titles">
          <StateDot state="warning" size={7} />
          <strong className="dsh-swarm-perm-card__title">{request.title}</strong>
        </div>
        <div className="dsh-swarm-perm-card__tags">
          {workerName !== undefined && <Tag tone="info">@{workerName}</Tag>}
          <Tag tone="warning">{request.toolKind}</Tag>
        </div>
      </div>
      {request.rawInput !== undefined && (
        <pre className="dsh-swarm-perm-card__input">
          {typeof request.rawInput === 'string'
            ? request.rawInput
            : JSON.stringify(request.rawInput, null, 2)}
        </pre>
      )}
      <div className="dsh-swarm-perm-card__actions">
        <Button
          variant="primary"
          size="sm"
          disabled={busy}
          onClick={() => {
            void handleDecision(resolveOptionDecision(request, 'allow_once'))
          }}
        >
          {t('dash.approvals.allowOnce')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => {
            void handleDecision(resolveOptionDecision(request, 'allow_always'))
          }}
        >
          {t('dash.approvals.allowAlways')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => {
            void handleDecision(resolveOptionDecision(request, 'reject_once'))
          }}
        >
          {t('dash.approvals.deny')}
        </Button>
      </div>
    </div>
  )
}

function tryPrettyJson(text: string): string | null {
  const trimmed = text.trim()
  if (
    (!trimmed.startsWith('{') || !trimmed.endsWith('}')) &&
    (!trimmed.startsWith('[') || !trimmed.endsWith(']'))
  ) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return JSON.stringify(parsed, null, 2)
  } catch {
    return null
  }
}

export function WorkerTraceItemCard({ item }: { readonly item: SwarmWorkerTraceItem }) {
  const { t } = useI18n()
  const [diffOpen, setDiffOpen] = useState(false)
  const prettyJson =
    item.kind === 'tool_call' && item.text !== undefined ? tryPrettyJson(item.text) : null

  return (
    <div
      className={`dsh-swarm-trace-item dsh-swarm-trace-item--${item.kind}`}
      data-swarm-trace-kind={item.kind}
    >
      <div className="dsh-swarm-trace-item__header">
        <div className="dsh-swarm-trace-item__left">
          <Tag
            tone={
              item.kind === 'error'
                ? 'danger'
                : item.kind === 'permission'
                  ? 'warning'
                  : item.kind === 'tool_call'
                    ? 'info'
                    : 'neutral'
            }
          >
            {item.kind === 'tool_call' && item.toolKind !== undefined
              ? `${item.kind}:${item.toolKind}`
              : item.kind}
          </Tag>
          {item.title !== undefined && (
            <span className="dsh-swarm-trace-item__title">{item.title}</span>
          )}
          {item.status !== undefined && <Tag tone="quiet">{item.status}</Tag>}
        </div>
        <span className="dsh-swarm-trace-item__time">{formatTime(item.timestamp)}</span>
      </div>
      {item.text !== undefined && item.text.trim() !== '' && (
        <div className="dsh-swarm-trace-item__body">
          {item.kind === 'message' || item.kind === 'thought' ? (
            <MarkdownText text={item.text} variant="compact" />
          ) : prettyJson !== null ? (
            <pre className="dsh-swarm-trace-item__json">{prettyJson}</pre>
          ) : (
            <div className="dsh-swarm-trace-item__pre">{item.text}</div>
          )}
        </div>
      )}
      {item.diff !== undefined && item.diff.trim() !== '' && (
        <div className="dsh-swarm-trace-item__diff">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setDiffOpen((v) => !v)
            }}
          >
            {diffOpen ? t('common.hideDiff') : t('common.showDiff')}
          </Button>
          {diffOpen && <DiffBlock unifiedDiff={item.diff} title={item.title ?? t('dash.trace.toolDiff')} />}
        </div>
      )}
    </div>
  )
}

function ArtifactCard({ artifact }: { readonly artifact: SwarmArtifact }) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="dsh-swarm-artifact" data-swarm-artifact={artifact.id}>
      <div className="dsh-swarm-artifact__row">
        <div className="dsh-swarm-artifact__meta">
          <Tag tone="info">{t('dash.artifact')}</Tag>
          <code className="dsh-swarm-artifact__path">{artifact.path}</code>
        </div>
        {artifact.diff !== undefined && artifact.diff.trim() !== '' && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setExpanded((v) => !v)
            }}
          >
            {expanded ? t('common.hideDiff') : t('common.viewDiff')}
          </Button>
        )}
      </div>
      {artifact.summary.trim() !== '' && (
        <div className="dsh-swarm-artifact__summary">{artifact.summary}</div>
      )}
      {expanded && artifact.diff !== undefined && (
        <DiffBlock unifiedDiff={artifact.diff} title={artifact.path} />
      )}
    </div>
  )
}

function BoardMessageCard({ message }: { readonly message: BoardMessage }) {
  return (
    <article
      className={
        message.isDone
          ? 'dsh-swarm-board-msg dsh-swarm-board-msg--done'
          : 'dsh-swarm-board-msg'
      }
      data-swarm-board-seq={message.seq}
    >
      <header className="dsh-swarm-board-msg__header">
        <div className="dsh-swarm-board-msg__meta">
          <span className="dsh-swarm-board-msg__seq">#{message.seq}</span>
          <strong className="dsh-swarm-board-msg__sender">{message.sender}</strong>
          {message.mentions.map((mention) => (
            <Tag key={mention} tone={mention === 'all' ? 'warning' : 'info'}>
              @{mention}
            </Tag>
          ))}
          {message.isDone && <Tag tone="success">[done]</Tag>}
        </div>
        <span className="dsh-swarm-board-msg__time">{formatTime(message.createdAt)}</span>
      </header>
      <div className="dsh-swarm-board-msg__body">
        <MarkdownText text={message.text} variant="compact" />
      </div>
      {message.artifacts.length > 0 && (
        <div className="dsh-swarm-board-msg__artifacts">
          {message.artifacts.map((art) => (
            <ArtifactCard key={art.id} artifact={art} />
          ))}
        </div>
      )}
    </article>
  )
}

export function SwarmDashboardView({
  store,
  sessionId,
  swarmId,
  embedded = false,
  onOpenWorkerSidebar,
  onOpenSettings,
}: SwarmDashboardViewProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const { t } = useI18n()

  const acpApprovalOptions = useMemo<ReadonlyArray<{ value: PermissionPolicy; label: string }>>(
    () => [
      { value: 'ask', label: t('policy.ask') },
      { value: 'auto-safe', label: t('policy.autoSafe') },
      { value: 'auto-edit', label: t('policy.autoEdit') },
      { value: 'yolo', label: t('policy.yolo') },
    ],
    [t],
  )

  const worktreeOptions = useMemo<ReadonlyArray<{ value: WorktreePolicy; label: string }>>(
    () => [
      { value: 'share', label: t('worktree.share') },
      { value: 'branch', label: t('worktree.branch') },
      { value: 'inherit', label: t('worktree.inheritWorkspace') },
    ],
    [t],
  )

  // Launch form state (when no swarm exists for this session)
  const [launchTitle, setLaunchTitle] = useState('')
  const [launchGoal, setLaunchGoal] = useState('')

  // Board filter & human broadcast composer state
  const [boardFilterMode, setBoardFilterMode] = useState<BoardFilterMode>('all')
  const [boardFilterSender, setBoardFilterSender] = useState<string>('')
  const [boardTarget, setBoardTarget] = useState<string>('all')
  const [boardDraft, setBoardDraft] = useState('')
  const [postingBoard, setPostingBoard] = useState(false)

  // Quick steer input in right pane
  const [steerDraft, setSteerDraft] = useState('')
  const [steering, setSteering] = useState(false)

  // Add Worker modal state
  const [addWorkerOpen, setAddWorkerOpen] = useState(false)
  const [workerName, setWorkerName] = useState('')
  const [workerRole, setWorkerRole] = useState('worker')
  const [workerHarnessId, setWorkerHarnessId] = useState('')
  const [workerWorktree, setWorkerWorktree] = useState<WorktreePolicy>('share')
  const [workerPermission, setWorkerPermission] = useState<PermissionPolicy>('auto-safe')
  const [workerBrief, setWorkerBrief] = useState('')
  const [spawningWorker, setSpawningWorker] = useState(false)

  // Diff modal state
  const [diffWorkerId, setDiffWorkerId] = useState<string | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)

  useEffect(() => {
    if (!state.initialAttempted && !state.loading) {
      void store.loadInitial()
    }
  }, [state.initialAttempted, state.loading, store])

  useEffect(() => {
    if (
      sessionId !== undefined &&
      sessionId !== '' &&
      state.sessionConfigAttempted[sessionId] !== true &&
      state.sessionConfigLoading[sessionId] !== true
    ) {
      void store.loadSessionConfig(sessionId)
    }
  }, [sessionId, state.sessionConfigAttempted, state.sessionConfigLoading, store])

  // Load swarm for sessionId or explicit swarmId once
  useEffect(() => {
    if (swarmId !== undefined && swarmId !== '') {
      if (state.boardMessages[swarmId] === undefined && !state.swarmLoading) {
        void store.loadSwarm({ swarmId })
      }
      return
    }
    if (
      sessionId !== undefined &&
      sessionId !== '' &&
      state.swarmAttemptedBySession[sessionId] !== true &&
      !state.swarmLoading
    ) {
      void store.loadSwarm({ sessionId })
    }
  }, [
    swarmId,
    sessionId,
    state.boardMessages,
    state.swarmAttemptedBySession,
    state.swarmLoading,
    store,
  ])

  const resolvedSwarmId = useMemo<string | null>(() => {
    if (swarmId !== undefined && swarmId !== '') return swarmId
    if (sessionId !== undefined && sessionId !== '') {
      return state.swarmIdBySession[sessionId] ?? null
    }
    return state.selectedSwarmId
  }, [swarmId, sessionId, state.swarmIdBySession, state.selectedSwarmId])

  const swarm: SwarmSnapshot | undefined =
    resolvedSwarmId !== null ? state.swarmsById[resolvedSwarmId] : undefined

  const enabledHarnesses = useMemo<readonly HarnessSummary[]>(
    () => state.harnesses.filter((h) => h.config.enabled),
    [state.harnesses],
  )

  const harnessById = useMemo(() => {
    const map = new Map<string, HarnessSummary>()
    for (const h of state.harnesses) map.set(h.config.id, h)
    return map
  }, [state.harnesses])

  useEffect(() => {
    if (workerHarnessId === '' && enabledHarnesses.length > 0) {
      const firstExternal = enabledHarnesses.find((h) => h.config.id !== 'dsh-native')
      setWorkerHarnessId((firstExternal ?? enabledHarnesses[0])?.config.id ?? 'dsh-native')
    }
  }, [workerHarnessId, enabledHarnesses])

  const selectedWorker: SwarmWorkerSnapshot | undefined = useMemo(() => {
    if (swarm === undefined) return undefined
    if (state.selectedWorkerId !== null) {
      const match = swarm.workers.find((w) => w.id === state.selectedWorkerId)
      if (match !== undefined) return match
    }
    return swarm.workers[0]
  }, [swarm, state.selectedWorkerId])

  const messages = useMemo<readonly BoardMessage[]>(
    () => (swarm !== undefined ? (state.boardMessages[swarm.id] ?? []) : []),
    [swarm, state.boardMessages],
  )

  const filteredMessages = useMemo<readonly BoardMessage[]>(() => {
    return messages.filter((msg) => {
      if (boardFilterMode === 'done' && !msg.isDone) return false
      if (boardFilterSender !== '' && msg.sender !== boardFilterSender) return false
      return true
    })
  }, [messages, boardFilterMode, boardFilterSender])

  const selectedTraces = useMemo<readonly SwarmWorkerTraceItem[]>(
    () => (selectedWorker !== undefined ? (state.workerTraces[selectedWorker.id] ?? []) : []),
    [selectedWorker, state.workerTraces],
  )

  const sessionConfig =
    sessionId !== undefined && sessionId !== '' ? state.sessionConfigs[sessionId] : undefined

  const handleLaunchSwarm = async (): Promise<void> => {
    const goal = launchGoal.trim()
    if (goal === '' || sessionId === undefined || sessionId === '') return
    await store.startSwarm({
      sessionId,
      ...(launchTitle.trim() === '' ? {} : { title: launchTitle.trim() }),
      goal,
      ...(sessionConfig === undefined ? {} : { config: sessionConfig }),
    })
  }

  const handlePostBoard = async (): Promise<void> => {
    if (swarm === undefined) return
    const raw = boardDraft.trim()
    if (raw === '') return
    const prefix =
      boardTarget !== '' && !raw.includes(`@${boardTarget}`) ? `@${boardTarget} ` : ''
    setPostingBoard(true)
    try {
      const posted = await store.postBoardMessage(swarm.id, `${prefix}${raw}`, 'human')
      if (posted !== undefined) setBoardDraft('')
    } finally {
      setPostingBoard(false)
    }
  }

  const handleSteerSelected = async (mode: 'steer' | 'follow_up'): Promise<void> => {
    if (swarm === undefined || selectedWorker === undefined) return
    const raw = steerDraft.trim()
    if (raw === '') return
    setSteering(true)
    try {
      const ok = await store.steerWorker(swarm.id, selectedWorker.id, raw, mode)
      if (ok) setSteerDraft('')
    } finally {
      setSteering(false)
    }
  }

  const handleSpawnWorker = async (): Promise<void> => {
    if (swarm === undefined) return
    const cleanName = workerName.trim().toLowerCase().replace(/[^a-z0-9-_]/g, '-')
    const cleanBrief = workerBrief.trim()
    const targetHarness = workerHarnessId || enabledHarnesses[0]?.config.id || 'dsh-native'
    if (cleanName === '' || cleanBrief === '') return
    const summary = harnessById.get(targetHarness)
    const acp = summary !== undefined && isAcpTransport(summary.config.transport)
    setSpawningWorker(true)
    try {
      const ok = await store.spawnWorker({
        swarmId: swarm.id,
        name: cleanName,
        role: workerRole.trim() || cleanName,
        harnessId: targetHarness,
        brief: cleanBrief,
        worktreePolicy: workerWorktree,
        ...(acp ? { permissionPolicy: workerPermission } : {}),
      })
      if (ok) {
        setAddWorkerOpen(false)
        setWorkerName('')
        setWorkerBrief('')
      }
    } finally {
      setSpawningWorker(false)
    }
  }

  const handleOpenDiff = async (worker: SwarmWorkerSnapshot): Promise<void> => {
    if (swarm === undefined) return
    setDiffWorkerId(worker.id)
    setDiffLoading(true)
    try {
      await store.fetchWorkerDiff(swarm.id, worker.id)
    } finally {
      setDiffLoading(false)
    }
  }

  // Empty / Launch State when no Swarm exists yet
  if (swarm === undefined) {
    const participants = sessionConfig?.participants ?? []
    const coordinatorId = sessionConfig?.coordinatorHarnessId ?? 'dsh-native'
    const coordinatorLabel = shortHarnessLabel(harnessById.get(coordinatorId), coordinatorId)
    return (
      <div
        className={
          embedded
            ? 'dsh-swarm-dash dsh-swarm-dash--empty dsh-swarm-dash--embedded'
            : 'dsh-swarm-dash dsh-swarm-dash--empty'
        }
        data-swarm-dashboard="empty"
      >
        <div className="dsh-swarm-launch-card">
          <div className="dsh-swarm-launch-card__header">
            <div>
              <h3 className="dsh-swarm-detail__title">{t('dash.launch.title')}</h3>
              <p className="dsh-swarm-subtitle">{t('dash.launch.subtitle')}</p>
            </div>
            {onOpenSettings !== undefined && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  onOpenSettings('presets')
                }}
              >
                {t('dash.launch.configureTeam')}
              </Button>
            )}
          </div>

          <div className="dsh-swarm-launch-card__roster">
            <Tag tone="info">{t('dock.lead', { name: coordinatorLabel })}</Tag>
            {participants.length > 0 ? (
              participants.map((p) => (
                <Tag key={p.id || `${p.harnessId}:${p.roleName}`} tone="neutral">
                  {p.roleName} ×{p.count} · {shortHarnessLabel(harnessById.get(p.harnessId), p.harnessId)}
                </Tag>
              ))
            ) : (
              <span className="dsh-swarm-hint">{t('dash.launch.noParticipants')}</span>
            )}
          </div>

          {sessionId !== undefined && sessionId !== '' ? (
            <div className="dsh-swarm-section">
              <label className="dsh-swarm-field">
                <span className="dsh-swarm-label">{t('dash.launch.swarmTitle')}</span>
                <input
                  aria-label="Swarm title"
                  className="dsh-swarm-input"
                  placeholder={t('dash.launch.titlePlaceholder')}
                  value={launchTitle}
                  onChange={(event) => {
                    setLaunchTitle(event.target.value)
                  }}
                />
              </label>
              <label className="dsh-swarm-field">
                <span className="dsh-swarm-label">{t('dash.launch.goal')}</span>
                <textarea
                  aria-label="Swarm goal"
                  rows={4}
                  className="dsh-swarm-textarea"
                  placeholder={t('dash.launch.goalPlaceholder')}
                  value={launchGoal}
                  onChange={(event) => {
                    setLaunchGoal(event.target.value)
                  }}
                />
              </label>
              <div className="dsh-swarm-footer">
                <span className="dsh-swarm-hint">{t('dash.launch.hint')}</span>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={state.swarmLoading || launchGoal.trim() === ''}
                  onClick={() => {
                    void handleLaunchSwarm()
                  }}
                >
                  {state.swarmLoading ? t('dash.launch.launching') : t('dash.launch.cta')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="dsh-swarm-empty">{t('dash.launch.noActive')}</div>
          )}
        </div>
      </div>
    )
  }

  const workingCount = swarm.workers.filter(
    (w) => w.state === 'working' || w.state === 'spawning',
  ).length
  const waitingCount = swarm.workers.filter((w) => w.state === 'waiting').length
  const approvalsCount = swarm.pendingPermissions.length
  const swarmTotalTokens = resolveEffectiveTotalTokens(swarm.usage)
  const swarmTokensTooltip = formatTokenUsageTooltip(swarm.usage, t)
  const selectedModalHarness = harnessById.get(workerHarnessId)
  const modalIsAcp =
    selectedModalHarness !== undefined && isAcpTransport(selectedModalHarness.config.transport)
  const activeDiff = diffWorkerId !== null ? state.workerDiffs[diffWorkerId] : undefined
  const activeDiffWorker =
    diffWorkerId !== null ? swarm.workers.find((w) => w.id === diffWorkerId) : undefined

  return (
    <div
      className={embedded ? 'dsh-swarm-dash dsh-swarm-dash--embedded' : 'dsh-swarm-dash'}
      data-swarm-dashboard={swarm.id}
    >
      {/* Top Overview Bar */}
      <header className="dsh-swarm-overview" data-swarm-overview="">
        <div className="dsh-swarm-overview__main">
          <div className="dsh-swarm-overview__title-row">
            <h3 className="dsh-swarm-detail__title">{swarm.title}</h3>
            <Tag tone={swarmStatusTone(swarm.status)}>{t(`swarm.status.${swarm.status}`)}</Tag>
            {swarmTotalTokens !== undefined && swarmTotalTokens > 0 && (
              <span
                className="dsh-swarm-token-badge"
                data-swarm-total-tokens=""
                title={swarmTokensTooltip}
              >
                <Tag tone="quiet">
                  {t('tokens.workersPill', { count: formatTokenCount(swarmTotalTokens) })}
                </Tag>
              </span>
            )}
            <span className="dsh-swarm-overview__metrics">
              {t('dock.workingWaiting', { working: workingCount, waiting: waitingCount })}
              {approvalsCount > 0 ? ` · ${t('dock.approvals', { count: approvalsCount })}` : ''}
            </span>
          </div>
          {swarm.goal.trim() !== '' && (
            <p className="dsh-swarm-overview__goal">{swarm.goal}</p>
          )}
          {swarm.threads.length > 0 && (
            <div className="dsh-swarm-overview__threads" aria-label="Planned workstreams">
              {swarm.threads.map((thread) => (
                <Tag
                  key={thread.id}
                  tone={
                    thread.status === 'done'
                      ? 'success'
                      : thread.status === 'in_progress'
                        ? 'info'
                        : 'neutral'
                  }
                >
                  {thread.title} ({t(`thread.status.${thread.status}`)})
                </Tag>
              ))}
            </div>
          )}
        </div>
        <div className="dsh-swarm-overview__actions">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setAddWorkerOpen(true)
            }}
          >
            {t('dash.addWorker')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={swarm.status === 'stopped' || swarm.status === 'completed'}
            onClick={() => {
              void store.stopSwarm(swarm.id)
            }}
          >
            {t('dash.stopAll')}
          </Button>
        </div>
      </header>

      {/* 3-Pane Body */}
      <div className="dsh-swarm-3pane">
        {/* Left Pane: Live Roster */}
        <aside className="dsh-swarm-pane dsh-swarm-pane--roster" aria-label="Live worker roster">
          <div className="dsh-swarm-pane__head">
            <span className="dsh-swarm-pane__title">
              {t('dash.roster.title', { count: swarm.workers.length })}
            </span>
            <Tag tone="quiet">
              {t('dock.lead', {
                name: shortHarnessLabel(harnessById.get(swarm.coordinatorHarnessId), swarm.coordinatorHarnessId),
              })}
            </Tag>
          </div>
          <div className="dsh-swarm-pane__scroll">
            {swarm.workers.length === 0 ? (
              <div className="dsh-swarm-empty">{t('dash.roster.empty')}</div>
            ) : (
              <div className="dsh-swarm-roster-list">
                {swarm.workers.map((worker) => {
                  const selected = selectedWorker?.id === worker.id
                  const harnessLabel = shortHarnessLabel(
                    harnessById.get(worker.harnessId),
                    worker.harnessId,
                  )
                  const isAlive = worker.state !== 'killed'
                  const workerTokenSummary = formatTokenUsageSummary(worker.usage, t)
                  const workerTokenTooltip = formatTokenUsageTooltip(worker.usage, t)
                  return (
                    <div
                      key={worker.id}
                      role="button"
                      tabIndex={0}
                      data-swarm-worker-row={worker.id}
                      className={
                        selected
                          ? 'dsh-swarm-worker-card dsh-swarm-worker-card--active'
                          : 'dsh-swarm-worker-card'
                      }
                      onClick={() => {
                        store.selectWorker(worker.id)
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          store.selectWorker(worker.id)
                        }
                      }}
                    >
                      <div className="dsh-swarm-worker-card__top">
                        <div className="dsh-swarm-worker-card__id">
                          <StateDot state={workerStateToDot(worker.state)} size={7} />
                          <strong className="dsh-swarm-worker-card__name">@{worker.name}</strong>
                        </div>
                        <Tag tone={workerStateTone(worker.state)}>
                          {t(`worker.state.${worker.state}`)}
                        </Tag>
                      </div>

                      <div className="dsh-swarm-worker-card__tags">
                        <Tag tone="info">{harnessLabel}</Tag>
                        <Tag tone="neutral">{worker.role}</Tag>
                        {worker.model !== undefined && (
                          <Tag tone="quiet">{formatModelDisplayLabel(worker.model)}</Tag>
                        )}
                        <Tag tone="quiet">{worker.turnCount}t</Tag>
                        {workerTokenSummary !== null && (
                          <span
                            className="dsh-swarm-token-badge"
                            data-swarm-worker-tokens={worker.id}
                            title={workerTokenTooltip}
                          >
                            <Tag tone="quiet">{workerTokenSummary}</Tag>
                          </span>
                        )}
                      </div>

                      <div className="dsh-swarm-worker-card__meta">
                        <span
                          className="dsh-swarm-worker-card__cwd"
                          title={worker.worktreeWarning ?? worker.cwd}
                        >
                          {worker.isWorktree && worker.worktreeBranch !== undefined
                            ? `⎇ ${worker.worktreeBranch}`
                            : t(`worktree.${worker.worktreePolicy}`)}
                          {worker.worktreeWarning !== undefined ? ' ⚠' : ''}
                        </span>
                        {worker.pendingPermissionCount > 0 && (
                          <Tag tone="warning">⚠ {worker.pendingPermissionCount}</Tag>
                        )}
                      </div>

                      {worker.error !== undefined && (
                        <div className="dsh-swarm-worker-card__error">{worker.error}</div>
                      )}

                      <div
                        className="dsh-swarm-worker-card__actions"
                        onClick={(event) => {
                          event.stopPropagation()
                        }}
                      >
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={!isAlive}
                          onClick={() => {
                            store.selectWorker(worker.id)
                            setBoardTarget(worker.name)
                          }}
                        >
                          {t('common.steer')}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={worker.state !== 'working' && worker.state !== 'spawning'}
                          onClick={() => {
                            void store.stopWorker(swarm.id, worker.id)
                          }}
                        >
                          {t('common.stop')}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={!worker.isWorktree}
                          title={
                            worker.isWorktree
                              ? t('dash.roster.diffTooltip')
                              : t('dash.roster.diffWorktreeOnly')
                          }
                          onClick={() => {
                            void handleOpenDiff(worker)
                          }}
                        >
                          {t('common.diff')}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={!isAlive}
                          onClick={() => {
                            void store.killWorker(swarm.id, worker.id, false)
                          }}
                        >
                          {t('common.kill')}
                        </Button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </aside>

        {/* Center Pane: Shared Board & Interaction Timeline */}
        <section className="dsh-swarm-pane dsh-swarm-pane--board" aria-label="Shared Swarm board">
          <div className="dsh-swarm-pane__head">
            <span className="dsh-swarm-pane__title">
              {t('dash.board.title', { head: swarm.boardHead })}
            </span>
            <div className="dsh-swarm-board-filters">
              <Pill
                active={boardFilterMode === 'all'}
                onClick={() => {
                  setBoardFilterMode('all')
                }}
              >
                {t('dash.board.all', { count: messages.length })}
              </Pill>
              <Pill
                active={boardFilterMode === 'done'}
                onClick={() => {
                  setBoardFilterMode('done')
                }}
              >
                {t('dash.board.done')}
              </Pill>
              <select
                aria-label="Filter board by sender"
                className="dsh-swarm-select dsh-swarm-select--compact"
                value={boardFilterSender}
                onChange={(event) => {
                  setBoardFilterSender(event.target.value)
                }}
              >
                <option value="">{t('dash.board.allSenders')}</option>
                <option value="human">human</option>
                <option value="coordinator">coordinator</option>
                {swarm.workers.map((w) => (
                  <option key={w.id} value={w.name}>
                    @{w.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="dsh-swarm-pane__scroll dsh-swarm-board-feed" data-swarm-board-feed="">
            {filteredMessages.length === 0 ? (
              <div className="dsh-swarm-empty">{t('dash.board.empty')}</div>
            ) : (
              filteredMessages.map((msg) => <BoardMessageCard key={msg.seq} message={msg} />)
            )}
          </div>

          <div className="dsh-swarm-board-composer">
            <select
              aria-label="Board mention target"
              className="dsh-swarm-select dsh-swarm-select--compact dsh-swarm-board-composer__target"
              value={boardTarget}
              onChange={(event) => {
                setBoardTarget(event.target.value)
              }}
            >
              <option value="all">@all</option>
              <option value="coordinator">@coordinator</option>
              {swarm.workers
                .filter((w) => w.state !== 'killed')
                .map((w) => (
                  <option key={w.id} value={w.name}>
                    @{w.name}
                  </option>
                ))}
            </select>
            <input
              aria-label="Post message to Swarm board"
              className="dsh-swarm-input"
              placeholder={t('dash.board.placeholder', { target: boardTarget })}
              value={boardDraft}
              onChange={(event) => {
                setBoardDraft(event.target.value)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  void handlePostBoard()
                }
              }}
            />
            <Button
              variant="primary"
              size="sm"
              disabled={postingBoard || boardDraft.trim() === ''}
              onClick={() => {
                void handlePostBoard()
              }}
            >
              {t('common.send')}
            </Button>
          </div>
        </section>

        {/* Right Pane: Pending Approvals Queue + Live Worker Trace */}
        <section className="dsh-swarm-pane dsh-swarm-pane--trace" aria-label="Worker inspector and approvals">
          {/* Pinned Pending Approvals */}
          {swarm.pendingPermissions.length > 0 && (
            <div className="dsh-swarm-approvals" data-swarm-approvals-queue="">
              <div className="dsh-swarm-approvals__head">
                <StateDot state="warning" size={7} />
                <span>{t('dash.approvals.title', { count: swarm.pendingPermissions.length })}</span>
              </div>
              <div className="dsh-swarm-approvals__list">
                {swarm.pendingPermissions.map((req) => {
                  const worker = swarm.workers.find((w) => w.id === req.workerId)
                  return (
                    <PermissionRequestCard
                      key={req.requestId}
                      request={req}
                      workerName={worker?.name}
                      onResolve={store.resolvePermission}
                    />
                  )
                })}
              </div>
            </div>
          )}

          <div className="dsh-swarm-pane__head">
            <span className="dsh-swarm-pane__title">
              {selectedWorker !== undefined
                ? t('dash.trace.title', { name: selectedWorker.name })
                : t('dash.trace.titleEmpty')}
            </span>
            {selectedWorker !== undefined && onOpenWorkerSidebar !== undefined && (
              <Button
                variant="outline"
                size="sm"
                className="dsh-swarm-nowrap-btn"
                onClick={() => {
                  onOpenWorkerSidebar(swarm.id, selectedWorker.id)
                }}
              >
                {t('common.openRightSidebar')}
              </Button>
            )}
          </div>

          <div className="dsh-swarm-pane__scroll dsh-swarm-trace-feed" data-swarm-trace-feed="">
            {selectedWorker === undefined ? (
              <div className="dsh-swarm-empty">{t('dash.trace.selectWorker')}</div>
            ) : selectedTraces.length === 0 ? (
              <div className="dsh-swarm-empty">
                {t('dash.trace.waiting', { name: selectedWorker.name })}
              </div>
            ) : (
              selectedTraces.map((item) => <WorkerTraceItemCard key={item.id} item={item} />)
            )}
          </div>

          {selectedWorker !== undefined && selectedWorker.state !== 'killed' && (
            <div className="dsh-swarm-steer-bar">
              <input
                aria-label={`Steer @${selectedWorker.name}`}
                className="dsh-swarm-input"
                placeholder={t('dash.trace.steerPlaceholder', { name: selectedWorker.name })}
                value={steerDraft}
                onChange={(event) => {
                  setSteerDraft(event.target.value)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault()
                    void handleSteerSelected('steer')
                  }
                }}
              />
              <Button
                variant="primary"
                size="sm"
                disabled={steering || steerDraft.trim() === ''}
                onClick={() => {
                  void handleSteerSelected('steer')
                }}
              >
                {t('common.steer')}
              </Button>
            </div>
          )}
        </section>
      </div>

      {/* + Add Worker Modal */}
      <Modal
        open={addWorkerOpen}
        onClose={() => {
          setAddWorkerOpen(false)
        }}
        title={t('dash.modal.addWorker.title')}
        description={t('dash.modal.addWorker.desc')}
        footer={
          <>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setAddWorkerOpen(false)
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={spawningWorker || workerName.trim() === '' || workerBrief.trim() === ''}
              onClick={() => {
                void handleSpawnWorker()
              }}
            >
              {spawningWorker ? t('dash.modal.addWorker.spawning') : t('dash.modal.addWorker.spawn')}
            </Button>
          </>
        }
      >
        <div className="dsh-swarm-grid">
          <label className="dsh-swarm-field">
            <span className="dsh-swarm-label">{t('dash.modal.addWorker.name')}</span>
            <input
              aria-label="New worker name"
              className="dsh-swarm-input dsh-swarm-input--mono"
              placeholder="e.g. backend-dev"
              value={workerName}
              onChange={(event) => {
                setWorkerName(event.target.value)
              }}
            />
          </label>
          <label className="dsh-swarm-field">
            <span className="dsh-swarm-label">{t('dash.modal.addWorker.role')}</span>
            <input
              aria-label="New worker role"
              className="dsh-swarm-input"
              placeholder="e.g. coder, reviewer, verifier"
              value={workerRole}
              onChange={(event) => {
                setWorkerRole(event.target.value)
              }}
            />
          </label>
          <label className="dsh-swarm-field">
            <span className="dsh-swarm-label">{t('presets.harness')}</span>
            <select
              aria-label="New worker harness"
              className="dsh-swarm-select"
              value={workerHarnessId}
              onChange={(event) => {
                setWorkerHarnessId(event.target.value)
              }}
            >
              {enabledHarnesses.map((h) => (
                <option key={h.config.id} value={h.config.id}>
                  {h.config.name} ({h.config.transport})
                </option>
              ))}
            </select>
          </label>
          <label className="dsh-swarm-field">
            <span className="dsh-swarm-label">{t('presets.worktree')}</span>
            <select
              aria-label="New worker worktree policy"
              className="dsh-swarm-select"
              value={workerWorktree}
              onChange={(event) => {
                setWorkerWorktree(event.target.value as WorktreePolicy)
              }}
            >
              {worktreeOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
          {modalIsAcp && (
            <label className="dsh-swarm-field dsh-swarm-field--full">
              <span className="dsh-swarm-label">{t('presets.acpCallback')}</span>
              <select
                aria-label="New worker ACP approval callback"
                className="dsh-swarm-select"
                value={workerPermission}
                onChange={(event) => {
                  setWorkerPermission(event.target.value as PermissionPolicy)
                }}
              >
                {acpApprovalOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="dsh-swarm-field dsh-swarm-field--full">
            <span className="dsh-swarm-label">{t('dash.modal.addWorker.brief')}</span>
            <textarea
              aria-label="New worker brief"
              rows={4}
              className="dsh-swarm-textarea"
              placeholder={t('dash.modal.addWorker.briefPlaceholder')}
              value={workerBrief}
              onChange={(event) => {
                setWorkerBrief(event.target.value)
              }}
            />
          </label>
        </div>
      </Modal>

      {/* Worktree Diff Modal */}
      <Modal
        open={diffWorkerId !== null}
        onClose={() => {
          setDiffWorkerId(null)
        }}
        title={
          activeDiffWorker !== undefined
            ? t('dash.modal.diff.title', { name: activeDiffWorker.name })
            : t('common.diff')
        }
        description={activeDiff?.worktreePath}
        footer={
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setDiffWorkerId(null)
            }}
          >
            {t('common.close')}
          </Button>
        }
      >
        {diffLoading ? (
          <div className="dsh-swarm-empty">{t('dash.modal.diff.loading')}</div>
        ) : activeDiff === undefined || activeDiff.diff.trim() === '' ? (
          <div className="dsh-swarm-empty">{t('dash.modal.diff.empty')}</div>
        ) : (
          <div className="dsh-swarm-section">
            {activeDiff.stat.trim() !== '' && (
              <pre className="dsh-swarm-diag__pre">{activeDiff.stat}</pre>
            )}
            <DiffBlock
              unifiedDiff={activeDiff.diff}
              title={activeDiff.worktreePath}
            />
          </div>
        )}
      </Modal>
    </div>
  )
}
