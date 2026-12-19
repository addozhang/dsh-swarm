/**
 * Browser Cordis plugin entrypoint for `dsh-swarm` (`src/client/index.tsx`).
 *
 * Mounts:
 *   - `settings.section` (`id: 'harnesses'`, `order: 15`) + `settings.section.icon`
 *   - `main` (`key: 'swarms'`) + `sidebar.panellist` (`id: 'swarms'`)
 *   - `plugins.bundle.config` (`key: 'dsh-swarm'`)
 *   - `conversation.input.left` (`id: 'dsh-swarm-harness'`) + `conversation.input.dock` (`id: 'dsh-swarm-dock'`)
 *   - `conversation.view` (`id: 'swarm'`, `order: 5`)
 *   - `dsh-resource://swarm-worker/**` on `ctx.resources` + `ctx.sidebarRightTabs` + `sidebar.right.pane.tab`
 *   - `ctx.sessionPanelActivities` (`id: 'swarm'`, `showOnIsland: true`) + `conversation.session.panel.activity.icon`
 *
 * All DSH slot / transport / primitive integrations stay behind `src/client/dsh-bridge/*`
 * and this entrypoint; `src/client/views/*` and `src/client/store.ts` remain 100% DSH-free.
 */

import { useSyncExternalStore, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SwarmSnapshot, SwarmWorkerSnapshot } from '../core/harness/types.ts'
import { SegmentedControl } from './dsh-bridge/atoms.tsx'
import { createDshLocaleBridge, SWARM_LOCALE_NS } from './dsh-bridge/locale.ts'
import { DshSwarmRpcClient } from './dsh-bridge/rpc.ts'
import { ClientSlotHealthTracker, safeRegisterSlot } from './dsh-bridge/slots.ts'
import { I18nProvider, useI18n } from './i18n/context.tsx'
import { SwarmClientStore, type SettingsSubtab, type SwarmClientState } from './store.ts'
import { GlobalSwarmsPanel } from './views/GlobalSwarmsPanel.tsx'
import { HarnessComposerSeat } from './views/HarnessComposerSeat.tsx'
import { HarnessesSettingsView } from './views/HarnessesSettingsView.tsx'
import { SwarmComposerDock } from './views/SwarmComposerDock.tsx'
import { SwarmDashboardView } from './views/SwarmDashboardView.tsx'
import { WorkerDrilldownTab } from './views/WorkerDrilldownTab.tsx'
import stylesCss from './styles.css?raw'

export const name = 'dsh-swarm-client'
export const inject = ['slots', 'connection']

const SWARM_WORKER_TAB_ID = 'dsh-swarm-worker'
const SWARM_WORKER_PROTOCOL = 'swarm-worker'
const SWARM_WORKER_PREFIX = `dsh-resource://${SWARM_WORKER_PROTOCOL}/`

export function swarmWorkerAddress(swarmId: string, workerId: string): string {
  return `${SWARM_WORKER_PREFIX}${encodeURIComponent(swarmId)}/${encodeURIComponent(workerId)}`
}

export function parseSwarmWorkerAddress(
  value: string,
): { readonly swarmId: string; readonly workerId: string } | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== 'dsh-resource:' || url.hostname.toLowerCase() !== SWARM_WORKER_PROTOCOL) {
    return undefined
  }
  const parts = url.pathname.split('/').filter(Boolean)
  if (parts.length !== 2) return undefined
  try {
    const swarmId = decodeURIComponent(parts[0] as string)
    const workerId = decodeURIComponent(parts[1] as string)
    if (swarmId === '' || workerId === '') return undefined
    return { swarmId, workerId }
  } catch {
    return undefined
  }
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => {
      resolve()
    }, { once: true })
  })
}

function SwarmGlyph({ size = 16 }: { readonly size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="3.5" r="2" />
      <circle cx="3.5" cy="12" r="2" />
      <circle cx="12.5" cy="12" r="2" />
      <path d="M6.8 5.2L4.6 10.2M9.2 5.2l2.2 5M5.5 12h5" />
    </svg>
  )
}

function HarnessGlyph({ size = 16 }: { readonly size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2.2" y="3" width="11.6" height="10" rx="2" />
      <path d="M5.2 6.5L7.4 8.2L5.2 9.9M8.8 9.9H11" />
    </svg>
  )
}

function SwarmsMainPanel({
  store,
  onOpenSession,
  onOpenWorkerSidebar,
  onOpenSettings,
}: {
  readonly store: SwarmClientStore
  readonly onOpenSession: (sessionId: string) => void
  readonly onOpenWorkerSidebar: (swarmId: string, workerId: string) => void
  readonly onOpenSettings: (subtab?: SettingsSubtab) => void
}): ReactNode {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const { t } = useI18n()
  const tab = state.mainTab
  return (
    <div className="dsh-swarm-main-panel">
      <div className="dsh-swarm-main-tabs">
        <SegmentedControl
          id="dsh-swarm-main-tab"
          label="Swarm workspace tabs"
          value={tab}
          options={[
            { value: 'harnesses', label: t('nav.tab.harnessesAndPresets') },
            { value: 'dashboard', label: t('nav.tab.dashboard') },
          ]}
          onChange={store.setMainTab}
        />
      </div>
      {tab === 'harnesses' ? (
        <HarnessesSettingsView store={store} />
      ) : (
        <GlobalSwarmsPanel
          store={store}
          onOpenSession={onOpenSession}
          onOpenWorkerSidebar={onOpenWorkerSidebar}
          onOpenSettings={onOpenSettings}
        />
      )}
    </div>
  )
}

function mountStyles(): () => void {
  if (typeof document === 'undefined' || document.head === null) {
    return () => {}
  }
  const existing = document.head.querySelector('style[data-dsh-swarm-styles="true"]')
  if (existing !== null) {
    existing.textContent = stylesCss
    return () => {
      existing.remove()
    }
  }
  const style = document.createElement('style')
  style.setAttribute('data-dsh-swarm-styles', 'true')
  style.textContent = stylesCss
  document.head.appendChild(style)
  return () => {
    style.remove()
  }
}

type ActivityStatus = 'running' | 'attention' | 'waiting' | 'done' | 'failed' | 'canceled' | 'inactive'

interface ActivityItemLike {
  readonly id: string
  readonly status: ActivityStatus
  readonly text: string
  readonly time?: number
  readonly action?: { readonly kind: 'goto'; readonly onClick: () => void }
  readonly onStop?: () => Promise<boolean> | void
  readonly details?: {
    readonly title?: string
    readonly description?: readonly string[]
  }
}

function mapWorkerToActivityStatus(worker: SwarmWorkerSnapshot): ActivityStatus {
  if (worker.state === 'waiting_permission' || worker.pendingPermissionCount > 0) {
    return 'attention'
  }
  switch (worker.state) {
    case 'spawning':
    case 'working':
      return 'running'
    case 'waiting':
      return 'waiting'
    case 'error':
      return 'failed'
    case 'stopped':
    case 'killed':
      return 'canceled'
  }
}

function buildSessionActivities(
  swarm: SwarmSnapshot | undefined,
  store: SwarmClientStore,
  openWorkerSidebar: (swarmId: string, workerId: string) => void,
): readonly ActivityItemLike[] {
  if (swarm === undefined) return []
  return swarm.workers
    .filter((w) => w.state !== 'killed')
    .map((worker) => ({
      id: `${swarm.id}:${worker.id}`,
      status: mapWorkerToActivityStatus(worker),
      text: `@${worker.name} (${worker.role})`,
      time: worker.updatedAt,
      action: {
        kind: 'goto' as const,
        onClick: () => {
          openWorkerSidebar(swarm.id, worker.id)
        },
      },
      ...(worker.state === 'working' || worker.state === 'spawning'
        ? {
            onStop: () => store.stopWorker(swarm.id, worker.id),
          }
        : {}),
      details: {
        title: `@${worker.name} · ${worker.harnessName}`,
        description: [
          `Role: ${worker.role}`,
          `Turns: ${worker.turnCount}`,
          ...(worker.pendingPermissionCount > 0
            ? [`Pending approvals: ${worker.pendingPermissionCount}`]
            : []),
        ],
      },
    }))
}

export function apply(ctx: Context): void {
  ctx.effect(() => mountStyles(), 'dsh-swarm: styles')

  const rpc = new DshSwarmRpcClient(ctx)
  const slotHealth = new ClientSlotHealthTracker()
  const store = new SwarmClientStore(rpc, slotHealth)
  const localeBridge = createDshLocaleBridge(ctx)

  ctx.effect(() => () => {
    store.dispose()
    rpc.dispose()
  }, 'dsh-swarm: client store and rpc')

  const selectSwarmsPanel = (): void => {
    const layout = ctx.get('layout') as { selectPanel?: (id: string | null) => void } | undefined
    layout?.selectPanel?.('swarms')
  }

  const openSession = (sessionId: string): void => {
    const layout = ctx.get('layout') as { selectPanel?: (id: string | null) => void } | undefined
    layout?.selectPanel?.(null)
    const uiWorkspace = ctx.get('uiWorkspace') as
      | { openSession?: (target: string) => void }
      | undefined
    uiWorkspace?.openSession?.(sessionId)
  }

  const openSettings = (subtab: SettingsSubtab = 'harnesses'): void => {
    store.setSettingsSubtab(subtab)
    selectSwarmsPanel()
  }

  const openSwarmPanel = (): void => {
    store.setMainTab('dashboard')
    selectSwarmsPanel()
  }

  const openWorkerSidebar = (swarmId: string, workerId: string): void => {
    const sidebarRight = ctx.get('sidebarRight') as
      | { openResource?: (address: string, options?: Record<string, unknown>) => void }
      | undefined
    if (sidebarRight?.openResource !== undefined) {
      sidebarRight.openResource(swarmWorkerAddress(swarmId, workerId), {
        kind: SWARM_WORKER_PROTOCOL,
        destination: 'sidebar',
      })
      return
    }
    // Graceful fallback if right sidebar is absent in a profile.
    store.selectSwarm(swarmId)
    store.selectWorker(workerId)
    openSwarmPanel()
  }

  const wrapI18n = (node: ReactNode): ReactNode => (
    <I18nProvider source={localeBridge.source}>{node}</I18nProvider>
  )

  const SettingsPage = () => wrapI18n(<HarnessesSettingsView store={store} />)
  const SettingsIcon = (props: { size?: number }) => <HarnessGlyph size={props.size ?? 16} />
  const MainPage = () =>
    wrapI18n(
      <SwarmsMainPanel
        store={store}
        onOpenSession={openSession}
        onOpenWorkerSidebar={openWorkerSidebar}
        onOpenSettings={openSettings}
      />,
    )
  const SidebarIcon = (props: { size?: number }) => <SwarmGlyph size={props.size ?? 16} />
  const IslandIcon = () => <SwarmGlyph size={16} />
  const BundleConfig = (props: { view?: 'summary' | 'page' }) =>
    props.view === 'summary'
      ? wrapI18n(<span>{localeBridge.t('nav.bundleSummary')}</span>)
      : wrapI18n(<HarnessesSettingsView store={store} />)

  const ComposerHarnessSeat = (props: { sessionId?: string }) =>
    typeof props.sessionId === 'string' && props.sessionId !== ''
      ? wrapI18n(
          <HarnessComposerSeat
            store={store}
            sessionId={props.sessionId}
            placement="composer"
            onOpenSettings={openSettings}
          />,
        )
      : null

  const ComposerSwarmDock = (props: { sessionId?: string }) =>
    typeof props.sessionId === 'string' && props.sessionId !== ''
      ? wrapI18n(
          <SwarmComposerDock
            store={store}
            sessionId={props.sessionId}
            onOpenSettings={openSettings}
            onOpenSwarmPanel={openSwarmPanel}
          />,
        )
      : null

  const SwarmConversationView = (props: { sessionId?: string }) =>
    typeof props.sessionId === 'string' && props.sessionId !== ''
      ? wrapI18n(
          <div className="dsh-swarm-conv-view" data-conversation-composer-overlay="">
            <SwarmDashboardView
              store={store}
              sessionId={props.sessionId}
              embedded
              onOpenWorkerSidebar={openWorkerSidebar}
              onOpenSettings={openSettings}
            />
          </div>,
        )
      : null

  const SidebarWorkerTab = (props: {
    useTabInfo?: () => { readonly tab: { readonly contentId: string } }
  }) => {
    const contentId = props.useTabInfo?.()?.tab?.contentId ?? ''
    const parsed = parseSwarmWorkerAddress(contentId)
    if (parsed === undefined) {
      return wrapI18n(<div className="dsh-swarm-empty">{localeBridge.t('drilldown.invalidAddress')}</div>)
    }
    return wrapI18n(
      <WorkerDrilldownTab
        store={store}
        swarmId={parsed.swarmId}
        workerId={parsed.workerId}
      />,
    )
  }

  // Register core slots defensively via safeRegisterSlot()
  ctx.effect(() => {
    const disposers = [
      safeRegisterSlot(
        ctx,
        'settings.section',
        { id: 'harnesses', order: 15, locale: SWARM_LOCALE_NS, label: () => localeBridge.t('nav.harnesses') },
        SettingsPage,
        slotHealth,
      ),
      safeRegisterSlot(
        ctx,
        'settings.section.icon',
        { id: 'harnesses' },
        SettingsIcon,
        slotHealth,
      ),
      safeRegisterSlot(
        ctx,
        'main',
        { key: 'swarms' },
        MainPage,
        slotHealth,
      ),
      safeRegisterSlot(
        ctx,
        'sidebar.panellist',
        { id: 'swarms', order: 20, locale: SWARM_LOCALE_NS, label: () => localeBridge.t('nav.swarms') },
        SidebarIcon,
        slotHealth,
      ),
      safeRegisterSlot(
        ctx,
        'plugins.bundle.config',
        { key: 'dsh-swarm' },
        BundleConfig,
        slotHealth,
      ),
      safeRegisterSlot(
        ctx,
        'conversation.input.left',
        { id: 'dsh-swarm-harness', order: 10 },
        ComposerHarnessSeat,
        slotHealth,
      ),
      safeRegisterSlot(
        ctx,
        'conversation.input.dock',
        { id: 'dsh-swarm-dock', order: 5 },
        ComposerSwarmDock,
        slotHealth,
      ),
      safeRegisterSlot(
        ctx,
        'conversation.view',
        { id: 'swarm', order: 5, locale: SWARM_LOCALE_NS, label: () => localeBridge.t('nav.swarmTab') },
        SwarmConversationView,
        slotHealth,
      ),
      safeRegisterSlot(
        ctx,
        'sidebar.right.pane.tab',
        { key: SWARM_WORKER_TAB_ID },
        SidebarWorkerTab,
        slotHealth,
      ),
      safeRegisterSlot(
        ctx,
        'conversation.session.panel.activity.icon',
        { key: 'swarm' },
        IslandIcon,
        slotHealth,
      ),
    ]
    return () => {
      for (const dispose of disposers.reverse()) dispose()
    }
  }, 'dsh-swarm: ui slots')

  // Defensive Right-Sidebar resource & tab type registration
  slotHealth.record('service:sidebarRightTabs', 'degraded', 'Waiting for resources & sidebarRightTabs')
  try {
    ctx.inject(['resources', 'sidebarRightTabs'], (scope) => {
      const resources = scope.get('resources') as
        | { register?: (provider: Record<string, unknown>) => () => void }
        | undefined
      const sidebarRightTabs = scope.get('sidebarRightTabs') as
        | { register?: (def: Record<string, unknown>) => () => void }
        | undefined
      if (resources?.register === undefined || sidebarRightTabs?.register === undefined) {
        slotHealth.record('service:sidebarRightTabs', 'unavailable', 'register() missing')
        return
      }
      scope.effect(() => {
        const disposeRes = resources.register!({
          protocol: SWARM_WORKER_PROTOCOL,
          async *open(address: string, { signal }: { readonly signal: AbortSignal }) {
            const parsed = parseSwarmWorkerAddress(address)
            if (parsed === undefined) {
              throw new Error(`dsh-swarm: invalid worker resource "${address}"`)
            }
            if (signal.aborted) return
            yield { ok: true, value: parsed }
            await waitForAbort(signal)
          },
        })
        const disposeTab = sidebarRightTabs.register!({
          id: SWARM_WORKER_TAB_ID,
          kind: SWARM_WORKER_PROTOCOL,
          patterns: [`${SWARM_WORKER_PREFIX}**`],
          priority: 'builtin',
          canOpen: (address: string) => parseSwarmWorkerAddress(address) !== undefined,
          title: (address: string) => {
            const parsed = parseSwarmWorkerAddress(address)
            if (parsed === undefined) return localeBridge.t('drilldown.fallbackTitle')
            const worker = store
              .getSnapshot()
              .swarmsById[parsed.swarmId]?.workers.find((w) => w.id === parsed.workerId)
            return worker !== undefined ? `@${worker.name}` : parsed.workerId
          },
        })
        slotHealth.record('service:sidebarRightTabs', 'active')
        return () => {
          disposeTab()
          disposeRes()
          slotHealth.record('service:sidebarRightTabs', 'degraded', 'Detached')
        }
      }, 'dsh-swarm: sidebar-right worker resource')
    })
  } catch (error: unknown) {
    slotHealth.record(
      'service:sidebarRightTabs',
      'unavailable',
      error instanceof Error ? error.message : String(error),
    )
  }

  // Defensive Session Dynamic Island / Activity Panel registration
  slotHealth.record('service:sessionPanelActivities', 'degraded', 'Waiting for sessionPanelActivities')
  try {
    ctx.inject(['sessionPanelActivities'], (scope) => {
      const activities = scope.get('sessionPanelActivities') as
        | { register?: (activity: Record<string, unknown>) => () => void }
        | undefined
      if (activities?.register === undefined) {
        slotHealth.record('service:sessionPanelActivities', 'unavailable', 'register() missing')
        return
      }
      scope.effect(() => {
        const dispose = activities.register!({
          id: 'swarm',
          order: 180,
          showOnIsland: true,
          title: () => localeBridge.t('nav.swarmTab'),
          observe: (sessionId: string) => {
            let cachedSnapshot: SwarmClientState | undefined
            let cachedItems: readonly ActivityItemLike[] = []
            return {
              getSnapshot: () => {
                const snap = store.getSnapshot()
                if (snap !== cachedSnapshot) {
                  cachedSnapshot = snap
                  const swarmId = snap.swarmIdBySession[sessionId]
                  const swarm = swarmId !== undefined ? snap.swarmsById[swarmId] : undefined
                  cachedItems = buildSessionActivities(swarm, store, openWorkerSidebar)
                }
                return cachedItems
              },
              subscribe: (listener: () => void) => store.subscribe(listener),
            }
          },
        })
        slotHealth.record('service:sessionPanelActivities', 'active')
        return () => {
          dispose()
          slotHealth.record('service:sessionPanelActivities', 'degraded', 'Detached')
        }
      }, 'dsh-swarm: session panel island activity')
    })
  } catch (error: unknown) {
    slotHealth.record(
      'service:sessionPanelActivities',
      'unavailable',
      error instanceof Error ? error.message : String(error),
    )
  }
}
