/**
 * Defensive DSH Slot Registration Bridge (`src/client/dsh-bridge/slots.ts`).
 *
 * Wraps `ctx.slots.inject()` / `ctx.slots.register()` so a missing or renamed
 * slot in a future DSH release never crashes Web UI startup — instead it records
 * degraded status into `ClientSlotHealthTracker` for the Settings Compatibility bar.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CompatBridgeStatus } from '../../core/harness/types.ts'

export interface ClientSlotHealthSource {
  getBridges(): readonly CompatBridgeStatus[]
  subscribe(listener: () => void): () => void
}

export class ClientSlotHealthTracker implements ClientSlotHealthSource {
  private readonly statuses = new Map<string, CompatBridgeStatus>()
  private readonly listeners = new Set<() => void>()
  private snapshot: readonly CompatBridgeStatus[] = []

  record(name: string, status: CompatBridgeStatus['status'], detail?: string): void {
    const next: CompatBridgeStatus = {
      name,
      side: 'client',
      status,
      ...(detail === undefined ? {} : { detail }),
    }
    const prev = this.statuses.get(name)
    if (prev !== undefined && prev.status === next.status && prev.detail === next.detail) return
    this.statuses.set(name, next)
    this.snapshot = [...this.statuses.values()]
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  getBridges(): readonly CompatBridgeStatus[] {
    return this.snapshot
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}

interface SlotsServiceLike {
  inject(name: string, callback: () => void | (() => void) | Generator<() => void>): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

/**
 * Safely attach a component to a DSH UI slot using `ctx.slots.inject()`,
 * recording health into `tracker` and never throwing out of plugin `apply()`.
 */
export function safeRegisterSlot(
  ctx: Context,
  slotName: string,
  options: Record<string, unknown>,
  component: unknown,
  tracker: ClientSlotHealthTracker,
): () => void {
  const bridgeName = `slot:${slotName}`
  const slots = ctx.get('slots') as SlotsServiceLike | undefined
  if (slots === undefined || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
    tracker.record(bridgeName, 'unavailable', 'ctx.slots service is not present')
    return () => {}
  }

  tracker.record(bridgeName, 'degraded', `Waiting for slot "${slotName}" declaration`)

  try {
    const disposeInject = slots.inject(slotName, () => {
      try {
        const disposeEntry = slots.register({ ...options, name: slotName }, component)
        tracker.record(bridgeName, 'active')
        return () => {
          try {
            disposeEntry()
          } finally {
            tracker.record(bridgeName, 'degraded', `Slot "${slotName}" detached`)
          }
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        tracker.record(bridgeName, 'unavailable', message)
        return () => {}
      }
    })
    return () => {
      try {
        disposeInject()
      } catch {
        // Ignore teardown failures on unload.
      }
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    tracker.record(bridgeName, 'unavailable', message)
    return () => {}
  }
}
