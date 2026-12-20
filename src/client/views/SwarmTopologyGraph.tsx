/**
 * Interactive SVG Swarm Topology Graph (`src/client/views/SwarmTopologyGraph.tsx`).
 *
 * Pure React + SVG (ZERO external graph libraries, ZERO DSH imports).
 * Visualizes all Super-Agents (or a focused Super-Agent cluster) as interactive
 * Coordinator Hub nodes connected to Worker nodes via live curved edges
 * (`coordinator-worker` solid/animated, `worker-worker` dashed `@mention`),
 * with a clean click-to-inspect node detail card and `Open Session →` CTA.
 */

import { useMemo, useState } from 'react'
import type {
  HarnessSummary,
  SwarmInteractionEdge,
  SwarmOverviewEntry,
  SwarmStatus,
  SwarmWorkerSnapshot,
  SwarmWorkerState,
} from '../../core/harness/types.ts'
import { Button, StateDot, Tag } from '../dsh-bridge/atoms.tsx'
import { useI18n } from '../i18n/context.tsx'
import {
  formatModelDisplayLabel,
  formatTokenCount,
  formatTokenUsageSummary,
  formatTokenUsageTooltip,
  resolveEffectiveTotalTokens,
} from './format.ts'
import { shortHarnessLabel } from './HarnessComposerSeat.tsx'
import { workerStateToDot, workerStateTone } from './SwarmDashboardView.tsx'

export interface SwarmTopologyGraphProps {
  readonly entries: readonly SwarmOverviewEntry[]
  readonly harnesses: readonly HarnessSummary[]
  readonly onOpenSession?: (sessionId: string) => void
  readonly onStopSwarm?: (swarmId: string) => void
}

type SelectedNode =
  | { readonly kind: 'coordinator'; readonly swarmId: string }
  | { readonly kind: 'worker'; readonly swarmId: string; readonly workerId: string }

interface Point {
  readonly x: number
  readonly y: number
}

interface PositionedCluster {
  readonly entry: SwarmOverviewEntry
  readonly hub: Point
  readonly workers: ReadonlyArray<{
    readonly worker: SwarmWorkerSnapshot
    readonly pos: Point
  }>
  readonly edges: ReadonlyArray<{
    readonly edge: SwarmInteractionEdge
    readonly from: Point
    readonly to: Point
    readonly mid: Point
    readonly path: string
  }>
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`
}

function workerDotColor(state: SwarmWorkerState): string {
  switch (state) {
    case 'spawning':
    case 'working':
      return 'var(--swarm-accent, #4d6bfe)'
    case 'waiting_permission':
      return 'var(--swarm-warning, #d97706)'
    case 'waiting':
      return 'var(--swarm-success, #16a34a)'
    case 'error':
      return 'var(--swarm-danger, #d93025)'
    case 'stopped':
    case 'killed':
      return 'var(--swarm-text-tertiary, #768390)'
  }
}

function swarmDotColor(status: SwarmStatus, pendingPermissions: number): string {
  if (pendingPermissions > 0) return 'var(--swarm-warning, #d97706)'
  switch (status) {
    case 'running':
      return 'var(--swarm-accent, #4d6bfe)'
    case 'completed':
      return 'var(--swarm-success, #16a34a)'
    case 'failed':
      return 'var(--swarm-danger, #d93025)'
    case 'paused':
      return 'var(--swarm-warning, #d97706)'
    case 'idle':
    case 'stopped':
      return 'var(--swarm-text-tertiary, #768390)'
  }
}

function curvedEdge(from: Point, to: Point, bend: number): { path: string; mid: Point } {
  const mx = (from.x + to.x) / 2
  const my = (from.y + to.y) / 2
  const dx = to.x - from.x
  const dy = to.y - from.y
  const len = Math.hypot(dx, dy) || 1
  const nx = -dy / len
  const ny = dx / len
  const cx = mx + nx * bend
  const cy = my + ny * bend
  // Quadratic midpoint at t=0.5
  const qx = 0.25 * from.x + 0.5 * cx + 0.25 * to.x
  const qy = 0.25 * from.y + 0.5 * cy + 0.25 * to.y
  return {
    path: `M ${from.x.toFixed(1)} ${from.y.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${to.x.toFixed(1)} ${to.y.toFixed(1)}`,
    mid: { x: qx, y: qy },
  }
}

function layoutClusters(entries: readonly SwarmOverviewEntry[]): {
  readonly width: number
  readonly height: number
  readonly clusters: readonly PositionedCluster[]
} {
  const count = entries.length
  if (count === 0) {
    return { width: 800, height: 320, clusters: [] }
  }

  const maxWorkers = Math.max(0, ...entries.map((e) => e.swarm.workers.length))
  // Keep large (6+ worker) clusters full-width so worker nodes never collide horizontally.
  const cols = count === 1 || maxWorkers >= 6 ? 1 : 2
  const rows = Math.ceil(count / cols)
  const baseRadiusX = cols === 1 ? 235 : 158
  const baseRadiusY = cols === 1 ? 124 : 112
  const radiusX = maxWorkers > 4 ? Math.max(baseRadiusX, Math.round(maxWorkers * 36)) : baseRadiusX
  const radiusY = maxWorkers > 4 ? Math.max(baseRadiusY, Math.round(maxWorkers * 26)) : baseRadiusY
  const cellW = Math.max(cols === 1 ? 760 : 480, radiusX * 2 + 200)
  const cellH = Math.max(cols === 1 ? 380 : 350, radiusY * 2 + 104)
  const width = cols * cellW
  const height = rows * cellH

  const clusters: PositionedCluster[] = entries.map((entry, idx) => {
    const col = idx % cols
    const row = Math.floor(idx / cols)
    const hub: Point = {
      x: col * cellW + cellW / 2,
      y: row * cellH + cellH / 2,
    }
    const totalWorkers = entry.swarm.workers.length
    const posByName = new Map<string, Point>()
    posByName.set('coordinator', hub)

    const positionedWorkers = entry.swarm.workers.map((worker, wIdx) => {
      const angle =
        totalWorkers === 1
          ? 0
          : -Math.PI / 2 + (2 * Math.PI * wIdx) / totalWorkers
      const pos: Point = {
        x: hub.x + Math.cos(angle) * radiusX,
        y: hub.y + Math.sin(angle) * radiusY,
      }
      posByName.set(worker.name, pos)
      return { worker, pos }
    })

    // Merge coordinator-worker + human-worker edges per target worker so Hub->Worker
    // renders ONE clean connection line + pill (never overlapping duplicate pills),
    // while keeping worker-worker @mention edges separate as curved dashed outer arcs.
    const hubEdgeByWorker = new Map<string, SwarmInteractionEdge>()
    const peerEdges: SwarmInteractionEdge[] = []
    for (const edge of entry.edges) {
      if (edge.kind === 'worker-worker') {
        peerEdges.push(edge)
        continue
      }
      const prev = hubEdgeByWorker.get(edge.to)
      if (prev === undefined) {
        hubEdgeByWorker.set(edge.to, {
          ...edge,
          from: 'coordinator',
          kind: 'coordinator-worker',
        })
      } else {
        hubEdgeByWorker.set(edge.to, {
          ...prev,
          count: prev.count + edge.count,
          doneCount: prev.doneCount + edge.doneCount,
          active: prev.active || edge.active,
        })
      }
    }

    const positionedEdges: PositionedCluster['edges'][number][] = []
    for (const edge of [...hubEdgeByWorker.values(), ...peerEdges]) {
      const from = posByName.get(edge.from)
      const to = posByName.get(edge.to)
      if (from === undefined || to === undefined) continue
      const bend = edge.kind === 'worker-worker' ? 32 : 12
      const { path, mid } = curvedEdge(from, to, bend)
      positionedEdges.push({ edge, from, to, mid, path })
    }

    return {
      entry,
      hub,
      workers: positionedWorkers,
      edges: positionedEdges,
    }
  })

  return { width, height, clusters }
}

export function SwarmTopologyGraph({
  entries,
  harnesses,
  onOpenSession,
  onStopSwarm,
}: SwarmTopologyGraphProps) {
  const { t } = useI18n()
  const [focusSwarmId, setFocusSwarmId] = useState<string>('all')
  const [selected, setSelected] = useState<SelectedNode | null>(null)

  const harnessById = useMemo(() => {
    const map = new Map<string, HarnessSummary>()
    for (const h of harnesses) map.set(h.config.id, h)
    return map
  }, [harnesses])

  const visibleEntries = useMemo<readonly SwarmOverviewEntry[]>(() => {
    if (focusSwarmId === 'all') return entries
    const match = entries.find((e) => e.swarm.id === focusSwarmId)
    return match !== undefined ? [match] : entries
  }, [entries, focusSwarmId])

  const layout = useMemo(() => layoutClusters(visibleEntries), [visibleEntries])

  const resolvedSelected = useMemo<SelectedNode | null>(() => {
    if (selected !== null) {
      const entry = visibleEntries.find((e) => e.swarm.id === selected.swarmId)
      if (entry !== undefined) {
        if (selected.kind === 'coordinator') return selected
        if (entry.swarm.workers.some((w) => w.id === selected.workerId)) return selected
      }
    }
    const first = visibleEntries[0]
    return first !== undefined ? { kind: 'coordinator', swarmId: first.swarm.id } : null
  }, [selected, visibleEntries])

  const selectedEntry = useMemo(
    () =>
      resolvedSelected !== null
        ? visibleEntries.find((e) => e.swarm.id === resolvedSelected.swarmId)
        : undefined,
    [resolvedSelected, visibleEntries],
  )

  const selectedWorker = useMemo(
    () =>
      resolvedSelected?.kind === 'worker' && selectedEntry !== undefined
        ? selectedEntry.swarm.workers.find((w) => w.id === resolvedSelected.workerId)
        : undefined,
    [resolvedSelected, selectedEntry],
  )

  return (
    <section className="dsh-swarm-topo" data-swarm-topology-graph="">
      <div className="dsh-swarm-topo__head">
        <div className="dsh-swarm-topo__titles">
          <h4 className="dsh-swarm-section__title">{t('tower.topology.title')}</h4>
          <div className="dsh-swarm-topo__legend" aria-label={t('topology.legendAria')}>
            <span className="dsh-swarm-topo__legend-item">
              <span className="dsh-swarm-topo__swatch dsh-swarm-topo__swatch--coord" />
              {t('tower.topology.legend.coord')}
            </span>
            <span className="dsh-swarm-topo__legend-item">
              <span className="dsh-swarm-topo__swatch dsh-swarm-topo__swatch--peer" />
              {t('tower.topology.legend.peer')}
            </span>
            <span className="dsh-swarm-topo__legend-item">
              <span className="dsh-swarm-topo__swatch dsh-swarm-topo__swatch--active" />
              {t('tower.topology.legend.active')}
            </span>
          </div>
        </div>
        {entries.length > 0 && (
          <select
            aria-label={t('tower.topology.title')}
            className="dsh-swarm-select dsh-swarm-select--compact dsh-swarm-topo__filter"
            value={focusSwarmId}
            onChange={(event) => {
              setFocusSwarmId(event.target.value)
            }}
          >
            <option value="all">{t('tower.topology.allSwarms', { count: entries.length })}</option>
            {entries.map((entry) => (
              <option key={entry.swarm.id} value={entry.swarm.id}>
                {entry.swarm.title} ({entry.swarm.workers.length})
              </option>
            ))}
          </select>
        )}
      </div>

      {visibleEntries.length === 0 ? (
        <div className="dsh-swarm-empty">{t('tower.topology.empty')}</div>
      ) : (
        <div className="dsh-swarm-topo__grid">
          <div className="dsh-swarm-topo__canvas-wrap">
            <svg
              className="dsh-swarm-topo__svg"
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              role="img"
              aria-label={t('tower.topology.title')}
            >
              {/* Edges */}
              {layout.clusters.map((cluster) =>
                cluster.edges.map(({ edge, path, mid }) => {
                  const isPeer = edge.kind === 'worker-worker'
                  const edgeClass = [
                    'dsh-swarm-topo__edge',
                    isPeer ? 'dsh-swarm-topo__edge--peer' : 'dsh-swarm-topo__edge--coord',
                    edge.active ? 'dsh-swarm-topo__edge--active' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')
                  return (
                    <g key={`${cluster.entry.swarm.id}:${edge.id}`} data-swarm-topo-edge={edge.kind}>
                      <path d={path} className={edgeClass} />
                      <g transform={`translate(${mid.x.toFixed(1)}, ${mid.y.toFixed(1)})`}>
                        <rect
                          x={-16}
                          y={-9}
                          width={32}
                          height={18}
                          rx={9}
                          className="dsh-swarm-topo__edge-pill"
                        />
                        <text
                          textAnchor="middle"
                          dominantBaseline="central"
                          className="dsh-swarm-topo__edge-label"
                        >
                          {edge.count}
                        </text>
                      </g>
                    </g>
                  )
                }),
              )}

              {/* Nodes */}
              {layout.clusters.map((cluster) => {
                const { swarm } = cluster.entry
                const leadLabel = shortHarnessLabel(
                  harnessById.get(swarm.coordinatorHarnessId),
                  swarm.coordinatorHarnessId,
                )
                const hubSelected =
                  resolvedSelected?.kind === 'coordinator' &&
                  resolvedSelected.swarmId === swarm.id
                const hubColor = swarmDotColor(swarm.status, swarm.pendingPermissions.length)

                return (
                  <g key={swarm.id} data-swarm-topo-cluster={swarm.id}>
                    {/* Coordinator Hub Node */}
                    <g
                      transform={`translate(${cluster.hub.x.toFixed(1)}, ${cluster.hub.y.toFixed(1)})`}
                      className={
                        hubSelected
                          ? 'dsh-swarm-topo__node dsh-swarm-topo__node--selected'
                          : 'dsh-swarm-topo__node'
                      }
                      role="button"
                      tabIndex={0}
                      data-swarm-topo-node={`coordinator:${swarm.id}`}
                      onClick={() => {
                        setSelected({ kind: 'coordinator', swarmId: swarm.id })
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          setSelected({ kind: 'coordinator', swarmId: swarm.id })
                        }
                      }}
                    >
                      <rect
                        x={-84}
                        y={-32}
                        width={168}
                        height={64}
                        rx={14}
                        className="dsh-swarm-topo__hub-rect"
                      />
                      <circle cx={-68} cy={-10} r={5} fill={hubColor} />
                      <text x={-56} y={-6} className="dsh-swarm-topo__node-title">
                        {truncateText(swarm.title, 18)}
                      </text>
                      <text x={-68} y={15} className="dsh-swarm-topo__node-sub">
                        {leadLabel} · {swarm.workers.length}w · #{swarm.boardHead}
                      </text>
                    </g>

                    {/* Worker Nodes */}
                    {cluster.workers.map(({ worker, pos }) => {
                      const wSelected =
                        resolvedSelected?.kind === 'worker' &&
                        resolvedSelected.swarmId === swarm.id &&
                        resolvedSelected.workerId === worker.id
                      const wHarness = shortHarnessLabel(
                        harnessById.get(worker.harnessId),
                        worker.harnessId,
                      )
                      const dotFill = workerDotColor(worker.state)
                      const workerTok = resolveEffectiveTotalTokens(worker.usage)
                      const workerTokLabel =
                        workerTok !== undefined
                          ? formatTokenCount(workerTok)
                          : typeof worker.usage?.contextUsed === 'number' && worker.usage.contextUsed > 0
                            ? `ctx ${formatTokenCount(worker.usage.contextUsed)}`
                            : null
                      const workerSubLabel =
                        workerTokLabel !== null
                          ? `${wHarness} · ${worker.turnCount}t · ${workerTokLabel}`
                          : `${wHarness} · ${worker.turnCount}t`

                      return (
                        <g
                          key={worker.id}
                          transform={`translate(${pos.x.toFixed(1)}, ${pos.y.toFixed(1)})`}
                          className={
                            wSelected
                              ? 'dsh-swarm-topo__node dsh-swarm-topo__node--selected'
                              : 'dsh-swarm-topo__node'
                          }
                          role="button"
                          tabIndex={0}
                          data-swarm-topo-node={`worker:${worker.id}`}
                          onClick={() => {
                            setSelected({
                              kind: 'worker',
                              swarmId: swarm.id,
                              workerId: worker.id,
                            })
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              setSelected({
                                kind: 'worker',
                                swarmId: swarm.id,
                                workerId: worker.id,
                              })
                            }
                          }}
                        >
                          <rect
                            x={-78}
                            y={-26}
                            width={156}
                            height={52}
                            rx={11}
                            className="dsh-swarm-topo__worker-rect"
                          />
                          <circle cx={-64} cy={-7} r={4.5} fill={dotFill} />
                          <text x={-54} y={-3} className="dsh-swarm-topo__node-title">
                            @{truncateText(worker.name, 15)}
                          </text>
                          <text x={-64} y={14} className="dsh-swarm-topo__node-sub">
                            {truncateText(workerSubLabel, 24)}
                          </text>
                        </g>
                      )
                    })}
                  </g>
                )
              })}
            </svg>
          </div>

          {/* Selected Node Inspector */}
          {selectedEntry !== undefined && (() => {
            const selectedWorkerTokenSummary =
              selectedWorker !== undefined
                ? formatTokenUsageSummary(selectedWorker.usage, t)
                : null
            const selectedWorkerTokenTooltip =
              selectedWorker !== undefined
                ? formatTokenUsageTooltip(selectedWorker.usage, t)
                : undefined
            const coordTotalTokens =
              selectedEntry.totalTokens > 0
                ? selectedEntry.totalTokens
                : resolveEffectiveTotalTokens(selectedEntry.swarm.usage)
            const coordTokenTooltip = formatTokenUsageTooltip(selectedEntry.swarm.usage, t)

            return (
              <aside className="dsh-swarm-topo__inspector" data-swarm-topo-inspector="">
                {selectedWorker !== undefined ? (
                  <>
                    <div className="dsh-swarm-topo__inspector-head">
                      <Tag tone="info">{t('tower.topology.inspector.worker')}</Tag>
                      <Tag tone={workerStateTone(selectedWorker.state)}>
                        {t(`worker.state.${selectedWorker.state}`)}
                      </Tag>
                    </div>
                    <div className="dsh-swarm-worker-card__id">
                      <StateDot state={workerStateToDot(selectedWorker.state)} size={8} />
                      <strong>@{selectedWorker.name}</strong>
                    </div>
                    <div className="dsh-swarm-worker-card__tags">
                      <Tag tone="info">
                        {shortHarnessLabel(
                          harnessById.get(selectedWorker.harnessId),
                          selectedWorker.harnessId,
                        )}
                      </Tag>
                      <Tag tone="neutral">{selectedWorker.role}</Tag>
                      {selectedWorker.model !== undefined && (
                        <Tag tone="quiet">{formatModelDisplayLabel(selectedWorker.model)}</Tag>
                      )}
                      <Tag tone="quiet">
                        {t('tower.topology.inspector.turns', { count: selectedWorker.turnCount })}
                      </Tag>
                      {selectedWorkerTokenSummary !== null && (
                        <span
                          className="dsh-swarm-token-badge"
                          data-swarm-topo-worker-tokens=""
                          title={selectedWorkerTokenTooltip}
                        >
                          <Tag tone="quiet">{selectedWorkerTokenSummary}</Tag>
                        </span>
                      )}
                    </div>
                    {selectedWorkerTokenTooltip !== undefined && (
                      <div
                        className="dsh-swarm-topo__inspector-usage"
                        data-swarm-topo-usage-breakdown=""
                      >
                        {selectedWorkerTokenTooltip}
                      </div>
                    )}
                    <p className="dsh-swarm-topo__inspector-goal">
                      <strong>{selectedEntry.swarm.title}</strong>
                      {selectedEntry.swarm.goal !== '' ? ` — ${selectedEntry.swarm.goal}` : ''}
                    </p>
                  </>
                ) : (
                  <>
                    <div className="dsh-swarm-topo__inspector-head">
                      <Tag tone="info">{t('tower.topology.inspector.coord')}</Tag>
                      <Tag
                        tone={
                          selectedEntry.swarm.status === 'running'
                            ? 'info'
                            : selectedEntry.swarm.status === 'completed'
                              ? 'success'
                              : selectedEntry.swarm.status === 'failed'
                                ? 'danger'
                                : 'neutral'
                        }
                      >
                        {t(`swarm.status.${selectedEntry.swarm.status}`)}
                      </Tag>
                    </div>
                    <strong>{selectedEntry.swarm.title}</strong>
                    {selectedEntry.swarm.goal.trim() !== '' && (
                      <p className="dsh-swarm-topo__inspector-goal">{selectedEntry.swarm.goal}</p>
                    )}
                    <div className="dsh-swarm-worker-card__tags">
                      <Tag tone="info">
                        {t('dock.lead', {
                          name: shortHarnessLabel(
                            harnessById.get(selectedEntry.swarm.coordinatorHarnessId),
                            selectedEntry.swarm.coordinatorHarnessId,
                          ),
                        })}
                      </Tag>
                      <Tag tone="neutral">
                        {t('tower.topology.inspector.interactions', {
                          count: selectedEntry.messageCount,
                          done: selectedEntry.doneCount,
                        })}
                      </Tag>
                      {coordTotalTokens !== undefined && coordTotalTokens > 0 && (
                        <span
                          className="dsh-swarm-token-badge"
                          data-swarm-topo-coord-tokens=""
                          title={coordTokenTooltip}
                        >
                          <Tag tone="quiet">
                            {t('tokens.workersPill', { count: formatTokenCount(coordTotalTokens) })}
                          </Tag>
                        </span>
                      )}
                    </div>
                    {coordTokenTooltip !== undefined && (
                      <div
                        className="dsh-swarm-topo__inspector-usage"
                        data-swarm-topo-usage-breakdown=""
                      >
                        {t('tower.topology.inspector.workerTokens', { summary: coordTokenTooltip })}
                      </div>
                    )}
                  </>
                )}

                <div className="dsh-swarm-topo__inspector-actions">
                  {onOpenSession !== undefined && (
                    <Button
                      variant="primary"
                      size="sm"
                      className="dsh-swarm-nowrap-btn"
                      onClick={() => {
                        onOpenSession(selectedEntry.swarm.sessionId)
                      }}
                    >
                      {t('common.openSession')}
                    </Button>
                  )}
                  {onStopSwarm !== undefined && selectedEntry.swarm.status === 'running' && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        onStopSwarm(selectedEntry.swarm.id)
                      }}
                    >
                      {t('common.stop')}
                    </Button>
                  )}
                </div>
              </aside>
            )
          })()}
        </div>
      )}
    </section>
  )
}
