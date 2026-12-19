/**
 * Settings > Harnesses master-detail view (`src/client/views/HarnessesSettingsView.tsx`).
 *
 * ZERO DSH or Cordis imports — consumes only `SwarmClientStore`,
 * `../dsh-bridge/atoms.tsx`, and `../../core/harness/types.ts`.
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type {
  ConfigOption,
  HarnessCapabilities,
  HarnessConfigInput,
  HarnessEnvEntry,
  HarnessStatus,
  HarnessSummary,
  HarnessTransport,
  PermissionPolicy,
  WorktreePolicy,
} from '../../core/harness/types.ts'
import type { SwarmClientStore } from '../store.ts'
import {
  Button,
  Pill,
  SegmentedControl,
  StateDot,
  Switch,
  Tag,
  Toast,
  type StateDotState,
  type TagTone,
} from '../dsh-bridge/atoms.tsx'
import { AcpRegistryModal } from './AcpRegistryModal.tsx'
import { useI18n } from '../i18n/context.tsx'
import {
  TRANSPORT_LABELS,
  formatModelDisplayLabel,
  isAcpTransport,
  isSubprocessTransport,
  resolveSafetyNote,
} from './format.ts'
import { TeamPresetsPanel } from './TeamPresetsPanel.tsx'

export interface HarnessesSettingsViewProps {
  readonly store: SwarmClientStore
}

type LeftSection = 'harnesses' | 'presets'

interface HarnessDraft {
  readonly isNew: boolean
  readonly id: string
  readonly name: string
  readonly description: string
  readonly presetId?: string
  readonly builtIn: boolean
  readonly enabled: boolean
  readonly transport: HarnessTransport
  readonly command: string
  readonly argsText: string
  readonly url: string
  readonly env: readonly HarnessEnvEntry[]
  readonly defaultModel: string
  readonly defaultEffort: string
  readonly defaultMode: string
  readonly defaultPermissionPolicy: PermissionPolicy
  readonly defaultWorktreePolicy: WorktreePolicy
  readonly injectBoardMcp: boolean
  readonly maxConcurrency: number
  readonly idleTtlSeconds: number
}

function statusToDot(status: HarnessStatus, probing: boolean): StateDotState {
  if (probing) return 'ongoing'
  switch (status) {
    case 'ready':
      return 'done'
    case 'unauthenticated':
      return 'warning'
    case 'error':
      return 'error'
    case 'missing':
    case 'unknown':
      return 'idle'
  }
}

function statusTone(status: HarnessStatus): TagTone {
  switch (status) {
    case 'ready':
      return 'success'
    case 'unauthenticated':
      return 'warning'
    case 'error':
      return 'danger'
    case 'missing':
    case 'unknown':
      return 'neutral'
  }
}

function statusLabel(status: HarnessStatus): string {
  switch (status) {
    case 'ready':
      return 'Ready'
    case 'unauthenticated':
      return 'Auth required'
    case 'missing':
      return 'Not installed'
    case 'error':
      return 'Error'
    case 'unknown':
      return 'Not probed'
  }
}

function draftFromSummary(summary: HarnessSummary): HarnessDraft {
  const { config } = summary
  return {
    isNew: false,
    id: config.id,
    name: config.name,
    description: config.description ?? '',
    ...(config.presetId === undefined ? {} : { presetId: config.presetId }),
    builtIn: config.builtIn === true,
    enabled: config.enabled,
    transport: config.transport,
    command: config.command ?? '',
    argsText: config.args.join(' '),
    url: config.url ?? '',
    env: config.env.map((e) => ({ ...e })),
    defaultModel: config.defaultModel ?? '',
    defaultEffort: config.defaultEffort ?? '',
    defaultMode: config.defaultMode ?? '',
    defaultPermissionPolicy: config.defaultPermissionPolicy,
    defaultWorktreePolicy: config.defaultWorktreePolicy,
    injectBoardMcp: config.injectBoardMcp,
    maxConcurrency: config.maxConcurrency,
    idleTtlSeconds: Math.max(30, Math.round(config.idleTtlMs / 1000)),
  }
}

function createBlankCustomDraft(): HarnessDraft {
  return {
    isNew: true,
    id: `custom-acp-${Date.now().toString(36)}`,
    name: 'Custom ACP Agent',
    description: '',
    builtIn: false,
    enabled: true,
    transport: 'acp-stdio',
    command: '',
    argsText: '',
    url: '',
    env: [],
    defaultModel: '',
    defaultEffort: '',
    defaultMode: '',
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'share',
    injectBoardMcp: true,
    maxConcurrency: 4,
    idleTtlSeconds: 600,
  }
}

function parseArgs(text: string): string[] {
  const trimmed = text.trim()
  if (trimmed === '') return []
  const result: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (ch === undefined) continue
    if (quote !== null) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current !== '') {
        result.push(current)
        current = ''
      }
    } else {
      current += ch
    }
  }
  if (current !== '') result.push(current)
  return result
}

function findConfigOption(
  options: readonly ConfigOption[] | undefined,
  category: string,
): ConfigOption | undefined {
  if (options === undefined) return undefined
  return options.find((opt) => opt.category === category)
}

function capabilityTags(
  caps: HarnessCapabilities,
  t: (key: import('../i18n/messages.ts').MessageKey) => string,
): Array<{ label: string; tone: TagTone }> {
  const tags: Array<{ label: string; tone: TagTone }> = []
  if (caps.multiTurn) tags.push({ label: t('cap.multiTurn'), tone: 'success' })
  if (caps.resumeSession) tags.push({ label: t('cap.resumeSession'), tone: 'info' })
  if (caps.loadSession) tags.push({ label: t('cap.loadSession'), tone: 'info' })
  if (caps.forkSession) tags.push({ label: t('cap.forkSession'), tone: 'info' })
  if (caps.listSessions) tags.push({ label: t('cap.listSessions'), tone: 'neutral' })
  if (caps.nativeSteer) tags.push({ label: t('cap.nativeSteer'), tone: 'success' })
  if (caps.mcpHttp) tags.push({ label: t('cap.mcpHttp'), tone: 'info' })
  if (caps.mcpStdio) tags.push({ label: t('cap.mcpStdio'), tone: 'neutral' })
  if (caps.mcpSse) tags.push({ label: t('cap.mcpSse'), tone: 'neutral' })
  if (caps.images) tags.push({ label: t('cap.images'), tone: 'neutral' })
  if (caps.embeddedContext) tags.push({ label: t('cap.embeddedContext'), tone: 'neutral' })
  if (caps.additionalDirectories) tags.push({ label: t('cap.additionalDirectories'), tone: 'neutral' })
  if (caps.inProcess) tags.push({ label: t('cap.inProcess'), tone: 'success' })
  return tags
}

const CUSTOM_TRANSPORTS: readonly HarnessTransport[] = ['acp-stdio', 'acp-http', 'pi-rpc']

export function HarnessesSettingsView({ store }: HarnessesSettingsViewProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const { t } = useI18n()
  const section: LeftSection = state.settingsSubtab
  const setSection = store.setSettingsSubtab
  const [registryOpen, setRegistryOpen] = useState(false)

  const acpApprovalOptions = useMemo<ReadonlyArray<{ value: PermissionPolicy; label: string }>>(
    () => [
      { value: 'ask', label: t('policy.ask') },
      { value: 'auto-safe', label: t('policy.autoSafe') },
      { value: 'auto-edit', label: t('policy.autoEdit') },
      { value: 'yolo', label: t('policy.yolo') },
    ],
    [t],
  )
  const [compatExpanded, setCompatExpanded] = useState(false)
  const [draft, setDraft] = useState<HarnessDraft | null>(null)
  const [dirty, setDirty] = useState(false)
  const [secretInputRef, setSecretInputRef] = useState<string | null>(null)
  const [secretInputValue, setSecretInputValue] = useState('')

  useEffect(() => {
    if (!state.initialAttempted && !state.loading) {
      void store.loadInitial()
    }
  }, [state.initialAttempted, state.loading, store])

  const selectedSummary = useMemo(
    () => state.harnesses.find((h) => h.config.id === state.selectedHarnessId),
    [state.harnesses, state.selectedHarnessId],
  )

  useEffect(() => {
    if (draft?.isNew) return
    if (selectedSummary === undefined) {
      setDraft(null)
      setDirty(false)
      return
    }
    if (!dirty || draft?.id !== selectedSummary.config.id) {
      setDraft(draftFromSummary(selectedSummary))
      setDirty(false)
    }
  }, [selectedSummary, dirty, draft?.id, draft?.isNew])

  const updateDraft = (patch: Partial<HarnessDraft>): void => {
    setDraft((prev) => (prev === null ? null : { ...prev, ...patch }))
    setDirty(true)
  }

  const handleToggleEnabled = async (summary: HarnessSummary, nextEnabled: boolean): Promise<void> => {
    const { updatedAt: _u, ...rest } = summary.config
    await store.upsertHarness({ ...rest, enabled: nextEnabled })
  }

  const handleSave = async (): Promise<void> => {
    if (draft === null) return
    const payload: HarnessConfigInput = {
      id: draft.id.trim(),
      name: draft.name.trim() || draft.id.trim(),
      ...(draft.description.trim() === '' ? {} : { description: draft.description.trim() }),
      ...(draft.presetId === undefined ? {} : { presetId: draft.presetId }),
      builtIn: draft.builtIn,
      enabled: draft.enabled,
      transport: draft.transport,
      ...(draft.command.trim() === '' ? {} : { command: draft.command.trim() }),
      args: parseArgs(draft.argsText),
      ...(draft.url.trim() === '' ? {} : { url: draft.url.trim() }),
      env: draft.env.filter((entry) => entry.key.trim() !== ''),
      ...(draft.defaultModel.trim() === '' ? {} : { defaultModel: draft.defaultModel.trim() }),
      ...(draft.defaultEffort.trim() === '' ? {} : { defaultEffort: draft.defaultEffort.trim() }),
      ...(draft.defaultMode.trim() === '' ? {} : { defaultMode: draft.defaultMode.trim() }),
      defaultPermissionPolicy: draft.defaultPermissionPolicy,
      defaultWorktreePolicy: draft.defaultWorktreePolicy,
      injectBoardMcp: draft.injectBoardMcp,
      maxConcurrency: Math.max(1, Math.min(32, Math.floor(draft.maxConcurrency || 1))),
      idleTtlMs: Math.max(30_000, Math.floor((draft.idleTtlSeconds || 600) * 1000)),
    }
    const saved = await store.upsertHarness(payload)
    if (saved !== undefined) {
      setDraft(draftFromSummary(saved))
      setDirty(false)
    }
  }

  const handleDelete = async (): Promise<void> => {
    if (draft === null) return
    if (draft.isNew) {
      setDraft(selectedSummary !== undefined ? draftFromSummary(selectedSummary) : null)
      setDirty(false)
      return
    }
    const deleted = await store.deleteHarness(draft.id)
    if (deleted) {
      setDraft(null)
      setDirty(false)
    }
  }

  const addEnvRow = (): void => {
    if (draft === null) return
    updateDraft({ env: [...draft.env, { key: '', value: '' }] })
  }

  const updateEnvRow = (index: number, nextEntry: HarnessEnvEntry): void => {
    if (draft === null) return
    updateDraft({ env: draft.env.map((e, i) => (i === index ? nextEntry : e)) })
  }

  const removeEnvRow = (index: number): void => {
    if (draft === null) return
    updateDraft({ env: draft.env.filter((_, i) => i !== index) })
  }

  const handleStoreSecret = async (): Promise<void> => {
    if (secretInputRef === null || secretInputValue === '') return
    const ok = await store.setCredential(secretInputRef, secretInputValue)
    if (ok) {
      setSecretInputRef(null)
      setSecretInputValue('')
    }
  }

  const degradedBridges = useMemo(
    () => (state.compat?.bridges ?? []).filter((b) => b.status !== 'active'),
    [state.compat],
  )

  const probe = draft?.isNew ? undefined : selectedSummary?.probe
  const modelOption = findConfigOption(probe?.configOptions, 'model')
  const effortOption = findConfigOption(probe?.configOptions, 'thought_level')
  const modeOption = findConfigOption(probe?.configOptions, 'mode')
  const isProbing = draft !== null && !draft.isNew && state.probingIds.has(draft.id)
  const isNativeDraft = draft !== null && draft.transport === 'dsh-native'
  const isAcpDraft = draft !== null && isAcpTransport(draft.transport)
  const isSubprocessDraft = draft !== null && isSubprocessTransport(draft.transport)
  const availableTransports = useMemo<readonly HarnessTransport[]>(() => {
    if (draft === null) return CUSTOM_TRANSPORTS
    if (draft.isNew) return CUSTOM_TRANSPORTS
    const supported = selectedSummary?.supportedTransports
    if (supported !== undefined && supported.length > 0) {
      return supported.includes(draft.transport) ? supported : [draft.transport, ...supported]
    }
    if (draft.builtIn) return [draft.transport]
    return CUSTOM_TRANSPORTS
  }, [draft, selectedSummary?.supportedTransports])
  const safetyNote = draft?.isNew ? undefined : resolveSafetyNote(selectedSummary, t)
  const cliHints = draft?.isNew ? undefined : selectedSummary?.cliHints

  return (
    <div className="dsh-swarm-root" data-dsh-swarm-settings="">
      {state.toast !== null && (
        <Toast
          key={state.toast.seq}
          text={
            state.toast.key !== undefined
              ? t(state.toast.key, state.toast.params)
              : state.toast.text
          }
          tone={state.toast.tone}
          onDone={store.dismissToast}
        />
      )}

      <div className="dsh-swarm-header">
        <div className="dsh-swarm-header__titles">
          <h2 className="dsh-swarm-title">{t('settings.title')}</h2>
          <p className="dsh-swarm-subtitle">{t('settings.subtitle')}</p>
        </div>
        <div className="dsh-swarm-header__actions">
          <Button
            variant="outline"
            size="sm"
            disabled={state.scanning}
            onClick={() => {
              void store.scanLocal()
            }}
          >
            {state.scanning ? t('settings.scanning') : t('settings.rescanLocal')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setSection('harnesses')
              setDraft(createBlankCustomDraft())
              setDirty(true)
            }}
          >
            {t('settings.addCustomAcp')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              setRegistryOpen(true)
            }}
          >
            {t('settings.acpRegistry')}
          </Button>
        </div>
      </div>

      {/* DSH Compatibility Status bar */}
      <div className="dsh-swarm-compat-bar" data-swarm-compat-bar="">
        <div className="dsh-swarm-compat-bar__row">
          <div className="dsh-swarm-compat-bar__summary">
            <StateDot state={degradedBridges.length === 0 ? 'done' : 'warning'} />
            <span>
              <strong>dsh-swarm {state.compat?.pluginVersion ?? '0.1.0'}</strong>
              {state.compat?.dshVersion !== undefined ? ` · DSH ${state.compat.dshVersion}` : ''}
              {' · '}
              {degradedBridges.length === 0
                ? t('settings.compat.allActive')
                : t('settings.compat.degraded', { count: degradedBridges.length })}
            </span>
            <Tag tone={state.wsState === 'connected' ? 'success' : 'neutral'}>
              WS: {state.wsState}
            </Tag>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setCompatExpanded((v) => !v)
            }}
          >
            {compatExpanded ? t('settings.compat.hideBridges') : t('settings.compat.details')}
          </Button>
        </div>
        {compatExpanded && state.compat !== null && (
          <div className="dsh-swarm-compat-bar__list">
            {state.compat.bridges.map((bridge) => (
              <Tag
                key={`${bridge.side}:${bridge.name}`}
                tone={bridge.status === 'active' ? 'success' : bridge.status === 'degraded' ? 'warning' : 'danger'}
              >
                {bridge.side}:{bridge.name} ({bridge.status})
                {bridge.detail !== undefined ? ` — ${bridge.detail}` : ''}
              </Tag>
            ))}
          </div>
        )}
      </div>

      {state.error !== null && (
        <div className="dsh-swarm-alert" role="alert" data-swarm-error="">
          <span>{state.error}</span>
          <div className="dsh-swarm-footer__group">
            <Button
              variant="outline"
              size="sm"
              disabled={state.loading}
              onClick={() => {
                void store.loadInitial()
              }}
            >
              {t('common.retry')}
            </Button>
            <Button variant="ghost" size="sm" onClick={store.dismissError}>
              {t('common.dismiss')}
            </Button>
          </div>
        </div>
      )}

      <div className="dsh-swarm-layout">
        {/* Left Master Pane */}
        <aside className="dsh-swarm-master" aria-label="Harnesses navigation">
          <div className="dsh-swarm-master__nav">
            <Pill
              active={section === 'harnesses'}
              onClick={() => {
                setSection('harnesses')
              }}
            >
              {t('settings.nav.harnesses', { count: state.harnesses.length })}
            </Pill>
            <Pill
              active={section === 'presets'}
              onClick={() => {
                setSection('presets')
              }}
            >
              {t('settings.nav.presets', { count: state.teamPresets.length })}
            </Pill>
          </div>

          {section === 'harnesses' && (
            <>
              <div className="dsh-swarm-master__section-label">{t('settings.list.detected')}</div>
              {state.loading && state.harnesses.length === 0 ? (
                <div className="dsh-swarm-empty">{t('settings.list.loading')}</div>
              ) : state.error !== null && state.harnesses.length === 0 ? (
                <div className="dsh-swarm-empty">
                  <div>{t('settings.list.loadFailed')}</div>
                  <div style={{ marginTop: 8 }}>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        void store.loadInitial()
                      }}
                    >
                      {t('common.retry')}
                    </Button>
                  </div>
                </div>
              ) : state.harnesses.length === 0 ? (
                <div className="dsh-swarm-empty">{t('settings.list.empty')}</div>
              ) : (
                <div className="dsh-swarm-list" role="listbox" aria-label="Configured harnesses">
                  {state.harnesses.map((summary) => {
                    const selected = !draft?.isNew && summary.config.id === state.selectedHarnessId
                    const rowProbing = state.probingIds.has(summary.config.id)
                    const version = summary.probe?.agentVersion ?? summary.probe?.version ?? summary.detectedVersion
                    return (
                      <div
                        key={summary.config.id}
                        role="option"
                        aria-selected={selected}
                        tabIndex={0}
                        className={
                          selected
                            ? 'dsh-swarm-list-item dsh-swarm-list-item--active'
                            : 'dsh-swarm-list-item'
                        }
                        onClick={() => {
                          setDirty(false)
                          store.selectHarness(summary.config.id)
                          setDraft(draftFromSummary(summary))
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            setDirty(false)
                            store.selectHarness(summary.config.id)
                            setDraft(draftFromSummary(summary))
                          }
                        }}
                      >
                        <div className="dsh-swarm-list-item__main">
                          <StateDot state={statusToDot(summary.status, rowProbing)} />
                          <div className="dsh-swarm-list-item__text">
                            <span className="dsh-swarm-list-item__name">{summary.config.name}</span>
                            <span className="dsh-swarm-list-item__meta">
                              <span>{summary.config.transport}</span>
                              {version !== undefined && <span>· {version}</span>}
                            </span>
                          </div>
                        </div>
                        <div
                          onClick={(event) => {
                            event.stopPropagation()
                          }}
                        >
                          <Switch
                            checked={summary.config.enabled}
                            label={`Enable ${summary.config.name}`}
                            disabled={state.saving}
                            onChange={(next) => {
                              void handleToggleEnabled(summary, next)
                            }}
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          )}

          {section === 'presets' && (
            <div className="dsh-swarm-hint" style={{ padding: '4px 6px' }}>
              {t('settings.presets.hint')}
            </div>
          )}
        </aside>

        {/* Right Detail Pane */}
        <section aria-label="Harness configuration detail">
          {section === 'presets' ? (
            <TeamPresetsPanel
              presets={state.teamPresets}
              harnesses={state.harnesses}
              saving={state.saving}
              onSave={store.upsertTeamPreset}
              onDelete={store.deleteTeamPreset}
            />
          ) : draft === null ? (
            <div className="dsh-swarm-detail">
              <div className="dsh-swarm-empty">{t('settings.detail.empty')}</div>
            </div>
          ) : (
            <div className="dsh-swarm-detail" data-harness-detail={draft.id}>
              <div className="dsh-swarm-detail__header">
                <div className="dsh-swarm-header__titles">
                  <div className="dsh-swarm-detail__title-row">
                    <h3 className="dsh-swarm-detail__title">
                      {draft.isNew ? t('settings.detail.newCustom') : draft.name}
                    </h3>
                    {!draft.isNew && selectedSummary !== undefined && (
                      <Tag tone={statusTone(selectedSummary.status)}>
                        {t(`harness.status.${selectedSummary.status}`)}
                      </Tag>
                    )}
                    <Tag tone="neutral">{draft.transport}</Tag>
                    {probe?.latencyMs !== undefined && (
                      <Tag tone="quiet">{probe.latencyMs}ms</Tag>
                    )}
                  </div>
                  {(probe?.binaryPath ?? selectedSummary?.detectedBinaryPath) !== undefined && (
                    <span className="dsh-swarm-detail__path">
                      {probe?.binaryPath ?? selectedSummary?.detectedBinaryPath}
                      {(probe?.version ?? selectedSummary?.detectedVersion) !== undefined
                        ? ` (${probe?.version ?? selectedSummary?.detectedVersion})`
                        : ''}
                    </span>
                  )}
                </div>

                <div className="dsh-swarm-detail__controls">
                  {!draft.isNew && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={isProbing || dirty}
                      title={dirty ? t('settings.detail.saveBeforeProbe') : t('settings.detail.probeTooltip')}
                      onClick={() => {
                        void store.probeHarness(draft.id, true)
                      }}
                    >
                      {isProbing ? t('settings.detail.probing') : t('settings.detail.probe')}
                    </Button>
                  )}
                  <Switch
                    checked={draft.enabled}
                    label="Harness enabled"
                    onChange={(next) => {
                      updateDraft({ enabled: next })
                    }}
                  />
                </div>
              </div>

              {/* Probe diagnostics / auth hints */}
              {probe !== undefined && (probe.error !== undefined || probe.status === 'unauthenticated') && (
                <div className="dsh-swarm-diag" role="status">
                  <div>
                    <strong>
                      {probe.status === 'unauthenticated'
                        ? t('settings.detail.authRequired')
                        : t('settings.detail.probeDiag')}
                      :
                    </strong>{' '}
                    {probe.error ?? t('settings.detail.authHint')}
                  </div>
                  {probe.authMethods.length > 0 && (
                    <div className="dsh-swarm-hint" style={{ marginTop: 4 }}>
                      {t('settings.detail.authMethods', {
                        methods: probe.authMethods.map((a) => `${a.name} (${a.id})`).join(', '),
                      })}
                    </div>
                  )}
                  {probe.stderr !== undefined && probe.stderr.trim() !== '' && (
                    <pre className="dsh-swarm-diag__pre">{probe.stderr}</pre>
                  )}
                </div>
              )}

              {/* Capabilities section */}
              {probe !== undefined && (
                <div className="dsh-swarm-section">
                  <h4 className="dsh-swarm-section__title">
                    {t('settings.detail.capabilities')}
                    {probe.agentName !== undefined ? ` — ${probe.agentName}` : ''}
                    {probe.protocolVersion !== undefined ? ` (ACP v${probe.protocolVersion})` : ''}
                  </h4>
                  <div className="dsh-swarm-caps">
                    {capabilityTags(probe.capabilities, t).map((tag) => (
                      <Tag key={tag.label} tone={tag.tone}>
                        {tag.label}
                      </Tag>
                    ))}
                  </div>
                </div>
              )}

              {/* Native DSH harness: read-only summary + honest safety callout (no bogus transport/policy fields) */}
              {isNativeDraft ? (
                <>
                  {modelOption !== undefined && modelOption.options.length > 0 && (
                    <div className="dsh-swarm-section" data-swarm-native-models="">
                      <h4 className="dsh-swarm-section__title">
                        {t('settings.detail.detectedDshModels', { count: modelOption.options.length })}
                      </h4>
                      <div className="dsh-swarm-caps">
                        {modelOption.options.slice(0, 8).map((choice) => (
                          <Tag key={choice.value} tone="neutral">
                            {formatModelDisplayLabel(choice.name || choice.value)}
                          </Tag>
                        ))}
                        {modelOption.options.length > 8 && (
                          <Tag tone="quiet">
                            {t('settings.detail.moreCount', { count: modelOption.options.length - 8 })}
                          </Tag>
                        )}
                      </div>
                    </div>
                  )}
                  {safetyNote !== undefined && (
                    <div className="dsh-swarm-callout" role="note" data-swarm-safety-note={draft.id}>
                      <strong>{t('settings.detail.nativeManagedTitle')}</strong>
                      <p className="dsh-swarm-callout__text">{safetyNote}</p>
                    </div>
                  )}
                </>
              ) : (
                <>
                  {/* Connection & Transport */}
                  <div className="dsh-swarm-section">
                    <h4 className="dsh-swarm-section__title">{t('settings.detail.connectionTitle')}</h4>
                    <div className="dsh-swarm-grid">
                      {draft.isNew && (
                        <label className="dsh-swarm-field">
                          <span className="dsh-swarm-label">{t('settings.detail.harnessId')}</span>
                          <input
                            className="dsh-swarm-input dsh-swarm-input--mono"
                            value={draft.id}
                            onChange={(event) => {
                              updateDraft({ id: event.target.value })
                            }}
                          />
                        </label>
                      )}
                      <label className="dsh-swarm-field">
                        <span className="dsh-swarm-label">{t('settings.detail.displayName')}</span>
                        <input
                          className="dsh-swarm-input"
                          value={draft.name}
                          onChange={(event) => {
                            updateDraft({ name: event.target.value })
                          }}
                        />
                      </label>
                      <label className="dsh-swarm-field">
                        <span className="dsh-swarm-label">{t('settings.detail.transport')}</span>
                        <select
                          aria-label="Transport"
                          className="dsh-swarm-select"
                          value={draft.transport}
                          disabled={availableTransports.length <= 1}
                          onChange={(event) => {
                            updateDraft({ transport: event.target.value as HarnessTransport })
                          }}
                        >
                          {availableTransports.map((tr) => (
                            <option key={tr} value={tr}>
                              {TRANSPORT_LABELS[tr]}
                            </option>
                          ))}
                        </select>
                      </label>

                      {draft.transport === 'acp-http' ? (
                        <label className="dsh-swarm-field dsh-swarm-field--full">
                          <span className="dsh-swarm-label">{t('settings.detail.endpointUrl')}</span>
                          <input
                            className="dsh-swarm-input dsh-swarm-input--mono"
                            placeholder="http://127.0.0.1:8787/acp"
                            value={draft.url}
                            onChange={(event) => {
                              updateDraft({ url: event.target.value })
                            }}
                          />
                        </label>
                      ) : (
                        <>
                          <label className="dsh-swarm-field">
                            <span className="dsh-swarm-label">{t('settings.detail.command')}</span>
                            <input
                              className="dsh-swarm-input dsh-swarm-input--mono"
                              placeholder="e.g. agy, opencode, omp, pi"
                              value={draft.command}
                              onChange={(event) => {
                                updateDraft({ command: event.target.value })
                              }}
                            />
                          </label>
                          <label className="dsh-swarm-field">
                            <span className="dsh-swarm-label">{t('settings.detail.arguments')}</span>
                            <input
                              className="dsh-swarm-input dsh-swarm-input--mono"
                              placeholder="e.g. acp --sandbox"
                              value={draft.argsText}
                              onChange={(event) => {
                                updateDraft({ argsText: event.target.value })
                              }}
                            />
                            {cliHints !== undefined && cliHints.length > 0 && (
                              <span className="dsh-swarm-hint" data-swarm-cli-hints="">
                                {t('settings.detail.supportedFlags', { flags: cliHints.join(' · ') })}
                              </span>
                            )}
                          </label>
                          <label className="dsh-swarm-field">
                            <span className="dsh-swarm-label">{t('settings.detail.idleTtl')}</span>
                            <input
                              type="number"
                              min={30}
                              max={86400}
                              className="dsh-swarm-input"
                              value={draft.idleTtlSeconds}
                              onChange={(event) => {
                                updateDraft({ idleTtlSeconds: Number(event.target.value) || 600 })
                              }}
                            />
                          </label>
                        </>
                      )}

                      <label className="dsh-swarm-field dsh-swarm-field--full">
                        <span className="dsh-swarm-label">{t('settings.detail.description')}</span>
                        <input
                          className="dsh-swarm-input"
                          placeholder={t('settings.detail.descriptionPlaceholder')}
                          value={draft.description}
                          onChange={(event) => {
                            updateDraft({ description: event.target.value })
                          }}
                        />
                      </label>
                    </div>
                  </div>

                  {/* Environment & Secret References (local subprocess transports only) */}
                  {isSubprocessDraft && (
                    <div className="dsh-swarm-section">
                      <div className="dsh-swarm-header">
                        <h4 className="dsh-swarm-section__title">{t('settings.detail.envTitle')}</h4>
                        <Button variant="outline" size="sm" onClick={addEnvRow}>
                          {t('settings.detail.addEnv')}
                        </Button>
                      </div>
                      <span className="dsh-swarm-hint">{t('settings.detail.envHint')}</span>
                      <div className="dsh-swarm-env-list">
                        {draft.env.map((entry, idx) => {
                          const isSecret = entry.credentialRef !== undefined
                          const refName =
                            entry.credentialRef ??
                            `SWARM_${draft.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${entry.key.toUpperCase() || 'KEY'}`
                          const credStatus =
                            entry.credentialRef !== undefined ? state.credentials[entry.credentialRef] : undefined
                          return (
                            <div key={idx} className="dsh-swarm-env-row">
                              <input
                                aria-label="Environment key"
                                className="dsh-swarm-input dsh-swarm-input--mono"
                                placeholder="ENV_VAR"
                                value={entry.key}
                                onChange={(event) => {
                                  const key = event.target.value
                                  updateEnvRow(
                                    idx,
                                    isSecret
                                      ? { key, credentialRef: entry.credentialRef }
                                      : { key, value: entry.value ?? '' },
                                  )
                                }}
                              />
                              <select
                                aria-label="Value type"
                                className="dsh-swarm-select"
                                value={isSecret ? 'secret' : 'plain'}
                                onChange={(event) => {
                                  if (event.target.value === 'secret') {
                                    updateEnvRow(idx, { key: entry.key, credentialRef: refName })
                                    void store.describeCredentials([refName])
                                  } else {
                                    updateEnvRow(idx, { key: entry.key, value: '' })
                                  }
                                }}
                              >
                                <option value="plain">{t('settings.detail.envPlain')}</option>
                                <option value="secret">{t('settings.detail.envSecret')}</option>
                              </select>

                              {isSecret ? (
                                <div className="dsh-swarm-secret-box">
                                  <Tag tone={credStatus?.configured ? 'success' : 'warning'}>
                                    {credStatus?.configured
                                      ? t('settings.detail.configured')
                                      : t('settings.detail.notSet')}
                                  </Tag>
                                  <span className="dsh-swarm-detail__path">{entry.credentialRef}</span>
                                  {secretInputRef === entry.credentialRef ? (
                                    <>
                                      <input
                                        type="password"
                                        autoComplete="new-password"
                                        className="dsh-swarm-input dsh-swarm-input--mono"
                                        placeholder={t('settings.detail.pasteSecret')}
                                        value={secretInputValue}
                                        onChange={(event) => {
                                          setSecretInputValue(event.target.value)
                                        }}
                                      />
                                      <Button
                                        variant="primary"
                                        size="sm"
                                        disabled={secretInputValue === ''}
                                        onClick={() => {
                                          void handleStoreSecret()
                                        }}
                                      >
                                        {t('settings.detail.store')}
                                      </Button>
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={() => {
                                          setSecretInputRef(null)
                                          setSecretInputValue('')
                                        }}
                                      >
                                        {t('common.cancel')}
                                      </Button>
                                    </>
                                  ) : (
                                    <>
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() => {
                                          setSecretInputRef(entry.credentialRef ?? null)
                                          setSecretInputValue('')
                                        }}
                                      >
                                        {credStatus?.configured
                                          ? t('settings.detail.replace')
                                          : t('settings.detail.setSecret')}
                                      </Button>
                                      {credStatus?.configured && entry.credentialRef !== undefined && (
                                        <Button
                                          variant="ghost"
                                          size="sm"
                                          onClick={() => {
                                            void store.unsetCredential(entry.credentialRef as string)
                                          }}
                                        >
                                          {t('settings.detail.clear')}
                                        </Button>
                                      )}
                                    </>
                                  )}
                                </div>
                              ) : (
                                <input
                                  aria-label="Environment value"
                                  className="dsh-swarm-input dsh-swarm-input--mono"
                                  placeholder="value"
                                  value={entry.value ?? ''}
                                  onChange={(event) => {
                                    updateEnvRow(idx, { key: entry.key, value: event.target.value })
                                  }}
                                />
                              )}

                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  removeEnvRow(idx)
                                }}
                              >
                                {t('common.remove')}
                              </Button>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}

                  {/* Harness-Native Defaults (strictly driven by live probe configOptions) */}
                  <div className="dsh-swarm-section" data-swarm-native-defaults="">
                    <h4 className="dsh-swarm-section__title">{t('settings.detail.nativeDefaults')}</h4>
                    <div className="dsh-swarm-grid">
                      {/* Harness Mode FIRST when advertised */}
                      {isAcpDraft && modeOption !== undefined && modeOption.options.length > 0 && (
                        <label className="dsh-swarm-field">
                          <span className="dsh-swarm-label">
                            {t('settings.detail.harnessMode', { name: modeOption.name })}
                          </span>
                          <select
                            aria-label="Default harness mode"
                            className="dsh-swarm-select"
                            value={draft.defaultMode}
                            onChange={(event) => {
                              updateDraft({ defaultMode: event.target.value })
                            }}
                          >
                            <option value="">
                              {t('settings.detail.harnessDefault', { value: modeOption.currentValue ?? 'auto' })}
                            </option>
                            {modeOption.options.map((choice) => (
                              <option key={choice.value} value={choice.value} title={choice.description ?? choice.value}>
                                {choice.name || choice.value}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}

                      {/* Default Model */}
                      <label className="dsh-swarm-field">
                        <span className="dsh-swarm-label">
                          {modelOption !== undefined
                            ? t('settings.detail.defaultModelVia', { name: modelOption.name })
                            : t('settings.detail.defaultModel')}
                        </span>
                        {modelOption !== undefined && modelOption.options.length > 0 ? (
                          <select
                            aria-label="Default model"
                            className="dsh-swarm-select"
                            value={draft.defaultModel}
                            onChange={(event) => {
                              updateDraft({ defaultModel: event.target.value })
                            }}
                          >
                            <option value="">
                              {t('settings.detail.harnessDefault', {
                                value: formatModelDisplayLabel(modelOption.currentValue ?? 'auto'),
                              })}
                            </option>
                            {modelOption.options.map((choice) => (
                              <option key={choice.value} value={choice.value} title={choice.value}>
                                {formatModelDisplayLabel(choice.name || choice.value)}
                              </option>
                            ))}
                          </select>
                        ) : probe === undefined ? (
                          <>
                            <input
                              aria-label="Default model"
                              className="dsh-swarm-input dsh-swarm-input--mono"
                              placeholder={t('settings.detail.customModelPlaceholder')}
                              value={draft.defaultModel}
                              onChange={(event) => {
                                updateDraft({ defaultModel: event.target.value })
                              }}
                            />
                            <span className="dsh-swarm-hint">{t('settings.detail.probeForModels')}</span>
                          </>
                        ) : (
                          <span className="dsh-swarm-hint">{t('settings.detail.probeForModels')}</span>
                        )}
                      </label>

                      {/* Default Thinking Effort / Level — ONLY when probed harness advertises thought_level */}
                      {effortOption !== undefined && effortOption.options.length > 0 && (
                        <label className="dsh-swarm-field">
                          <span className="dsh-swarm-label">
                            {draft.transport === 'pi-rpc'
                              ? t('settings.detail.thinkingLevel')
                              : t('settings.detail.thinkingEffort', { name: effortOption.name })}
                          </span>
                          <select
                            aria-label="Default thinking effort"
                            className="dsh-swarm-select"
                            value={draft.defaultEffort}
                            onChange={(event) => {
                              updateDraft({ defaultEffort: event.target.value })
                            }}
                          >
                            <option value="">
                              {t('settings.detail.harnessDefault', { value: effortOption.currentValue ?? 'auto' })}
                            </option>
                            {effortOption.options.map((choice) => (
                              <option key={choice.value} value={choice.value}>
                                {choice.name || choice.value}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </div>
                  </div>

                  {/* ACP Approval Callback Policy (ACP transports ONLY) vs Honest Safety Callout (pi-rpc) */}
                  {isAcpDraft ? (
                    <div className="dsh-swarm-section dsh-swarm-subsection" data-swarm-acp-policy="">
                      <h4 className="dsh-swarm-section__title">{t('settings.detail.acpPolicyTitle')}</h4>
                      <span className="dsh-swarm-hint">{t('settings.detail.acpPolicyHint')}</span>
                      <SegmentedControl
                        id={`perm-${draft.id}`}
                        label="ACP approval callback policy"
                        value={draft.defaultPermissionPolicy}
                        options={acpApprovalOptions}
                        onChange={(value) => {
                          updateDraft({ defaultPermissionPolicy: value })
                        }}
                      />
                    </div>
                  ) : safetyNote !== undefined ? (
                    <div className="dsh-swarm-callout" role="note" data-swarm-safety-note={draft.id}>
                      <strong>{t('settings.detail.toolSafetyTitle')}</strong>
                      <p className="dsh-swarm-callout__text">{safetyNote}</p>
                    </div>
                  ) : null}
                </>
              )}

              <div className="dsh-swarm-footer">
                <div className="dsh-swarm-footer__group">
                  {(!draft.builtIn || draft.isNew) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={state.saving}
                      onClick={() => {
                        void handleDelete()
                      }}
                    >
                      {draft.isNew ? t('common.cancel') : t('settings.detail.deleteHarness')}
                    </Button>
                  )}
                </div>
                <div className="dsh-swarm-footer__group">
                  {dirty && !draft.isNew && selectedSummary !== undefined && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={state.saving}
                      onClick={() => {
                        setDraft(draftFromSummary(selectedSummary))
                        setDirty(false)
                      }}
                    >
                      {t('common.discard')}
                    </Button>
                  )}
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={state.saving || (!dirty && !draft.isNew) || draft.id.trim() === ''}
                    onClick={() => {
                      void handleSave()
                    }}
                  >
                    {state.saving
                      ? t('common.saving')
                      : draft.isNew
                        ? t('settings.detail.createHarness')
                        : t('common.save')}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </section>
      </div>

      <AcpRegistryModal
        open={registryOpen}
        onClose={() => {
          setRegistryOpen(false)
        }}
        registry={state.acpRegistry}
        existingHarnesses={state.harnesses}
        importingAgentId={state.importingAgentId}
        onFetch={store.fetchAcpRegistry}
        onImport={store.importRegistryAgent}
      />
    </div>
  )
}
