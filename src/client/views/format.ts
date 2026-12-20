/**
 * Shared pure formatting & capability-gating helpers for `dsh-swarm` UI views.
 *
 * ZERO DSH or Cordis imports.
 */

import type {
  HarnessSummary,
  HarnessTransport,
  PermissionPolicy,
  TokenUsage,
} from '../../core/harness/types.ts'
import type { MessageKey } from '../i18n/messages.ts'

export type TranslateFn = (
  key: MessageKey,
  params?: Readonly<Record<string, string | number>>,
) => string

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

function positiveNum(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * Format a non-negative token count concisely:
 *   < 1000       -> "842"
 *   < 1,000,000  -> "12.4K" (strips trailing ".0", e.g. "18K", "200K")
 *   >= 1,000,000 -> "1.2M"  (strips trailing ".0", e.g. "2M")
 */
export function formatTokenCount(n?: number): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0'
  if (n < 1000) return String(Math.round(n))
  if (n >= 999_950) {
    const millions = (n / 1_000_000).toFixed(1).replace(/\.0$/, '')
    return `${millions}M`
  }
  const thousands = (n / 1000).toFixed(1).replace(/\.0$/, '')
  return `${thousands}K`
}

/** Resolve total token count from `TokenUsage` if any real token counters are present. */
export function resolveEffectiveTotalTokens(usage?: TokenUsage): number | undefined {
  if (usage === undefined) return undefined
  const direct = positiveNum(usage.totalTokens)
  if (direct !== undefined) return direct
  const parts = [
    positiveNum(usage.inputTokens),
    positiveNum(usage.outputTokens),
    positiveNum(usage.thoughtTokens),
    positiveNum(usage.cachedReadTokens),
    positiveNum(usage.cachedWriteTokens),
  ].filter((v): v is number => v !== undefined)
  if (parts.length === 0) return undefined
  return parts.reduce((acc, v) => acc + v, 0)
}

/**
 * Compact badge label for `TokenUsage` (tokens only — never currency/cost).
 * Returns `null` when no real usage or context signal is reported so the UI never fabricates `0 tok`.
 */
export function formatTokenUsageSummary(
  usage?: TokenUsage,
  t?: TranslateFn,
): string | null {
  if (usage === undefined) return null
  const total = resolveEffectiveTotalTokens(usage)
  if (total !== undefined) {
    const count = formatTokenCount(total)
    return t !== undefined ? t('tokens.compact', { count }) : `${count} tok`
  }
  const ctxUsed = positiveNum(usage.contextUsed)
  if (ctxUsed !== undefined) {
    const used = formatTokenCount(ctxUsed)
    const ctxSize = positiveNum(usage.contextSize)
    if (ctxSize !== undefined) {
      const size = formatTokenCount(ctxSize)
      return t !== undefined
        ? t('tokens.contextPair', { used, size })
        : `ctx ${used}/${size}`
    }
    return t !== undefined ? t('tokens.contextOnly', { used }) : `ctx ${used}`
  }
  return null
}

/**
 * Detailed hover tooltip / inspector breakdown (`In / Out / Cached / Thought / Context`).
 * Tokens only — never includes currency or cost fields.
 */
export function formatTokenUsageTooltip(
  usage?: TokenUsage,
  t?: TranslateFn,
): string | undefined {
  if (usage === undefined) return undefined
  const parts: string[] = []
  const input = positiveNum(usage.inputTokens)
  if (input !== undefined) {
    const count = formatTokenCount(input)
    parts.push(t !== undefined ? t('tokens.breakdown.in', { count }) : `In: ${count}`)
  }
  const output = positiveNum(usage.outputTokens)
  if (output !== undefined) {
    const count = formatTokenCount(output)
    parts.push(t !== undefined ? t('tokens.breakdown.out', { count }) : `Out: ${count}`)
  }
  const cached = (positiveNum(usage.cachedReadTokens) ?? 0) + (positiveNum(usage.cachedWriteTokens) ?? 0)
  if (cached > 0) {
    const count = formatTokenCount(cached)
    parts.push(t !== undefined ? t('tokens.breakdown.cached', { count }) : `Cached: ${count}`)
  }
  const thought = positiveNum(usage.thoughtTokens)
  if (thought !== undefined) {
    const count = formatTokenCount(thought)
    parts.push(t !== undefined ? t('tokens.breakdown.thought', { count }) : `Thought: ${count}`)
  }
  const ctxUsed = positiveNum(usage.contextUsed)
  if (ctxUsed !== undefined) {
    const used = formatTokenCount(ctxUsed)
    const ctxSize = positiveNum(usage.contextSize)
    if (ctxSize !== undefined) {
      const size = formatTokenCount(ctxSize)
      parts.push(
        t !== undefined
          ? t('tokens.breakdown.contextPair', { used, size })
          : `Context: ${used}/${size}`,
      )
    } else {
      parts.push(
        t !== undefined ? t('tokens.breakdown.contextOnly', { used }) : `Context: ${used}`,
      )
    }
  }
  if (parts.length === 0) {
    const total = positiveNum(usage.totalTokens)
    if (total !== undefined) {
      const count = formatTokenCount(total)
      parts.push(t !== undefined ? t('tokens.breakdown.total', { count }) : `Total: ${count}`)
    }
  }
  return parts.length > 0 ? parts.join(' · ') : undefined
}
