import { randomUUID } from 'node:crypto'
import type {
  PermissionDecision,
  PermissionOption,
  PermissionPolicy,
  PermissionRequest,
  ToolKind,
} from './types.ts'

const KNOWN_TOOL_KINDS = new Set<ToolKind>([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
])

const SAFE_KINDS = new Set<ToolKind>(['read', 'search', 'think', 'fetch'])
const EDIT_KINDS = new Set<ToolKind>(['read', 'search', 'think', 'fetch', 'edit', 'move'])

/** Normalizes any harness-provided tool kind string into the canonical ACP `ToolKind` union. */
export function normalizeToolKind(raw?: string | null): ToolKind {
  if (!raw) return 'other'
  const lower = raw.toLowerCase().trim() as ToolKind
  if (KNOWN_TOOL_KINDS.has(lower)) {
    return lower
  }
  if (lower.includes('read') || lower.includes('view') || lower.includes('list')) return 'read'
  if (lower.includes('search') || lower.includes('grep') || lower.includes('glob') || lower.includes('find')) return 'search'
  if (lower.includes('edit') || lower.includes('write') || lower.includes('patch')) return 'edit'
  if (lower.includes('delete') || lower.includes('remove') || lower.includes('rm')) return 'delete'
  if (lower.includes('move') || lower.includes('rename')) return 'move'
  if (lower.includes('exec') || lower.includes('bash') || lower.includes('shell') || lower.includes('terminal') || lower.includes('run')) return 'execute'
  if (lower.includes('fetch') || lower.includes('web') || lower.includes('http')) return 'fetch'
  if (lower.includes('think') || lower.includes('reason')) return 'think'
  if (lower.includes('mode')) return 'switch_mode'
  return 'other'
}

export type PermissionEvaluationResult =
  | { readonly action: 'auto'; readonly decision: PermissionDecision }
  | { readonly action: 'prompt_user' }

function findOptionByKind(
  options: readonly PermissionOption[],
  preferredKinds: readonly PermissionOption['kind'][],
): PermissionOption | undefined {
  for (const kind of preferredKinds) {
    const match = options.find((opt) => opt.kind === kind)
    if (match) return match
  }
  return undefined
}

/**
 * Evaluates a universal `PermissionPolicy` against a normalized `ToolKind` and the
 * agent-offered permission options.
 */
export function evaluatePermission(
  policy: PermissionPolicy,
  toolKind: ToolKind,
  options: readonly PermissionOption[],
): PermissionEvaluationResult {
  if (policy === 'ask') {
    return { action: 'prompt_user' }
  }

  if (policy === 'auto-safe') {
    if (!SAFE_KINDS.has(toolKind)) {
      return { action: 'prompt_user' }
    }
    const chosen = findOptionByKind(options, ['allow_once', 'allow_always'])
    return chosen
      ? { action: 'auto', decision: { outcome: 'selected', optionId: chosen.optionId } }
      : { action: 'prompt_user' }
  }

  if (policy === 'auto-edit') {
    if (!EDIT_KINDS.has(toolKind)) {
      return { action: 'prompt_user' }
    }
    const chosen = findOptionByKind(options, ['allow_once', 'allow_always'])
    return chosen
      ? { action: 'auto', decision: { outcome: 'selected', optionId: chosen.optionId } }
      : { action: 'prompt_user' }
  }

  // policy === 'yolo'
  const chosen = findOptionByKind(options, ['allow_always', 'allow_once'])
  return chosen
    ? { action: 'auto', decision: { outcome: 'selected', optionId: chosen.optionId } }
    : { action: 'prompt_user' }
}

interface PendingEntry {
  readonly request: PermissionRequest
  readonly resolve: (decision: PermissionDecision) => void
  readonly cleanup: () => void
}

export interface BrokerRequestOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly onPending?: (request: PermissionRequest) => void
  readonly onResolved?: (requestId: string, decision: PermissionDecision) => void
}

/**
 * Pending permission queue broker supporting auto-policy evaluation, interactive user
 * resolution, session cancellation, and abort/timeout cleanup.
 */
export class PermissionBroker {
  readonly #pending = new Map<string, PendingEntry>()

  async request(
    input: Omit<PermissionRequest, 'requestId' | 'createdAt'>,
    policy: PermissionPolicy,
    options: BrokerRequestOptions = {},
  ): Promise<PermissionDecision> {
    if (options.signal?.aborted) {
      return { outcome: 'cancelled', reason: 'aborted' }
    }

    const evaluation = evaluatePermission(policy, input.toolKind, input.options)
    if (evaluation.action === 'auto') {
      return evaluation.decision
    }

    const requestId = `perm_${randomUUID()}`
    const request: PermissionRequest = {
      ...input,
      requestId,
      createdAt: new Date().toISOString(),
    }

    return new Promise<PermissionDecision>((resolvePromise) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const finish = (decision: PermissionDecision): void => {
        if (settled) return
        settled = true
        this.#pending.delete(requestId)
        cleanup()
        options.onResolved?.(requestId, decision)
        resolvePromise(decision)
      }

      const onAbort = (): void => {
        finish({ outcome: 'cancelled', reason: 'aborted' })
      }

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        options.signal?.removeEventListener('abort', onAbort)
      }

      if (options.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }

      if (typeof options.timeoutMs === 'number' && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          finish({ outcome: 'cancelled', reason: 'timeout' })
        }, options.timeoutMs)
        timer.unref?.()
      }

      this.#pending.set(requestId, {
        request,
        resolve: finish,
        cleanup,
      })

      options.onPending?.(request)
    })
  }

  resolve(requestId: string, decision: PermissionDecision): boolean {
    const entry = this.#pending.get(requestId)
    if (!entry) return false
    entry.resolve(decision)
    return true
  }

  cancel(requestId: string, reason = 'cancelled'): boolean {
    return this.resolve(requestId, { outcome: 'cancelled', reason })
  }

  cancelSession(sessionId: string, reason = 'session_cancelled'): number {
    let count = 0
    for (const [requestId, entry] of [...this.#pending.entries()]) {
      if (entry.request.sessionId === sessionId) {
        if (this.cancel(requestId, reason)) {
          count += 1
        }
      }
    }
    return count
  }

  cancelAll(reason = 'disposed'): number {
    let count = 0
    for (const requestId of [...this.#pending.keys()]) {
      if (this.cancel(requestId, reason)) {
        count += 1
      }
    }
    return count
  }

  getPending(requestId: string): PermissionRequest | undefined {
    return this.#pending.get(requestId)?.request
  }

  listPending(filter?: { readonly sessionId?: string; readonly workerId?: string }): PermissionRequest[] {
    const out: PermissionRequest[] = []
    for (const entry of this.#pending.values()) {
      if (filter?.sessionId && entry.request.sessionId !== filter.sessionId) continue
      if (filter?.workerId && entry.request.workerId !== filter.workerId) continue
      out.push(entry.request)
    }
    return out
  }
}
