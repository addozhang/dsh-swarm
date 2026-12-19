/**
 * ACP Registry browser modal (`src/client/views/AcpRegistryModal.tsx`).
 *
 * ZERO DSH imports — consumes only `../dsh-bridge/atoms.tsx` and
 * frozen types from `../../core/harness/types.ts`.
 */

import { useEffect, useMemo, useState } from 'react'
import type { AcpRegistryAgent, HarnessSummary } from '../../core/harness/types.ts'
import type { AcpRegistryState } from '../store.ts'
import { Button, Modal, Tag } from '../dsh-bridge/atoms.tsx'
import { useI18n } from '../i18n/context.tsx'

export interface AcpRegistryModalProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly registry: AcpRegistryState
  readonly existingHarnesses: readonly HarnessSummary[]
  readonly importingAgentId: string | null
  readonly onFetch: (refresh?: boolean) => Promise<void>
  readonly onImport: (agentId: string, probe?: boolean) => Promise<unknown>
}

export function AcpRegistryModal({
  open,
  onClose,
  registry,
  existingHarnesses,
  importingAgentId,
  onFetch,
  onImport,
}: AcpRegistryModalProps) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')

  useEffect(() => {
    if (open && !registry.loading && registry.agents.length === 0 && registry.error === undefined) {
      void onFetch(false)
    }
  }, [open, registry.loading, registry.agents.length, registry.error, onFetch])

  const existingIds = useMemo(() => {
    const ids = new Set<string>()
    for (const h of existingHarnesses) {
      ids.add(h.config.id)
      if (h.config.presetId !== undefined) ids.add(h.config.presetId)
    }
    return ids
  }, [existingHarnesses])

  const filtered = useMemo<readonly AcpRegistryAgent[]>(() => {
    const trimmed = query.trim().toLowerCase()
    if (trimmed === '') return registry.agents
    return registry.agents.filter((agent) => {
      const hay = [agent.id, agent.name, agent.description ?? '', agent.command ?? ''].join(' ').toLowerCase()
      return hay.includes(trimmed)
    })
  }, [registry.agents, query])

  const handleImport = async (agentId: string): Promise<void> => {
    const res = await onImport(agentId, true)
    if (res !== undefined) onClose()
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('registry.title')}
      closeLabel={t('registry.close')}
      description={t('registry.description')}
      footer={
        <>
          <Button
            variant="outline"
            size="sm"
            disabled={registry.loading}
            onClick={() => {
              void onFetch(true)
            }}
          >
            {registry.loading ? t('common.refreshing') : t('registry.refresh')}
          </Button>
          <Button variant="ghost" size="sm" onClick={onClose}>
            {t('common.close')}
          </Button>
        </>
      }
    >
      <div className="dsh-swarm-field">
        <input
          type="search"
          className="dsh-swarm-input"
          placeholder={t('registry.searchPlaceholder')}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
          }}
        />
      </div>

      {registry.error !== undefined && (
        <div className="dsh-swarm-alert" role="alert" style={{ marginTop: 10 }}>
          <span>{t('registry.loadError', { error: registry.error })}</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void onFetch(true)
            }}
          >
            {t('common.retry')}
          </Button>
        </div>
      )}

      {registry.loading && registry.agents.length === 0 ? (
        <div className="dsh-swarm-empty">{t('registry.fetching')}</div>
      ) : filtered.length === 0 ? (
        <div className="dsh-swarm-empty">
          {registry.agents.length === 0 ? t('registry.empty') : t('registry.noMatch', { query })}
        </div>
      ) : (
        <div className="dsh-swarm-registry-list">
          {filtered.map((agent) => {
            const imported = existingIds.has(agent.id)
            const busy = importingAgentId === agent.id
            const cmdLine =
              agent.command !== undefined
                ? [agent.command, ...(agent.args ?? [])].join(' ')
                : undefined
            return (
              <div key={agent.id} className="dsh-swarm-registry-card">
                <div className="dsh-swarm-registry-card__info">
                  <div className="dsh-swarm-detail__title-row">
                    <strong>{agent.name}</strong>
                    <Tag tone="neutral">{agent.transport}</Tag>
                    {agent.version !== undefined && <Tag tone="quiet">v{agent.version}</Tag>}
                    {imported && <Tag tone="success">{t('registry.imported')}</Tag>}
                  </div>
                  {agent.description !== undefined && (
                    <span className="dsh-swarm-hint">{agent.description}</span>
                  )}
                  {cmdLine !== undefined && (
                    <span className="dsh-swarm-detail__path">{cmdLine}</span>
                  )}
                </div>
                <div className="dsh-swarm-registry-card__action">
                  <Button
                    variant={imported ? 'outline' : 'primary'}
                    size="sm"
                    disabled={importingAgentId !== null}
                    onClick={() => {
                      void handleImport(agent.id)
                    }}
                  >
                    {busy ? t('registry.importing') : imported ? t('registry.reimport') : t('registry.import')}
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </Modal>
  )
}
