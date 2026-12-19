/**
 * Composer Harness / Super-Agent Selector (`src/client/views/HarnessComposerSeat.tsx`).
 *
 * ZERO DSH or Cordis imports — consumes only `SwarmClientStore`,
 * `../dsh-bridge/atoms.tsx`, and frozen types from `../../core/harness/types.ts`.
 *
 * Renders a native borderless ghost trigger in `conversation.input.left`,
 * and portals its popover to `document.body` so fixed overlays are never
 * clipped by sticky composer containment layers.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react'
import { createPortal } from 'react-dom'
import type {
  ConfigOption,
  HarnessStatus,
  HarnessSummary,
  PermissionPolicy,
  SessionEngineConfig,
  SessionEngineMode,
  TeamParticipantConfig,
  WorktreePolicy,
} from '../../core/harness/types.ts'
import type { SettingsSubtab, SwarmClientStore } from '../store.ts'
import {
  Button,
  Checkbox,
  SegmentedControl,
  StateDot,
  Tag,
  type StateDotState,
} from '../dsh-bridge/atoms.tsx'
import { useI18n } from '../i18n/context.tsx'
import {
  formatModelDisplayLabel,
  isAcpTransport,
  resolveSafetyNote,
} from './format.ts'

export interface HarnessComposerSeatProps {
  readonly store: SwarmClientStore
  readonly sessionId: string
  readonly placement?: 'hero' | 'composer'
  readonly onOpenSettings: (subtab?: SettingsSubtab) => void
}

const SHORT_HARNESS_LABELS: Readonly<Record<string, string>> = {
  'dsh-native': 'DSH',
  agy: 'Antigravity',
  opencode: 'OpenCode',
  omp: 'Oh-My-Pi',
  pi: 'Pi',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  'gemini-cli': 'Gemini CLI',
  'kimi-cli': 'Kimi',
  'qwen-code': 'Qwen',
}

export function shortHarnessLabel(
  summary: HarnessSummary | undefined,
  fallbackId?: string,
): string {
  const id = summary?.config.id ?? fallbackId ?? 'dsh-native'
  const presetId = summary?.config.presetId
  if (id in SHORT_HARNESS_LABELS) return SHORT_HARNESS_LABELS[id] ?? id
  if (presetId !== undefined && presetId in SHORT_HARNESS_LABELS) {
    return SHORT_HARNESS_LABELS[presetId] ?? presetId
  }
  const rawName = (summary?.config.name ?? id).trim()
  const cleaned = rawName
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s+(Coding\s+Agent|Agent|CLI)$/i, '')
    .trim()
  return cleaned !== '' ? cleaned : rawName
}

const DEFAULT_NATIVE_HARNESS: HarnessSummary = {
  config: {
    id: 'dsh-native',
    name: 'DSH Native',
    description: 'Built-in DeepSeek Harness in-process agent',
    builtIn: true,
    enabled: true,
    transport: 'dsh-native',
    args: [],
    env: [],
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'inherit',
    injectBoardMcp: true,
    maxConcurrency: 4,
    idleTtlMs: 600_000,
    updatedAt: '',
  },
  status: 'ready',
}

const WORKTREE_OPTIONS: ReadonlyArray<{ value: WorktreePolicy; label: string }> = [
  { value: 'inherit', label: 'Inherit' },
  { value: 'share', label: 'Share worktree' },
  { value: 'branch', label: 'Isolated branch' },
]

function statusToDot(status: HarnessStatus): StateDotState {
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

function findConfigOption(
  options: readonly ConfigOption[] | undefined,
  category: string,
): ConfigOption | undefined {
  if (options === undefined) return undefined
  return options.find((opt) => opt.category === category)
}

function defaultRoleForHarness(harnessId: string): string {
  if (harnessId === 'dsh-native') return 'general'
  return harnessId.replace(/[^a-z0-9-_]/gi, '-').toLowerCase() || 'worker'
}

function ChevronDownIcon() {
  return (
    <svg
      className="dsh-swarm-seat__chevron"
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3 4.5L6 7.5L9 4.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function HarnessComposerSeat({
  store,
  sessionId,
  placement = 'composer',
  onOpenSettings,
}: HarnessComposerSeatProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties>({})
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)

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
      { value: 'inherit', label: t('worktree.inherit') },
      { value: 'share', label: t('worktree.share') },
      { value: 'branch', label: t('worktree.branch') },
    ],
    [t],
  )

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

  const effectiveConfig = useMemo<SessionEngineConfig>(() => {
    return state.sessionConfigs[sessionId] ?? { mode: 'single', harnessId: 'dsh-native' }
  }, [state.sessionConfigs, sessionId])

  const enabledHarnesses = useMemo<readonly HarnessSummary[]>(() => {
    const enabled = state.harnesses.filter((h) => h.config.enabled)
    const hasNative = enabled.some((h) => h.config.id === 'dsh-native')
    if (hasNative) {
      // Always place DSH Native first for predictable UX.
      const nativeItem = enabled.find((h) => h.config.id === 'dsh-native')
      const others = enabled.filter((h) => h.config.id !== 'dsh-native')
      return nativeItem !== undefined ? [nativeItem, ...others] : enabled
    }
    return [DEFAULT_NATIVE_HARNESS, ...enabled]
  }, [state.harnesses])

  const activeHarnessId = effectiveConfig.harnessId ?? 'dsh-native'
  const activeHarness = useMemo(
    () =>
      enabledHarnesses.find((h) => h.config.id === activeHarnessId) ??
      state.harnesses.find((h) => h.config.id === activeHarnessId) ??
      DEFAULT_NATIVE_HARNESS,
    [enabledHarnesses, state.harnesses, activeHarnessId],
  )

  const activeOptions = useMemo<readonly ConfigOption[]>(() => {
    return state.harnessModels[activeHarnessId] ?? activeHarness.probe?.configOptions ?? []
  }, [state.harnessModels, activeHarnessId, activeHarness.probe?.configOptions])

  // Lazily fetch models when popover opens for an external harness.
  useEffect(() => {
    if (
      open &&
      effectiveConfig.mode === 'single' &&
      activeHarnessId !== 'dsh-native' &&
      state.harnessModels[activeHarnessId] === undefined &&
      state.harnessModelsLoading[activeHarnessId] !== true
    ) {
      void store.loadHarnessModels(activeHarnessId, false)
    }
  }, [
    open,
    effectiveConfig.mode,
    activeHarnessId,
    state.harnessModels,
    state.harnessModelsLoading,
    store,
  ])

  const computePosition = useCallback(() => {
    const anchor = triggerRef.current
    if (anchor === null || typeof window === 'undefined') return
    const rect = anchor.getBoundingClientRect()
    // Walk up to find the enclosing composer card (containing the textarea/contenteditable)
    // so the popover always clears the entire composer card and never covers the editor.
    let cardTop = rect.top
    let cursor: HTMLElement | null = anchor.parentElement
    for (let depth = 0; depth < 8 && cursor !== null; depth += 1) {
      if (
        cursor.querySelector('textarea, [contenteditable="true"]') !== null ||
        cursor.hasAttribute('data-composer-seat')
      ) {
        const cardRect = cursor.getBoundingClientRect()
        if (cardRect.height > 0 && cardRect.top < cardTop) {
          cardTop = cardRect.top
        }
        break
      }
      cursor = cursor.parentElement
    }

    const viewportW = window.innerWidth || 1024
    const viewportH = window.innerHeight || 768
    const width = Math.min(440, Math.max(300, viewportW - 24))
    const left = Math.max(12, Math.min(rect.left, viewportW - width - 12))
    const spaceAbove = cardTop - 16
    const spaceBelow = viewportH - rect.bottom - 16
    const capHeight = Math.min(480, Math.max(240, viewportH - 120))
    const openUp = spaceAbove >= 220 || spaceAbove >= spaceBelow

    if (openUp) {
      setPopoverStyle({
        position: 'fixed',
        left,
        bottom: Math.max(12, viewportH - cardTop + 8),
        width,
        maxHeight: Math.max(220, Math.min(capHeight, spaceAbove)),
      })
    } else {
      setPopoverStyle({
        position: 'fixed',
        left,
        top: Math.max(12, rect.bottom + 8),
        width,
        maxHeight: Math.max(220, Math.min(capHeight, spaceBelow)),
      })
    }
  }, [])

  useEffect(() => {
    if (!open) return
    computePosition()

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
      }
    }
    const handlePointerDown = (event: PointerEvent | MouseEvent): void => {
      const target = event.target as Node | null
      if (target === null) return
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return
      }
      setOpen(false)
    }

    window.addEventListener('resize', computePosition)
    window.addEventListener('scroll', computePosition, true)
    document.addEventListener('keydown', handleKeyDown)
    document.addEventListener('pointerdown', handlePointerDown)
    return () => {
      window.removeEventListener('resize', computePosition)
      window.removeEventListener('scroll', computePosition, true)
      document.removeEventListener('keydown', handleKeyDown)
      document.removeEventListener('pointerdown', handlePointerDown)
    }
  }, [open, computePosition])

  const commitConfig = useCallback(
    (next: SessionEngineConfig): void => {
      void store.setSessionConfig(sessionId, {
        ...next,
        updatedAt: Date.now(),
      })
    },
    [store, sessionId],
  )

  const handleModeSwitch = (nextMode: SessionEngineMode): void => {
    if (nextMode === effectiveConfig.mode) return
    if (nextMode === 'single') {
      commitConfig({
        ...effectiveConfig,
        mode: 'single',
        harnessId: effectiveConfig.harnessId ?? 'dsh-native',
      })
      return
    }
    const existingParticipants = effectiveConfig.participants ?? []
    const seededParticipants: readonly TeamParticipantConfig[] =
      existingParticipants.length > 0
        ? existingParticipants
        : (() => {
            const firstExternal = enabledHarnesses.find((h) => h.config.id !== 'dsh-native')
            const chosen = firstExternal ?? enabledHarnesses[0] ?? DEFAULT_NATIVE_HARNESS
            return [
              {
                id: `p-${chosen.config.id}`,
                harnessId: chosen.config.id,
                roleName: defaultRoleForHarness(chosen.config.id),
                count: 1,
                permissionPolicy: chosen.config.defaultPermissionPolicy,
                worktreePolicy: chosen.config.defaultWorktreePolicy,
              },
            ]
          })()
    commitConfig({
      ...effectiveConfig,
      mode: 'super-agent',
      coordinatorHarnessId: effectiveConfig.coordinatorHarnessId ?? 'dsh-native',
      participants: seededParticipants,
    })
  }

  const handleSelectSingleHarness = (summary: HarnessSummary): void => {
    const isNative = summary.config.id === 'dsh-native'
    commitConfig({
      ...effectiveConfig,
      mode: 'single',
      harnessId: summary.config.id,
      ...(summary.config.defaultModel === undefined ? { modelId: undefined } : { modelId: summary.config.defaultModel }),
      ...(summary.config.defaultEffort === undefined ? { effortId: undefined } : { effortId: summary.config.defaultEffort }),
      ...(summary.config.defaultMode === undefined ? { modeId: undefined } : { modeId: summary.config.defaultMode }),
      permissionPolicy: summary.config.defaultPermissionPolicy,
    })
    if (!isNative && state.harnessModels[summary.config.id] === undefined) {
      void store.loadHarnessModels(summary.config.id, false)
    }
  }

  const handleApplyTeamPreset = (presetId: string): void => {
    if (presetId === '') {
      commitConfig({ ...effectiveConfig, mode: 'super-agent', teamPresetId: undefined })
      return
    }
    const preset = state.teamPresets.find((p) => p.id === presetId)
    if (preset === undefined) return
    commitConfig({
      ...effectiveConfig,
      mode: 'super-agent',
      teamPresetId: preset.id,
      coordinatorHarnessId: preset.coordinatorHarnessId,
      ...(preset.coordinatorModel === undefined ? {} : { coordinatorModelId: preset.coordinatorModel }),
      participants: preset.participants.map((p) => ({ ...p })),
    })
  }

  const currentParticipants = effectiveConfig.participants ?? []

  const handleToggleParticipant = (summary: HarnessSummary, checked: boolean): void => {
    if (checked) {
      if (currentParticipants.some((p) => p.harnessId === summary.config.id)) return
      const next: TeamParticipantConfig = {
        id: `p-${summary.config.id}`,
        harnessId: summary.config.id,
        roleName: defaultRoleForHarness(summary.config.id),
        count: 1,
        permissionPolicy: summary.config.defaultPermissionPolicy,
        worktreePolicy: summary.config.defaultWorktreePolicy,
      }
      commitConfig({
        ...effectiveConfig,
        mode: 'super-agent',
        teamPresetId: undefined,
        coordinatorHarnessId: effectiveConfig.coordinatorHarnessId ?? 'dsh-native',
        participants: [...currentParticipants, next],
      })
    } else {
      commitConfig({
        ...effectiveConfig,
        mode: 'super-agent',
        teamPresetId: undefined,
        participants: currentParticipants.filter((p) => p.harnessId !== summary.config.id),
      })
    }
  }

  const handleUpdateParticipant = (
    harnessId: string,
    patch: Partial<TeamParticipantConfig>,
  ): void => {
    commitConfig({
      ...effectiveConfig,
      mode: 'super-agent',
      teamPresetId: undefined,
      participants: currentParticipants.map((p) =>
        p.harnessId === harnessId ? { ...p, ...patch } : p,
      ),
    })
  }

  const totalWorkers = currentParticipants.reduce((sum, p) => sum + Math.max(1, p.count), 0)
  const isSuperAgent = effectiveConfig.mode === 'super-agent'
  const isExternalSingle = !isSuperAgent && activeHarnessId !== 'dsh-native'
  const pillActive = isSuperAgent || isExternalSingle

  const pillLabel = isSuperAgent
    ? t('composer.superAgentPill', { count: totalWorkers })
    : shortHarnessLabel(activeHarness, activeHarnessId)

  const pillDotState: StateDotState = isSuperAgent
    ? totalWorkers > 0
      ? 'ongoing'
      : 'warning'
    : statusToDot(activeHarness.status)

  const modelOption = findConfigOption(activeOptions, 'model')
  const effortOption = findConfigOption(activeOptions, 'thought_level')
  const modeOption = findConfigOption(activeOptions, 'mode')
  const modelsLoading = state.harnessModelsLoading[activeHarnessId] === true
  const activeIsAcp = isAcpTransport(activeHarness.config.transport)
  const activeSafetyNote = resolveSafetyNote(activeHarness, t)

  const popoverNode = open ? (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="Session execution engine selector"
      data-swarm-harness-popover={placement}
      className="dsh-swarm-popover"
      style={popoverStyle}
    >
      <div className="dsh-swarm-popover__header">
        <SegmentedControl
          id={`dsh-swarm-seat-mode-${placement}`}
          label="Execution mode"
          value={effectiveConfig.mode}
          options={[
            { value: 'single', label: t('composer.mode.single') },
            { value: 'super-agent', label: t('composer.mode.superAgent') },
          ]}
          onChange={handleModeSwitch}
        />
      </div>

      <div className="dsh-swarm-popover__body">
        {effectiveConfig.mode === 'single' ? (
          <>
            <div className="dsh-swarm-popover__section">
              <div className="dsh-swarm-popover__section-label">{t('composer.activeHarness')}</div>
              <div
                className="dsh-swarm-popover__list"
                role="radiogroup"
                aria-label="Select harness for this session"
              >
                {enabledHarnesses.map((summary) => {
                  const selected = summary.config.id === activeHarnessId
                  const version =
                    summary.probe?.agentVersion ??
                    summary.probe?.version ??
                    summary.detectedVersion
                  return (
                    <button
                      key={summary.config.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-swarm-harness-option={summary.config.id}
                      className={
                        selected
                          ? 'dsh-swarm-popover__item dsh-swarm-popover__item--active'
                          : 'dsh-swarm-popover__item'
                      }
                      onClick={() => {
                        handleSelectSingleHarness(summary)
                      }}
                    >
                      <div className="dsh-swarm-popover__item-main">
                        <StateDot state={statusToDot(summary.status)} />
                        <div className="dsh-swarm-popover__item-text">
                          <span className="dsh-swarm-popover__item-name">
                            {summary.config.name}
                          </span>
                          <span className="dsh-swarm-popover__item-meta">
                            <span>{summary.config.transport}</span>
                            {version !== undefined && <span>· {version}</span>}
                          </span>
                        </div>
                      </div>
                      <div className="dsh-swarm-popover__item-right">
                        {summary.status === 'unauthenticated' && (
                          <Tag tone="warning">{t('harness.status.authShort')}</Tag>
                        )}
                        {summary.status === 'missing' && (
                          <Tag tone="neutral">{t('harness.status.missingShort')}</Tag>
                        )}
                        {selected && (
                          <span className="dsh-swarm-popover__check" aria-hidden="true">
                            ✓
                          </span>
                        )}
                      </div>
                    </button>
                  )
                })}
              </div>
            </div>

            {activeHarnessId === 'dsh-native' ? (
              <div className="dsh-swarm-popover__note">
                {t('composer.nativeNote')}
              </div>
            ) : (
              <div className="dsh-swarm-popover__section">
                <div className="dsh-swarm-popover__section-row">
                  <span className="dsh-swarm-popover__section-label">{t('composer.sessionOverrides')}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={modelsLoading}
                    onClick={() => {
                      void store.loadHarnessModels(activeHarnessId, true)
                    }}
                  >
                    {modelsLoading ? t('common.refreshing') : t('composer.refreshModels')}
                  </Button>
                </div>

                <div className="dsh-swarm-popover__grid">
                  <label className="dsh-swarm-field">
                    <span className="dsh-swarm-label">{t('composer.model')}</span>
                    {modelOption !== undefined && modelOption.options.length > 0 ? (
                      <select
                        aria-label="Session model override"
                        className="dsh-swarm-select"
                        value={effectiveConfig.modelId ?? ''}
                        onChange={(event) => {
                          commitConfig({
                            ...effectiveConfig,
                            mode: 'single',
                            harnessId: activeHarnessId,
                            modelId: event.target.value === '' ? undefined : event.target.value,
                          })
                        }}
                      >
                        <option value="">
                          {t('composer.defaultOption', {
                            value: formatModelDisplayLabel(
                              activeHarness.config.defaultModel ?? modelOption.currentValue ?? 'auto',
                            ),
                          })}
                        </option>
                        {modelOption.options.map((opt) => (
                          <option key={opt.value} value={opt.value} title={opt.value}>
                            {formatModelDisplayLabel(opt.name || opt.value)}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        aria-label="Session model override"
                        className="dsh-swarm-input dsh-swarm-input--mono"
                        placeholder={activeHarness.config.defaultModel ?? t('composer.harnessDefaultPlaceholder')}
                        value={effectiveConfig.modelId ?? ''}
                        onChange={(event) => {
                          commitConfig({
                            ...effectiveConfig,
                            mode: 'single',
                            harnessId: activeHarnessId,
                            modelId: event.target.value.trim() === '' ? undefined : event.target.value.trim(),
                          })
                        }}
                      />
                    )}
                  </label>

                  {effortOption !== undefined && effortOption.options.length > 0 && (
                    <label className="dsh-swarm-field">
                      <span className="dsh-swarm-label">
                        {activeHarness.config.transport === 'pi-rpc'
                          ? t('composer.thinkingLevel')
                          : t('composer.thinkingEffort')}
                      </span>
                      <select
                        aria-label="Session thinking effort"
                        className="dsh-swarm-select"
                        value={effectiveConfig.effortId ?? ''}
                        onChange={(event) => {
                          commitConfig({
                            ...effectiveConfig,
                            mode: 'single',
                            harnessId: activeHarnessId,
                            effortId: event.target.value === '' ? undefined : event.target.value,
                          })
                        }}
                      >
                        <option value="">
                          {t('composer.defaultOption', {
                            value: activeHarness.config.defaultEffort ?? effortOption.currentValue ?? 'auto',
                          })}
                        </option>
                        {effortOption.options.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.name || opt.value}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                  {activeIsAcp && modeOption !== undefined && modeOption.options.length > 0 && (
                    <label className="dsh-swarm-field">
                      <span className="dsh-swarm-label">{t('composer.harnessMode')}</span>
                      <select
                        aria-label="Session harness mode"
                        className="dsh-swarm-select"
                        value={effectiveConfig.modeId ?? ''}
                        onChange={(event) => {
                          commitConfig({
                            ...effectiveConfig,
                            mode: 'single',
                            harnessId: activeHarnessId,
                            modeId: event.target.value === '' ? undefined : event.target.value,
                          })
                        }}
                      >
                        <option value="">
                          {t('composer.defaultOption', {
                            value: activeHarness.config.defaultMode ?? modeOption.currentValue ?? 'auto',
                          })}
                        </option>
                        {modeOption.options.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.name || opt.value}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                  {activeIsAcp && (
                    <label className="dsh-swarm-field">
                      <span className="dsh-swarm-label">{t('composer.acpCallback')}</span>
                      <select
                        aria-label="ACP approval callback policy"
                        className="dsh-swarm-select"
                        value={
                          effectiveConfig.permissionPolicy ??
                          activeHarness.config.defaultPermissionPolicy
                        }
                        onChange={(event) => {
                          commitConfig({
                            ...effectiveConfig,
                            mode: 'single',
                            harnessId: activeHarnessId,
                            permissionPolicy: event.target.value as PermissionPolicy,
                          })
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
                </div>

                {!activeIsAcp && activeSafetyNote !== undefined && (
                  <div className="dsh-swarm-popover__note" data-swarm-composer-safety-note="">
                    {activeSafetyNote}
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            <div className="dsh-swarm-popover__section">
              <div className="dsh-swarm-popover__grid">
                <label className="dsh-swarm-field">
                  <span className="dsh-swarm-label">{t('composer.teamPreset')}</span>
                  <select
                    aria-label="Apply team preset"
                    className="dsh-swarm-select"
                    value={effectiveConfig.teamPresetId ?? ''}
                    onChange={(event) => {
                      handleApplyTeamPreset(event.target.value)
                    }}
                  >
                    <option value="">{t('composer.customTeam')}</option>
                    {state.teamPresets.map((preset) => (
                      <option key={preset.id} value={preset.id}>
                        {preset.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="dsh-swarm-field">
                  <span className="dsh-swarm-label">{t('composer.coordinatorLead')}</span>
                  <select
                    aria-label="Swarm coordinator harness"
                    className="dsh-swarm-select"
                    value={effectiveConfig.coordinatorHarnessId ?? 'dsh-native'}
                    onChange={(event) => {
                      commitConfig({
                        ...effectiveConfig,
                        mode: 'super-agent',
                        teamPresetId: undefined,
                        coordinatorHarnessId: event.target.value,
                      })
                    }}
                  >
                    {enabledHarnesses.map((summary) => (
                      <option key={summary.config.id} value={summary.config.id}>
                        {summary.config.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </div>

            <div className="dsh-swarm-popover__section">
              <div className="dsh-swarm-popover__section-row">
                <span className="dsh-swarm-popover__section-label">
                  {t('composer.participatingHarnesses')}
                </span>
                <Tag tone={totalWorkers > 0 ? 'info' : 'warning'}>
                  {t('composer.workerCount', { count: totalWorkers })}
                </Tag>
              </div>

              <div className="dsh-swarm-popover__checklist">
                {enabledHarnesses.map((summary) => {
                  const participant = currentParticipants.find(
                    (p) => p.harnessId === summary.config.id,
                  )
                  const checked = participant !== undefined
                  return (
                    <div
                      key={summary.config.id}
                      className={
                        checked
                          ? 'dsh-swarm-popover__participant dsh-swarm-popover__participant--checked'
                          : 'dsh-swarm-popover__participant'
                      }
                    >
                      <div className="dsh-swarm-popover__participant-top">
                        <Checkbox
                          checked={checked}
                          label={summary.config.name}
                          onChange={(nextChecked) => {
                            handleToggleParticipant(summary, nextChecked)
                          }}
                        />
                        <StateDot state={statusToDot(summary.status)} />
                      </div>

                      {checked && (
                        <div className="dsh-swarm-popover__participant-controls">
                          <div className="dsh-swarm-popover__participant-row-top">
                            <input
                              aria-label={`Role for ${summary.config.name}`}
                              className="dsh-swarm-input dsh-swarm-input--compact"
                              placeholder="worker role"
                              value={participant.roleName}
                              onChange={(event) => {
                                handleUpdateParticipant(summary.config.id, {
                                  roleName: event.target.value,
                                })
                              }}
                            />
                            <select
                              aria-label={`Count for ${summary.config.name}`}
                              className="dsh-swarm-select dsh-swarm-select--compact"
                              value={participant.count}
                              onChange={(event) => {
                                handleUpdateParticipant(summary.config.id, {
                                  count: Number(event.target.value) || 1,
                                })
                              }}
                            >
                              {[1, 2, 3, 4].map((n) => (
                                <option key={n} value={n}>
                                  ×{n}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="dsh-swarm-popover__participant-row-bottom">
                            {isAcpTransport(summary.config.transport) ? (
                              <select
                                aria-label={`ACP approval callback for ${summary.config.name}`}
                                className="dsh-swarm-select dsh-swarm-select--compact"
                                value={
                                  participant.permissionPolicy ??
                                  summary.config.defaultPermissionPolicy
                                }
                                onChange={(event) => {
                                  handleUpdateParticipant(summary.config.id, {
                                    permissionPolicy: event.target.value as PermissionPolicy,
                                  })
                                }}
                              >
                                {acpApprovalOptions.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <div className="dsh-swarm-popover__approval-badge">
                                <Tag tone="quiet">
                                  {summary.config.transport === 'dsh-native'
                                    ? t('badge.dshNative')
                                    : t('badge.cliArgs')}
                                </Tag>
                              </div>
                            )}
                            <select
                              aria-label={`Worktree for ${summary.config.name}`}
                              className="dsh-swarm-select dsh-swarm-select--compact"
                              value={
                                participant.worktreePolicy ??
                                summary.config.defaultWorktreePolicy
                              }
                              onChange={(event) => {
                                handleUpdateParticipant(summary.config.id, {
                                  worktreePolicy: event.target.value as WorktreePolicy,
                                })
                              }}
                            >
                              {worktreeOptions.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          </>
        )}
      </div>

      <div className="dsh-swarm-popover__footer">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            setOpen(false)
            onOpenSettings(effectiveConfig.mode === 'super-agent' ? 'presets' : 'harnesses')
          }}
        >
          {effectiveConfig.mode === 'super-agent'
            ? t('composer.managePresets')
            : t('composer.manageHarnesses')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setOpen(false)
          }}
        >
          {t('common.done')}
        </Button>
      </div>
    </div>
  ) : null

  return (
    <span className="dsh-swarm-seat" data-swarm-seat={placement}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Execution engine: ${pillLabel}`}
        title={isSuperAgent ? `Super-Agent Swarm (${totalWorkers} workers)` : activeHarness.config.name}
        data-swarm-seat-trigger={placement}
        className={
          pillActive
            ? 'dsh-swarm-seat__trigger dsh-swarm-seat__trigger--active'
            : 'dsh-swarm-seat__trigger'
        }
        onClick={() => {
          setOpen((prev) => !prev)
        }}
      >
        <StateDot state={pillDotState} size={6} />
        <span className="dsh-swarm-seat__label">{pillLabel}</span>
        <ChevronDownIcon />
      </button>
      {popoverNode !== null &&
        typeof document !== 'undefined' &&
        document.body !== null &&
        createPortal(popoverNode, document.body)}
    </span>
  )
}
