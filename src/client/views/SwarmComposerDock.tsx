/**
 * Ambient Composer Dock for Super-Agent Swarm sessions (`src/client/views/SwarmComposerDock.tsx`).
 *
 * ZERO DSH or Cordis imports — consumes only `SwarmClientStore`,
 * `../dsh-bridge/atoms.tsx`, and frozen types from `../../core/harness/types.ts`.
 *
 * Mounted on `conversation.input.dock`:
 *  - Hidden (`null`) for ALL `single` mode sessions (both `dsh-native` and external harnesses)
 *    so the composer stays clean and non-redundant.
 *  - Rendered ONLY for `super-agent` mode, aligned to DSH's centered composer card width,
 *    with a single non-wrapping row of Lead + participant pills (+N overflow) + `Open Swarm Panel →`.
 */

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { HarnessSummary } from '../../core/harness/types.ts'
import type { SettingsSubtab, SwarmClientStore } from '../store.ts'
import { Button, StateDot, Tag } from '../dsh-bridge/atoms.tsx'
import { useI18n } from '../i18n/context.tsx'
import { shortHarnessLabel } from './HarnessComposerSeat.tsx'

export interface SwarmComposerDockProps {
  readonly store: SwarmClientStore
  readonly sessionId: string
  readonly onOpenSettings: (subtab?: SettingsSubtab) => void
  readonly onOpenSwarmPanel?: () => void
}

const MAX_VISIBLE_PARTICIPANTS = 3

export function SwarmComposerDock({
  store,
  sessionId,
  onOpenSettings,
  onOpenSwarmPanel,
}: SwarmComposerDockProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const { t } = useI18n()

  useEffect(() => {
    if (!state.initialAttempted && !state.loading) {
      void store.loadInitial()
    }
  }, [state.initialAttempted, state.loading, store])

  useEffect(() => {
    if (
      sessionId !== '' &&
      state.sessionConfigAttempted[sessionId] !== true &&
      state.sessionConfigLoading[sessionId] !== true
    ) {
      void store.loadSessionConfig(sessionId)
    }
  }, [sessionId, state.sessionConfigAttempted, state.sessionConfigLoading, store])

  const config = state.sessionConfigs[sessionId]
  const activeSwarmId = state.swarmIdBySession[sessionId]
  const activeSwarm = activeSwarmId !== undefined ? state.swarmsById[activeSwarmId] : undefined

  const harnessMap = useMemo(() => {
    const map = new Map<string, HarnessSummary>()
    for (const h of state.harnesses) {
      map.set(h.config.id, h)
    }
    return map
  }, [state.harnesses])

  // Render ONLY in Super-Agent (Swarm) mode — keep all single-harness sessions clean.
  if (config === undefined || config.mode !== 'super-agent') {
    return null
  }

  const coordinatorId = config.coordinatorHarnessId ?? 'dsh-native'
  const coordinatorLabel = shortHarnessLabel(harnessMap.get(coordinatorId), coordinatorId)
  const participants = config.participants ?? []
  const totalWorkers =
    activeSwarm !== undefined
      ? activeSwarm.workers.filter((w) => w.state !== 'killed').length
      : participants.reduce((sum, p) => sum + Math.max(1, p.count), 0)
  const workingCount =
    activeSwarm !== undefined
      ? activeSwarm.workers.filter((w) => w.state === 'working' || w.state === 'spawning').length
      : 0
  const waitingCount =
    activeSwarm !== undefined
      ? activeSwarm.workers.filter((w) => w.state === 'waiting').length
      : 0
  const approvalCount = activeSwarm?.pendingPermissions.length ?? 0
  const visibleParticipants = participants.slice(0, MAX_VISIBLE_PARTICIPANTS)
  const overflowCount = Math.max(0, participants.length - visibleParticipants.length)

  return (
    <div
      className="dsh-swarm-dock dsh-swarm-dock--swarm"
      data-swarm-composer-dock="super-agent"
    >
      <div className="dsh-swarm-dock__info">
        <StateDot
          state={approvalCount > 0 ? 'warning' : totalWorkers > 0 ? 'ongoing' : 'warning'}
          size={6}
        />
        <span className="dsh-swarm-dock__title">{t('dock.superAgent')}</span>
        <span className="dsh-swarm-dock__meta">{t('dock.lead', { name: coordinatorLabel })}</span>
        {activeSwarm !== undefined ? (
          <div className="dsh-swarm-dock__status">
            <Tag tone="info" className="dsh-swarm-dock__pill">
              {t('dock.workingWaiting', { working: workingCount, waiting: waitingCount })}
            </Tag>
            {approvalCount > 0 && (
              <Tag tone="warning" className="dsh-swarm-dock__pill">
                {t('dock.approvals', { count: approvalCount })}
              </Tag>
            )}
          </div>
        ) : (
          <div className="dsh-swarm-dock__pills">
            {visibleParticipants.map((p) => {
              const label = shortHarnessLabel(harnessMap.get(p.harnessId), p.harnessId)
              return (
                <Tag
                  key={p.id || `${p.harnessId}:${p.roleName}`}
                  tone="neutral"
                  className="dsh-swarm-dock__pill"
                >
                  {label}
                  {p.count > 1 ? ` ×${p.count}` : ''}
                </Tag>
              )
            })}
            {overflowCount > 0 && (
              <Tag tone="quiet" className="dsh-swarm-dock__pill">
                +{overflowCount}
              </Tag>
            )}
          </div>
        )}
      </div>
      <div className="dsh-swarm-dock__actions">
        <Button
          variant="ghost"
          size="sm"
          className="dsh-swarm-dock__cta"
          onClick={() => {
            if (onOpenSwarmPanel !== undefined) {
              onOpenSwarmPanel()
            } else {
              onOpenSettings('presets')
            }
          }}
        >
          {t('common.openSwarmPanel')}
        </Button>
      </div>
    </div>
  )
}
