/**
 * Shared pure formatting & capability-gating helpers for `dsh-swarm` UI views.
 *
 * ZERO DSH or Cordis imports.
 */

import type {
  HarnessSummary,
  HarnessTransport,
  PermissionPolicy,
} from '../../core/harness/types.ts'
import type { MessageKey } from '../i18n/messages.ts'

export function isAcpTransport(transport: HarnessTransport): boolean {
  return transport === 'acp-stdio' || transport === 'acp-http'
}

export function isSubprocessTransport(transport: HarnessTransport): boolean {
  return transport === 'acp-stdio' || transport === 'pi-rpc'
}

export const ACP_APPROVAL_OPTIONS: ReadonlyArray<{ value: PermissionPolicy; label: string }> = [
  { value: 'ask', label: 'Ask in DSH UI' },
  { value: 'auto-safe', label: 'Auto-safe' },
  { value: 'auto-edit', label: 'Auto-edit' },
  { value: 'yolo', label: 'Auto-all (Yolo)' },
]

export const TRANSPORT_LABELS: Readonly<Record<HarnessTransport, string>> = {
  'acp-stdio': 'acp-stdio (ACP over stdio)',
  'acp-http': 'acp-http (ACP over HTTP/SSE)',
  'pi-rpc': 'pi-rpc (Pi JSONL RPC)',
  'dsh-native': 'dsh-native (In-process DSH)',
}

const PROVIDER_PREFIX_RE = /^[a-z0-9][a-z0-9._-]{1,40}\//i

/**
 * Strip a leading `<provider>/` prefix (e.g. `github-copilot/Gemini 4 Neon` -> `Gemini 4 Neon`)
 * for compact display while keeping the full raw ID as the option value.
 */
export function formatModelDisplayLabel(label: string): string {
  const trimmed = label.trim()
  const match = PROVIDER_PREFIX_RE.exec(trimmed)
  if (match === null) return trimmed
  const remainder = trimmed.slice(match[0].length).trim()
  return remainder !== '' ? remainder : trimmed
}

/**
 * Resolve a localized safety/capability note for harnesses that do not use ACP
 * `session/request_permission` callbacks (`dsh-native`, `pi`, `omp-rpc`, etc.).
 */
export function resolveSafetyNote(
  summary: HarnessSummary | undefined,
  t?: (key: MessageKey) => string,
): string | undefined {
  const id = summary?.config.id
  const presetId = summary?.config.presetId
  const key = id ?? presetId
  if (summary?.config.transport === 'dsh-native' || key === 'dsh-native') {
    return t !== undefined
      ? t('safety.dshNative')
      : 'Models and tool permissions are managed natively by DSH (Settings > Models and the composer permission preset).'
  }
  if (key === 'pi') {
    return t !== undefined
      ? t('safety.pi')
      : 'Pi executes enabled tools without per-call approval prompts. Restrict tools with --tools / --exclude-tools CLI args or run inside an isolated workspace.'
  }
  if (key === 'omp-rpc') {
    return t !== undefined
      ? t('safety.ompRpc')
      : 'In RPC mode, control native approvals via --approval-mode=always-ask|write|yolo CLI arguments.'
  }
  if (summary?.safetyNote !== undefined && summary.safetyNote.trim() !== '') {
    return summary.safetyNote
  }
  if (summary?.config.transport === 'pi-rpc') {
    return t !== undefined
      ? t('safety.piRpcGeneric')
      : 'JSONL RPC harnesses manage tool approvals via their own CLI arguments rather than ACP approval callbacks.'
  }
  return undefined
}
