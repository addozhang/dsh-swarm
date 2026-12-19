import { describe, expect, it } from 'vitest'
import {
  evaluatePermission,
  normalizeToolKind,
  PermissionBroker,
} from '../../../src/core/harness/permissions.ts'
import type { PermissionOption } from '../../../src/core/harness/types.ts'

const STANDARD_OPTIONS: readonly PermissionOption[] = [
  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
]

describe('normalizeToolKind', () => {
  it('maps canonical and aliased tool kinds', () => {
    expect(normalizeToolKind('read')).toBe('read')
    expect(normalizeToolKind('EXECUTE')).toBe('execute')
    expect(normalizeToolKind('bash_command')).toBe('execute')
    expect(normalizeToolKind('grep_search')).toBe('search')
    expect(normalizeToolKind('write_file')).toBe('edit')
    expect(normalizeToolKind('rm_file')).toBe('delete')
    expect(normalizeToolKind('web_fetch')).toBe('fetch')
    expect(normalizeToolKind(undefined)).toBe('other')
  })
})

describe('evaluatePermission', () => {
  it('always prompts user in ask mode', () => {
    expect(evaluatePermission('ask', 'read', STANDARD_OPTIONS)).toEqual({ action: 'prompt_user' })
    expect(evaluatePermission('ask', 'execute', STANDARD_OPTIONS)).toEqual({ action: 'prompt_user' })
  })

  it('auto-approves read/search/think/fetch in auto-safe mode and prompts for edits/exec', () => {
    for (const kind of ['read', 'search', 'think', 'fetch'] as const) {
      expect(evaluatePermission('auto-safe', kind, STANDARD_OPTIONS)).toEqual({
        action: 'auto',
        decision: { outcome: 'selected', optionId: 'allow_once' },
      })
    }
    for (const kind of ['edit', 'move', 'delete', 'execute', 'other'] as const) {
      expect(evaluatePermission('auto-safe', kind, STANDARD_OPTIONS)).toEqual({
        action: 'prompt_user',
      })
    }
  })

  it('auto-approves edits and moves in auto-edit mode but prompts for execute/delete', () => {
    expect(evaluatePermission('auto-edit', 'edit', STANDARD_OPTIONS)).toEqual({
      action: 'auto',
      decision: { outcome: 'selected', optionId: 'allow_once' },
    })
    expect(evaluatePermission('auto-edit', 'move', STANDARD_OPTIONS)).toEqual({
      action: 'auto',
      decision: { outcome: 'selected', optionId: 'allow_once' },
    })
    expect(evaluatePermission('auto-edit', 'execute', STANDARD_OPTIONS)).toEqual({
      action: 'prompt_user',
    })
    expect(evaluatePermission('auto-edit', 'delete', STANDARD_OPTIONS)).toEqual({
      action: 'prompt_user',
    })
  })

  it('prefers allow_always in yolo mode and falls back to allow_once', () => {
    expect(evaluatePermission('yolo', 'execute', STANDARD_OPTIONS)).toEqual({
      action: 'auto',
      decision: { outcome: 'selected', optionId: 'allow_always' },
    })
    const onceOnly: PermissionOption[] = [
      { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
    ]
    expect(evaluatePermission('yolo', 'execute', onceOnly)).toEqual({
      action: 'auto',
      decision: { outcome: 'selected', optionId: 'once' },
    })
  })
})

describe('PermissionBroker', () => {
  it('auto-resolves without enqueueing when policy permits', async () => {
    const broker = new PermissionBroker()
    const decision = await broker.request(
      {
        harnessId: 'agy',
        sessionId: 's1',
        title: 'Read file',
        toolKind: 'read',
        options: STANDARD_OPTIONS,
      },
      'auto-safe',
    )
    expect(decision).toEqual({ outcome: 'selected', optionId: 'allow_once' })
    expect(broker.listPending()).toHaveLength(0)
  })

  it('enqueues pending request and resolves on user decision', async () => {
    const broker = new PermissionBroker()
    let pendingId = ''
    const promise = broker.request(
      {
        harnessId: 'opencode',
        sessionId: 's2',
        title: 'Run tests',
        toolKind: 'execute',
        options: STANDARD_OPTIONS,
      },
      'auto-safe',
      {
        onPending: (req) => {
          pendingId = req.requestId
        },
      },
    )

    expect(pendingId).toMatch(/^perm_/)
    expect(broker.listPending({ sessionId: 's2' })).toHaveLength(1)

    expect(broker.resolve(pendingId, { outcome: 'selected', optionId: 'allow_once' })).toBe(true)
    const decision = await promise
    expect(decision).toEqual({ outcome: 'selected', optionId: 'allow_once' })
    expect(broker.listPending()).toHaveLength(0)
  })

  it('cancels all pending requests for a session and honors AbortSignal', async () => {
    const broker = new PermissionBroker()
    const ac = new AbortController()

    const p1 = broker.request(
      {
        harnessId: 'omp',
        sessionId: 's3',
        title: 'Delete file',
        toolKind: 'delete',
        options: STANDARD_OPTIONS,
      },
      'ask',
    )
    const p2 = broker.request(
      {
        harnessId: 'omp',
        sessionId: 's4',
        title: 'Shell command',
        toolKind: 'execute',
        options: STANDARD_OPTIONS,
      },
      'ask',
      { signal: ac.signal },
    )

    expect(broker.cancelSession('s3')).toBe(1)
    ac.abort()

    expect(await p1).toEqual({ outcome: 'cancelled', reason: 'session_cancelled' })
    expect(await p2).toEqual({ outcome: 'cancelled', reason: 'aborted' })
    expect(broker.listPending()).toHaveLength(0)
  })
})
