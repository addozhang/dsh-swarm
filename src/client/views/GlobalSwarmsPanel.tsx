/**
 * Global Swarms Control Tower (`src/client/views/GlobalSwarmsPanel.tsx`).
 *
 * ZERO DSH or Cordis imports — renders inside `main[key='swarms']` under the
 * `Swarm Dashboard` tab:
 *   1. Top KPI Strip (Super-Agents, Workers + per-Harness breakdown, Interactions, Pending Approvals)
 *   2. Interactive SVG Topology Canvas (`SwarmTopologyGraph`)
 *   3. Super-Agent Directory Cards with `Open Session →` navigation & quick Stop
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type {
  HarnessSummary,
  PermissionRequest,
  SwarmOverviewEntry,
  SwarmOverviewTotals,
} from '../../core/harness/types.ts'
import type { SettingsSubtab, SwarmClientStore } from '../store.ts'
import { Button, StateDot, Tag } from '../dsh-bridge/atoms.tsx'
import { useI18n } from '../i18n/context.tsx'
import { formatTokenCount, formatTokenUsageTooltip } from './format.ts'
import { shortHarnessLabel } from './HarnessComposerSeat.tsx'
import { PermissionRequestCard, workerStateToDot } from './SwarmDashboardView.tsx'
import { SwarmTopologyGraph } from './SwarmTopologyGraph.tsx'

export interface GlobalSwarmsPanelProps {
  readonly store: SwarmClientStore
  readonly onOpenSession?: (sessionId: string) => void
  readonly onOpenWorkerSidebar?: (swarmId: string, workerId: string) => void
  readonly onOpenSettings?: (subtab?: SettingsSubtab) => void
}

function deriveFallbackOverview(
  swarms: readonly import('../../core/harness/types.ts').SwarmSnapshot[],
): { readonly totals: SwarmOverviewTotals; readonly entries: readonly SwarmOverviewEntry[] } {
  const workersByHarness: Record<string, number> = {}
  const tokensByHarness: Record<string, number> = {}
  let activeSwarms = 0
  let completedSwarms = 0
  let totalWorkers = 0
  let workingWorkers = 0
  let waitingWorkers = 0
  let pendingPermissions = 0
  let totalMessages = 0
  let totalTokens = 0

  const entries: SwarmOverviewEntry[] = swarms.map((swarm) => {
    if (swarm.status === 'running') activeSwarms += 1
    if (swarm.status === 'completed') completedSwarms += 1
    pendingPermissions += swarm.pendingPermissions.length
    totalMessages += swarm.boardHead
    let workerTokenSum = 0
    for (const w of swarm.workers) {
      totalWorkers += 1
      if (w.state === 'working' || w.state === 'spawning') workingWorkers += 1
      if (w.state === 'waiting') waitingWorkers += 1
      workersByHarness[w.harnessId] = (workersByHarness[w.harnessId] ?? 0) + 1
      const wTok =
        typeof w.usage?.totalTokens === 'number' &&
        Number.isFinite(w.usage.totalTokens) &&
        w.usage.totalTokens > 0
          ? w.usage.totalTokens
          : 0
      if (wTok > 0) {
        workerTokenSum += wTok
        tokensByHarness[w.harnessId] = (tokensByHarness[w.harnessId] ?? 0) + wTok
      }
    }
    const entryTokens =
      typeof swarm.usage?.totalTokens === 'number' &&
      Number.isFinite(swarm.usage.totalTokens) &&
      swarm.usage.totalTokens > 0
        ? swarm.usage.totalTokens
        : workerTokenSum
    totalTokens += entryTokens
    return {
      swarm,
      messageCount: swarm.boardHead,
      doneCount: 0,
      totalTokens: entryTokens,
      edges: swarm.workers.map((w) => ({
        id: `coord->${w.name}`,
        from: 'coordinator',
        to: w.name,
        kind: 'coordinator-worker' as const,
        count: Math.max(1, w.turnCount),
        doneCount: 0,
        active: w.state === 'working' || w.state === 'spawning',
      })),
    }
  })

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
      totalDone: 0,
      totalTokens,
      workersByHarness,
      tokensByHarness,
    },
    entries,
  }
}

export function GlobalSwarmsPanel({
  store,
  onOpenSession,
  onOpenSettings,
}: GlobalSwarmsPanelProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const { t } = useI18n()
  const [approvalsExpanded, setApprovalsExpanded] = useState(false)

  useEffect(() => {
    if (!state.initialAttempted && !state.loading) {
      void store.loadInitial()
    }
  }, [state.initialAttempted, state.loading, store])

  useEffect(() => {
    if (!state.overviewAttempted && !state.overviewLoading) {
      void store.loadOverview()
    }
  }, [state.overviewAttempted, state.overviewLoading, store])

  const harnessById = useMemo(() => {
    const map = new Map<string, HarnessSummary>()
    for (const h of state.harnesses) map.set(h.config.id, h)
    return map
  }, [state.harnesses])

  const overview = useMemo(
    () => state.overview ?? deriveFallbackOverview(state.swarms),
    [state.overview, state.swarms],
  )

  const allPendingPermissions = useMemo<
    ReadonlyArray<{ readonly request: PermissionRequest; readonly workerName?: string }>
  >(() => {
    const list: Array<{ readonly request: PermissionRequest; readonly workerName?: string }> = []
    for (const entry of overview.entries) {
      for (const req of entry.swarm.pendingPermissions) {
        const worker = entry.swarm.workers.find((w) => w.id === req.workerId)
        list.push({
          request: req,
          ...(worker !== undefined ? { workerName: worker.name } : {}),
        })
      }
    }
    return list
  }, [overview.entries])

  const harnessBreakdown = useMemo(
    () =>
      Object.entries(overview.totals.workersByHarness).sort((a, b) => b[1] - a[1]),
    [overview.totals.workersByHarness],
  )

  const tokenHarnessBreakdown = useMemo(
    () =>
      Object.entries(overview.totals.tokensByHarness ?? {})
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1]),
    [overview.totals.tokensByHarness],
  )

  const { totals, entries } = overview

  return (
    <div className="dsh-swarm-tower" data-swarm-global-panel="">
      {/* Header */}
      <div className="dsh-swarm-header">
        <div className="dsh-swarm-header__titles">
          <h2 className="dsh-swarm-title">{t('tower.title')}</h2>
          <p className="dsh-swarm-subtitle">{t('tower.subtitle')}</p>
        </div>
        <div className="dsh-swarm-header__actions">
          <Button
            variant="outline"
            size="sm"
            disabled={state.overviewLoading}
            onClick={() => {
              void store.loadOverview()
            }}
          >
            {state.overviewLoading ? t('common.refreshing') : t('common.refresh')}
          </Button>
        </div>
      </div>

      {/* Top KPI Strip (4 responsive cards) */}
      <div className="dsh-swarm-kpi-grid" data-swarm-kpi-strip="">
        <div className="dsh-swarm-kpi-card" data-swarm-kpi="super-agents">
          <span className="dsh-swarm-kpi-card__label">{t('tower.kpi.superAgents')}</span>
          <div className="dsh-swarm-kpi-card__value">
            <strong>{totals.activeSwarms}</strong>
            <span className="dsh-swarm-kpi-card__denom">/ {totals.totalSwarms}</span>
          </div>
          <span className="dsh-swarm-kpi-card__sub">
            {t('tower.kpi.superAgentsSub', {
              active: totals.activeSwarms,
              completed: totals.completedSwarms,
            })}
          </span>
        </div>

        <div className="dsh-swarm-kpi-card" data-swarm-kpi="workers">
          <span className="dsh-swarm-kpi-card__label">{t('tower.kpi.workers')}</span>
          <div className="dsh-swarm-kpi-card__value">
            <strong>{totals.totalWorkers}</strong>
          </div>
          <span className="dsh-swarm-kpi-card__sub">
            {t('tower.kpi.workersSub', {
              working: totals.workingWorkers,
              waiting: totals.waitingWorkers,
            })}
          </span>
          {harnessBreakdown.length > 0 && (
            <div className="dsh-swarm-kpi-card__pills">
              {harnessBreakdown.map(([harnessId, count]) => (
                <Tag key={harnessId} tone="neutral">
                  {shortHarnessLabel(harnessById.get(harnessId), harnessId)} · {count}
                </Tag>
              ))}
            </div>
          )}
        </div>

        <div className="dsh-swarm-kpi-card" data-swarm-kpi="interactions">
          <span className="dsh-swarm-kpi-card__label">{t('tower.kpi.interactions')}</span>
          <div className="dsh-swarm-kpi-card__value">
            <strong>{totals.totalMessages}</strong>
          </div>
          <span className="dsh-swarm-kpi-card__sub">
            {t('tower.kpi.interactionsSub', { done: totals.totalDone })}
            {totals.totalTokens > 0
              ? ` · ${t('tower.kpi.workerTokens', { count: formatTokenCount(totals.totalTokens) })}`
              : ''}
          </span>
          {tokenHarnessBreakdown.length > 0 && (
            <div className="dsh-swarm-kpi-card__pills" data-swarm-kpi-tokens="">
              {tokenHarnessBreakdown.map(([harnessId, tokens]) => (
                <Tag key={harnessId} tone="quiet">
                  {shortHarnessLabel(harnessById.get(harnessId), harnessId)} · {formatTokenCount(tokens)}
                </Tag>
              ))}
            </div>
          )}
        </div>

        <div
          className={
            totals.pendingPermissions > 0
              ? 'dsh-swarm-kpi-card dsh-swarm-kpi-card--attention'
              : 'dsh-swarm-kpi-card'
          }
          data-swarm-kpi="approvals"
          role={totals.pendingPermissions > 0 ? 'button' : undefined}
          tabIndex={totals.pendingPermissions > 0 ? 0 : undefined}
          onClick={() => {
            if (totals.pendingPermissions > 0) setApprovalsExpanded((v) => !v)
          }}
          onKeyDown={(event) => {
            if (totals.pendingPermissions > 0 && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault()
              setApprovalsExpanded((v) => !v)
            }
          }}
        >
          <span className="dsh-swarm-kpi-card__label">{t('tower.kpi.approvals')}</span>
          <div className="dsh-swarm-kpi-card__value">
            <StateDot state={totals.pendingPermissions > 0 ? 'warning' : 'done'} size={8} />
            <strong>{totals.pendingPermissions}</strong>
          </div>
          <span className="dsh-swarm-kpi-card__sub">
            {totals.pendingPermissions > 0
              ? t('tower.kpi.approvalsAction')
              : t('tower.kpi.approvalsClear')}
          </span>
        </div>
      </div>

      {/* Inline Global Pending Approvals Strip (when >0) */}
      {allPendingPermissions.length > 0 && (approvalsExpanded || allPendingPermissions.length <= 3) && (
        <div className="dsh-swarm-tower__approvals" data-swarm-tower-approvals="">
          <div className="dsh-swarm-approvals__head">
            <StateDot state="warning" size={7} />
            <span>{t('dash.approvals.title', { count: allPendingPermissions.length })}</span>
          </div>
          <div className="dsh-swarm-tower__approvals-grid">
            {allPendingPermissions.map(({ request, workerName }) => (
              <PermissionRequestCard
                key={request.requestId}
                request={request}
                workerName={workerName}
                onResolve={store.resolvePermission}
              />
            ))}
          </div>
        </div>
      )}

      {/* Interactive SVG Topology Graph */}
      <SwarmTopologyGraph
        entries={entries}
        harnesses={state.harnesses}
        onOpenSession={onOpenSession}
        onStopSwarm={(id) => {
          void store.stopSwarm(id)
        }}
      />

      {/* Super-Agent Directory Cards */}
      <section className="dsh-swarm-section" data-swarm-directory="">
        <h4 className="dsh-swarm-section__title">
          {t('tower.directory.title', { count: entries.length })}
        </h4>
        {entries.length === 0 ? (
          <div className="dsh-swarm-detail">
            <p className="dsh-swarm-subtitle">{t('tower.directory.empty')}</p>
            {onOpenSettings !== undefined && (
              <div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    onOpenSettings('presets')
                  }}
                >
                  {t('tower.directory.configurePresets')}
                </Button>
              </div>
            )}
          </div>
        ) : (
          <div className="dsh-swarm-dir-grid">
            {entries.map((entry) => {
              const { swarm } = entry
              const leadLabel = shortHarnessLabel(
                harnessById.get(swarm.coordinatorHarnessId),
                swarm.coordinatorHarnessId,
              )
              return (
                <article
                  key={swarm.id}
                  className="dsh-swarm-dir-card"
                  data-swarm-dir-card={swarm.id}
                >
                  <div className="dsh-swarm-dir-card__top">
                    <div className="dsh-swarm-detail__title-row">
                      <StateDot
                        state={
                          swarm.pendingPermissions.length > 0
                            ? 'warning'
                            : swarm.status === 'running'
                              ? 'ongoing'
                              : swarm.status === 'completed'
                                ? 'done'
                                : swarm.status === 'failed'
                                  ? 'error'
                                  : 'idle'
                        }
                        size={7}
                      />
                      <strong className="dsh-swarm-dir-card__title">{swarm.title}</strong>
                      <Tag
                        tone={
                          swarm.status === 'running'
                            ? 'info'
                            : swarm.status === 'completed'
                              ? 'success'
                              : swarm.status === 'failed'
                                ? 'danger'
                                : 'neutral'
                        }
                      >
                        {t(`swarm.status.${swarm.status}`)}
                      </Tag>
                    </div>
                    <div className="dsh-swarm-dir-card__stats">
                      <Tag tone="quiet">
                        {t('tower.directory.msgsDone', {
                          messages: entry.messageCount,
                          done: entry.doneCount,
                        })}
                      </Tag>
                      {entry.totalTokens > 0 && (
                        <span
                          className="dsh-swarm-token-badge"
                          data-swarm-dir-tokens={swarm.id}
                          title={formatTokenUsageTooltip(swarm.usage, t)}
                        >
                          <Tag tone="quiet">
                            {t('tokens.compact', { count: formatTokenCount(entry.totalTokens) })}
                          </Tag>
                        </span>
                      )}
                    </div>
                  </div>

                  {swarm.goal.trim() !== '' && (
                    <p className="dsh-swarm-dir-card__goal">{swarm.goal}</p>
                  )}

                  <div className="dsh-swarm-worker-card__tags">
                    <Tag tone="info">{t('dock.lead', { name: leadLabel })}</Tag>
                    {swarm.workers.map((w) => (
                      <Tag key={w.id} tone="neutral">
                        <span className="dsh-swarm-dir-card__worker-chip">
                          <StateDot state={workerStateToDot(w.state)} size={5} />
                          @{w.name} ({shortHarnessLabel(harnessById.get(w.harnessId), w.harnessId)})
                        </span>
                      </Tag>
                    ))}
                  </div>

                  <div className="dsh-swarm-dir-card__footer">
                    {swarm.status === 'running' && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          void store.stopSwarm(swarm.id)
                        }}
                      >
                        {t('common.stop')}
                      </Button>
                    )}
                    {onOpenSession !== undefined && (
                      <Button
                        variant="primary"
                        size="sm"
                        className="dsh-swarm-nowrap-btn"
                        onClick={() => {
                          onOpenSession(swarm.sessionId)
                        }}
                      >
                        {t('common.openSession')}
                      </Button>
                    )}
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
