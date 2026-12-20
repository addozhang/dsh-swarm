/**
 * Right-Sidebar Live Worker Drilldown Tab (`src/client/views/WorkerDrilldownTab.tsx`).
 *
 * ZERO DSH or Cordis imports — consumes only `SwarmClientStore`,
 * `../dsh-bridge/atoms.tsx`, `./SwarmDashboardView.tsx`, and `./format.ts`.
 *
 * Mounted inside DSH's `ui-sidebar-right` via `dsh-resource://swarm-worker/<swarmId>/<workerId>`
 * so users can monitor & steer heterogeneous workers side-by-side with the main conversation.
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { SwarmClientStore } from '../store.ts'
import { Button, DiffBlock, StateDot, Tag } from '../dsh-bridge/atoms.tsx'
import { useI18n } from '../i18n/context.tsx'
import {
  formatModelDisplayLabel,
  formatTokenUsageSummary,
  formatTokenUsageTooltip,
} from './format.ts'
import { shortHarnessLabel } from './HarnessComposerSeat.tsx'
import {
  PermissionRequestCard,
  WorkerTraceItemCard,
  workerStateToDot,
  workerStateTone,
} from './SwarmDashboardView.tsx'

export interface WorkerDrilldownTabProps {
  readonly store: SwarmClientStore
  readonly swarmId: string
  readonly workerId: string
}

export function WorkerDrilldownTab({
  store,
  swarmId,
  workerId,
}: WorkerDrilldownTabProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const { t } = useI18n()
  const [steerText, setSteerText] = useState('')
  const [steering, setSteering] = useState(false)
  const [showDiff, setShowDiff] = useState(false)
  const [diffLoading, setDiffLoading] = useState(false)

  useEffect(() => {
    if (state.swarmsById[swarmId] === undefined && !state.swarmLoading) {
      void store.loadSwarm({ swarmId })
    }
  }, [swarmId, state.swarmsById, state.swarmLoading, store])

  const swarm = state.swarmsById[swarmId]
  const worker = useMemo(
    () => swarm?.workers.find((w) => w.id === workerId),
    [swarm, workerId],
  )
  const traces = state.workerTraces[workerId] ?? []
  const workerPermissions = useMemo(
    () => (swarm?.pendingPermissions ?? []).filter((req) => req.workerId === workerId),
    [swarm, workerId],
  )
  const harnessSummary = useMemo(
    () => state.harnesses.find((h) => h.config.id === worker?.harnessId),
    [state.harnesses, worker?.harnessId],
  )
  const diffData = state.workerDiffs[workerId]

  const handleSteer = async (mode: 'steer' | 'follow_up'): Promise<void> => {
    const trimmed = steerText.trim()
    if (trimmed === '') return
    setSteering(true)
    try {
      const ok = await store.steerWorker(swarmId, workerId, trimmed, mode)
      if (ok) setSteerText('')
    } finally {
      setSteering(false)
    }
  }

  const handleToggleDiff = async (): Promise<void> => {
    if (showDiff) {
      setShowDiff(false)
      return
    }
    setShowDiff(true)
    setDiffLoading(true)
    try {
      await store.fetchWorkerDiff(swarmId, workerId)
    } finally {
      setDiffLoading(false)
    }
  }

  if (worker === undefined) {
    return (
      <div className="dsh-swarm-drilldown" data-swarm-worker-drilldown={workerId}>
        <div className="dsh-swarm-empty">
          {state.swarmLoading
            ? t('drilldown.loading')
            : t('drilldown.notFound', { workerId, swarmId })}
        </div>
      </div>
    )
  }

  const harnessLabel = shortHarnessLabel(harnessSummary, worker.harnessId)
  const isAlive = worker.state !== 'killed'
  const workerTokenSummary = formatTokenUsageSummary(worker.usage, t)
  const workerTokenTooltip = formatTokenUsageTooltip(worker.usage, t)

  return (
    <div className="dsh-swarm-drilldown" data-swarm-worker-drilldown={worker.id}>
      <header className="dsh-swarm-drilldown__header">
        <div className="dsh-swarm-drilldown__title-row">
          <div className="dsh-swarm-worker-card__id">
            <StateDot state={workerStateToDot(worker.state)} size={8} />
            <strong className="dsh-swarm-drilldown__name">@{worker.name}</strong>
            <Tag tone={workerStateTone(worker.state)}>
              {t(`worker.state.${worker.state}`)}
            </Tag>
          </div>
          <div className="dsh-swarm-drilldown__actions">
            <Button
              variant="outline"
              size="sm"
              className="dsh-swarm-nowrap-btn"
              disabled={!worker.isWorktree}
              title={
                worker.isWorktree
                  ? t('dash.roster.diffTooltip')
                  : t('dash.roster.diffWorktreeOnly')
              }
              onClick={() => {
                void handleToggleDiff()
              }}
            >
              {showDiff ? t('common.hideDiff') : t('common.diff')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="dsh-swarm-nowrap-btn"
              disabled={worker.state !== 'working' && worker.state !== 'spawning'}
              onClick={() => {
                void store.stopWorker(swarmId, worker.id)
              }}
            >
              {t('common.stop')}
            </Button>
          </div>
        </div>

        <div className="dsh-swarm-worker-card__tags">
          <Tag tone="info">{harnessLabel}</Tag>
          <Tag tone="neutral">{worker.role}</Tag>
          {worker.model !== undefined && (
            <Tag tone="quiet">{formatModelDisplayLabel(worker.model)}</Tag>
          )}
          {worker.isWorktree && worker.worktreeBranch !== undefined && (
            <Tag tone="quiet">⎇ {worker.worktreeBranch}</Tag>
          )}
          {workerTokenSummary !== null && (
            <span
              className="dsh-swarm-token-badge"
              data-swarm-drilldown-tokens=""
              title={workerTokenTooltip}
            >
              <Tag tone="quiet">{workerTokenSummary}</Tag>
            </span>
          )}
        </div>
      </header>

      {workerPermissions.length > 0 && (
        <div className="dsh-swarm-approvals" data-swarm-drilldown-approvals="">
          <div className="dsh-swarm-approvals__head">
            <StateDot state="warning" size={7} />
            <span>{t('dash.approvals.title', { count: workerPermissions.length })}</span>
          </div>
          <div className="dsh-swarm-approvals__list">
            {workerPermissions.map((req) => (
              <PermissionRequestCard
                key={req.requestId}
                request={req}
                workerName={worker.name}
                onResolve={store.resolvePermission}
              />
            ))}
          </div>
        </div>
      )}

      {showDiff && (
        <div className="dsh-swarm-drilldown__diff">
          {diffLoading ? (
            <div className="dsh-swarm-hint">{t('dash.modal.diff.loading')}</div>
          ) : diffData === undefined || diffData.diff.trim() === '' ? (
            <div className="dsh-swarm-hint">{t('drilldown.noDiff', { cwd: worker.cwd })}</div>
          ) : (
            <DiffBlock unifiedDiff={diffData.diff} title={diffData.worktreePath} />
          )}
        </div>
      )}

      <div className="dsh-swarm-drilldown__body" data-swarm-drilldown-traces="">
        {traces.length === 0 ? (
          <div className="dsh-swarm-empty">
            {t('drilldown.noTraces', { name: worker.name })}
          </div>
        ) : (
          traces.map((item) => <WorkerTraceItemCard key={item.id} item={item} />)
        )}
      </div>

      {isAlive && (
        <div className="dsh-swarm-steer-bar">
          <input
            aria-label={`Steer worker @${worker.name}`}
            className="dsh-swarm-input"
            placeholder={t('drilldown.steerPlaceholder', { name: worker.name })}
            value={steerText}
            onChange={(event) => {
              setSteerText(event.target.value)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                void handleSteer('steer')
              }
            }}
          />
          <Button
            variant="primary"
            size="sm"
            className="dsh-swarm-nowrap-btn"
            disabled={steering || steerText.trim() === ''}
            onClick={() => {
              void handleSteer('steer')
            }}
          >
            {t('common.steer')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="dsh-swarm-nowrap-btn"
            disabled={steering || steerText.trim() === ''}
            onClick={() => {
              void handleSteer('follow_up')
            }}
          >
            {t('common.followUp')}
          </Button>
        </div>
      )}
    </div>
  )
}
