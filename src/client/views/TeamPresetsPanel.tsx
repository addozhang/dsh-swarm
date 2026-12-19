/**
 * Reusable Swarm Team Presets editor (`src/client/views/TeamPresetsPanel.tsx`).
 *
 * Lets users create, edit, and delete Swarm Team Presets (Coordinator harness +
 * participant checklist with roles, count, model/effort, permission, and worktree).
 * ZERO DSH imports.
 */

import { useMemo, useState } from 'react'
import type {
  HarnessSummary,
  PermissionPolicy,
  TeamParticipantConfig,
  TeamPreset,
  TeamPresetInput,
  WorktreePolicy,
} from '../../core/harness/types.ts'
import { Button, Tag } from '../dsh-bridge/atoms.tsx'
import { useI18n } from '../i18n/context.tsx'
import { isAcpTransport } from './format.ts'

export interface TeamPresetsPanelProps {
  readonly presets: readonly TeamPreset[]
  readonly harnesses: readonly HarnessSummary[]
  readonly saving: boolean
  readonly onSave: (preset: TeamPresetInput) => Promise<TeamPreset | undefined>
  readonly onDelete: (id: string) => Promise<boolean>
}

interface PresetDraft {
  readonly id: string
  readonly isNew: boolean
  readonly name: string
  readonly description: string
  readonly coordinatorHarnessId: string
  readonly coordinatorModel: string
  readonly participants: readonly TeamParticipantConfig[]
}

function slugId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}`
}

function emptyDraft(harnesses: readonly HarnessSummary[]): PresetDraft {
  const defaultCoord = harnesses.find((h) => h.config.id === 'dsh-native')?.config.id ?? harnesses[0]?.config.id ?? ''
  const firstWorker = harnesses.find((h) => h.config.id !== defaultCoord)?.config.id ?? defaultCoord
  return {
    id: slugId('team'),
    isNew: true,
    name: '',
    description: '',
    coordinatorHarnessId: defaultCoord,
    coordinatorModel: '',
    participants:
      firstWorker === ''
        ? []
        : [
            {
              id: slugId('worker'),
              harnessId: firstWorker,
              roleName: 'worker',
              count: 1,
              permissionPolicy: 'auto-safe',
              worktreePolicy: 'share',
            },
          ],
  }
}

function draftFromPreset(preset: TeamPreset): PresetDraft {
  return {
    id: preset.id,
    isNew: false,
    name: preset.name,
    description: preset.description ?? '',
    coordinatorHarnessId: preset.coordinatorHarnessId,
    coordinatorModel: preset.coordinatorModel ?? '',
    participants: preset.participants.map((p) => ({ ...p })),
  }
}

const WORKTREE_POLICIES: readonly WorktreePolicy[] = ['inherit', 'share', 'branch']

export function TeamPresetsPanel({
  presets,
  harnesses,
  saving,
  onSave,
  onDelete,
}: TeamPresetsPanelProps) {
  const { t } = useI18n()
  const [draft, setDraft] = useState<PresetDraft | null>(null)
  const [validationError, setValidationError] = useState<string | null>(null)

  const acpApprovalOptions = useMemo<ReadonlyArray<{ value: PermissionPolicy; label: string }>>(
    () => [
      { value: 'ask', label: t('policy.ask') },
      { value: 'auto-safe', label: t('policy.autoSafe') },
      { value: 'auto-edit', label: t('policy.autoEdit') },
      { value: 'yolo', label: t('policy.yolo') },
    ],
    [t],
  )

  const harnessById = useMemo(() => {
    const map = new Map<string, HarnessSummary>()
    for (const h of harnesses) map.set(h.config.id, h)
    return map
  }, [harnesses])

  const harnessNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const h of harnesses) map.set(h.config.id, h.config.name)
    return map
  }, [harnesses])

  const harnessIds = useMemo(() => new Set(harnesses.map((h) => h.config.id)), [harnesses])

  const validateDraft = (candidate: PresetDraft): string | null => {
    if (harnesses.length === 0) {
      return t('presets.validation.noHarnesses')
    }
    if (candidate.name.trim() === '') {
      return t('presets.validation.nameRequired')
    }
    if (!harnessIds.has(candidate.coordinatorHarnessId)) {
      return t('presets.validation.invalidCoordinator')
    }
    if (candidate.participants.length === 0) {
      return t('presets.validation.noParticipants')
    }
    for (let i = 0; i < candidate.participants.length; i += 1) {
      const p = candidate.participants[i]
      if (p === undefined) continue
      if (!harnessIds.has(p.harnessId)) {
        return t('presets.validation.invalidParticipantHarness', { index: i + 1 })
      }
      if (p.roleName.trim() === '') {
        return t('presets.validation.roleRequired', { index: i + 1 })
      }
    }
    return null
  }

  const updateDraftState = (next: PresetDraft | null): void => {
    setDraft(next)
    setValidationError(null)
  }

  const updateParticipant = (index: number, patch: Partial<TeamParticipantConfig>): void => {
    if (draft === null) return
    const next = draft.participants.map((item, i) => (i === index ? { ...item, ...patch } : item))
    updateDraftState({ ...draft, participants: next })
  }

  const addParticipant = (): void => {
    if (draft === null) return
    const fallbackHarness = harnesses[0]?.config.id ?? ''
    const next: TeamParticipantConfig = {
      id: slugId('role'),
      harnessId: fallbackHarness,
      roleName: `agent-${draft.participants.length + 1}`,
      count: 1,
      permissionPolicy: 'auto-safe',
      worktreePolicy: 'share',
    }
    updateDraftState({ ...draft, participants: [...draft.participants, next] })
  }

  const removeParticipant = (index: number): void => {
    if (draft === null) return
    updateDraftState({ ...draft, participants: draft.participants.filter((_, i) => i !== index) })
  }

  const handleSubmit = async (): Promise<void> => {
    if (draft === null) return
    const issue = validateDraft(draft)
    if (issue !== null) {
      setValidationError(issue)
      return
    }
    const name = draft.name.trim()
    const payload: TeamPresetInput = {
      id: draft.id.trim() || slugId('team'),
      name,
      ...(draft.description.trim() === '' ? {} : { description: draft.description.trim() }),
      coordinatorHarnessId: draft.coordinatorHarnessId,
      ...(draft.coordinatorModel.trim() === '' ? {} : { coordinatorModel: draft.coordinatorModel.trim() }),
      participants: draft.participants.map((p) => ({
        ...p,
        roleName: p.roleName.trim() || 'worker',
        count: Math.max(1, Math.min(8, Math.floor(p.count || 1))),
      })),
    }
    const saved = await onSave(payload)
    if (saved !== undefined) updateDraftState(null)
  }

  const currentIssue = draft === null ? null : validateDraft(draft)

  return (
    <div className="dsh-swarm-detail">
      <div className="dsh-swarm-detail__header">
        <div className="dsh-swarm-header__titles">
          <h3 className="dsh-swarm-detail__title">{t('presets.title')}</h3>
          <p className="dsh-swarm-subtitle">{t('presets.subtitle')}</p>
        </div>
        {draft === null && (
          <Button
            variant="primary"
            size="sm"
            disabled={harnesses.length === 0}
            title={harnesses.length === 0 ? t('presets.noHarnesses') : undefined}
            onClick={() => {
              updateDraftState(emptyDraft(harnesses))
            }}
          >
            {t('presets.new')}
          </Button>
        )}
      </div>

      {harnesses.length === 0 && (
        <div className="dsh-swarm-validation" role="status">
          {t('presets.noHarnesses')}
        </div>
      )}

      {draft !== null ? (
        <div className="dsh-swarm-section">
          <div className="dsh-swarm-grid">
            <label className="dsh-swarm-field">
              <span className="dsh-swarm-label">{t('presets.name')}</span>
              <input
                className="dsh-swarm-input"
                placeholder={t('presets.namePlaceholder')}
                value={draft.name}
                onChange={(event) => {
                  updateDraftState({ ...draft, name: event.target.value })
                }}
              />
            </label>
            <label className="dsh-swarm-field">
              <span className="dsh-swarm-label">{t('presets.coordinator')}</span>
              <select
                className="dsh-swarm-select"
                value={draft.coordinatorHarnessId}
                disabled={harnesses.length === 0}
                onChange={(event) => {
                  updateDraftState({ ...draft, coordinatorHarnessId: event.target.value })
                }}
              >
                {harnesses.length === 0 && <option value="">-</option>}
                {harnesses.map((h) => (
                  <option key={h.config.id} value={h.config.id}>
                    {h.config.name} ({h.config.transport})
                  </option>
                ))}
              </select>
            </label>
            <label className="dsh-swarm-field dsh-swarm-field--full">
              <span className="dsh-swarm-label">{t('presets.description')}</span>
              <input
                className="dsh-swarm-input"
                placeholder={t('presets.descriptionPlaceholder')}
                value={draft.description}
                onChange={(event) => {
                  updateDraftState({ ...draft, description: event.target.value })
                }}
              />
            </label>
          </div>

          <div className="dsh-swarm-section">
            <div className="dsh-swarm-header">
              <h4 className="dsh-swarm-section__title">
                {t('presets.participants', { count: draft.participants.length })}
              </h4>
              <Button variant="outline" size="sm" disabled={harnesses.length === 0} onClick={addParticipant}>
                {t('presets.addParticipant')}
              </Button>
            </div>
            {draft.participants.map((participant, idx) => (
              <div key={participant.id} className="dsh-swarm-preset-card">
                <div className="dsh-swarm-participant-header">
                  <span className="dsh-swarm-label">
                    {t('presets.participantIndex', { index: idx + 1 })}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      removeParticipant(idx)
                    }}
                  >
                    {t('common.remove')}
                  </Button>
                </div>
                <div className="dsh-swarm-participant-row">
                  <label className="dsh-swarm-field">
                    <span className="dsh-swarm-label">{t('presets.harness')}</span>
                    <select
                      aria-label="Participant harness"
                      className="dsh-swarm-select"
                      value={participant.harnessId}
                      disabled={harnesses.length === 0}
                      onChange={(event) => {
                        updateParticipant(idx, { harnessId: event.target.value })
                      }}
                    >
                      {harnesses.length === 0 && <option value="">-</option>}
                      {harnesses.map((h) => (
                        <option key={h.config.id} value={h.config.id}>
                          {h.config.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="dsh-swarm-field">
                    <span className="dsh-swarm-label">{t('presets.roleName')}</span>
                    <input
                      aria-label="Role name"
                      className="dsh-swarm-input"
                      placeholder={t('presets.rolePlaceholder')}
                      value={participant.roleName}
                      onChange={(event) => {
                        updateParticipant(idx, { roleName: event.target.value })
                      }}
                    />
                  </label>
                  <label className="dsh-swarm-field">
                    <span className="dsh-swarm-label">{t('presets.count')}</span>
                    <input
                      aria-label="Count"
                      type="number"
                      min={1}
                      max={8}
                      className="dsh-swarm-input"
                      value={participant.count}
                      onChange={(event) => {
                        updateParticipant(idx, { count: Number(event.target.value) || 1 })
                      }}
                    />
                  </label>
                </div>
                <div className="dsh-swarm-grid">
                  <div className="dsh-swarm-field">
                    <span className="dsh-swarm-label">{t('presets.acpCallback')}</span>
                    {(() => {
                      const participantHarness = harnessById.get(participant.harnessId)
                      if (
                        participantHarness !== undefined &&
                        isAcpTransport(participantHarness.config.transport)
                      ) {
                        return (
                          <select
                            aria-label="Participant ACP approval callback"
                            className="dsh-swarm-select"
                            value={participant.permissionPolicy ?? 'auto-safe'}
                            onChange={(event) => {
                              updateParticipant(idx, {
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
                        )
                      }
                      const badgeText =
                        participantHarness?.config.transport === 'dsh-native'
                          ? t('badge.dshNative')
                          : t('badge.cliArgs')
                      return (
                        <div className="dsh-swarm-preset-badge">
                          <Tag tone="quiet">{badgeText}</Tag>
                        </div>
                      )
                    })()}
                  </div>
                  <label className="dsh-swarm-field">
                    <span className="dsh-swarm-label">{t('presets.worktree')}</span>
                    <select
                      className="dsh-swarm-select"
                      value={participant.worktreePolicy ?? 'share'}
                      onChange={(event) => {
                        updateParticipant(idx, { worktreePolicy: event.target.value as WorktreePolicy })
                      }}
                    >
                      {WORKTREE_POLICIES.map((w) => (
                        <option key={w} value={w}>
                          {t(`worktree.${w}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="dsh-swarm-field dsh-swarm-field--full">
                    <span className="dsh-swarm-label">{t('presets.rolePrompt')}</span>
                    <input
                      className="dsh-swarm-input"
                      placeholder={t('presets.rolePromptPlaceholder')}
                      value={participant.rolePrompt ?? ''}
                      onChange={(event) => {
                        updateParticipant(idx, {
                          rolePrompt: event.target.value === '' ? undefined : event.target.value,
                        })
                      }}
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>

          {(validationError !== null || currentIssue !== null) && (
            <div className="dsh-swarm-validation" role="status">
              {validationError ?? currentIssue}
            </div>
          )}

          <div className="dsh-swarm-footer">
            <Button
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => {
                updateDraftState(null)
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={saving || currentIssue !== null}
              title={currentIssue ?? undefined}
              onClick={() => {
                void handleSubmit()
              }}
            >
              {saving ? t('common.saving') : t('presets.save')}
            </Button>
          </div>
        </div>
      ) : presets.length === 0 ? (
        <div className="dsh-swarm-empty">{t('presets.empty')}</div>
      ) : (
        <div className="dsh-swarm-section">
          {presets.map((preset) => (
            <div key={preset.id} className="dsh-swarm-preset-card">
              <div className="dsh-swarm-header">
                <div className="dsh-swarm-header__titles">
                  <div className="dsh-swarm-detail__title-row">
                    <strong>{preset.name}</strong>
                    <Tag tone="info">
                      {t('presets.lead', {
                        name: harnessNames.get(preset.coordinatorHarnessId) ?? preset.coordinatorHarnessId,
                      })}
                    </Tag>
                  </div>
                  {preset.description !== undefined && (
                    <span className="dsh-swarm-hint">{preset.description}</span>
                  )}
                </div>
                <div className="dsh-swarm-footer__group">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setDraft(draftFromPreset(preset))
                    }}
                  >
                    {t('common.edit')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    onClick={() => {
                      void onDelete(preset.id)
                    }}
                  >
                    {t('common.delete')}
                  </Button>
                </div>
              </div>
              <div className="dsh-swarm-caps">
                {preset.participants.map((p) => (
                  <Tag key={p.id} tone="neutral">
                    {p.roleName} ×{p.count} · {harnessNames.get(p.harnessId) ?? p.harnessId}
                    {p.worktreePolicy !== undefined ? ` (${t(`worktree.${p.worktreePolicy}`)})` : ''}
                  </Tag>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
