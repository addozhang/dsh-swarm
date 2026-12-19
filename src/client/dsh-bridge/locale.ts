/**
 * DSH `ctx.locale` anti-corruption bridge (`src/client/dsh-bridge/locale.ts`).
 *
 * Registers `dsh-swarm` EN/ZH dictionaries with DSH's locale runtime and exposes
 * a reactive `LocaleSource` that follows DSH `Settings > General > Language` live.
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  EN_MESSAGES,
  ZH_MESSAGES,
  formatMessage,
  normalizeLocale,
  type MessageKey,
  type SupportedLocale,
} from '../i18n/messages.ts'
import type { LocaleSource } from '../i18n/context.tsx'

export const SWARM_LOCALE_NS = 'dsh-swarm'

interface DshLocaleServiceLike {
  register?(namespace: string, dicts: Readonly<Record<string, Readonly<Record<string, string>>>>): () => void
  getSnapshot?(): { readonly active?: string; readonly revision?: number }
  subscribe?(listener: () => void): () => void
}

function browserFallbackLocale(): SupportedLocale {
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    return normalizeLocale(navigator.language)
  }
  return 'en'
}

export interface DshLocaleBridge {
  readonly source: LocaleSource
  readonly t: (key: MessageKey, params?: Readonly<Record<string, string | number>>) => string
}

/**
 * Create a reactive `LocaleSource` bound to DSH's `ctx.locale` (if present),
 * registering `dsh-swarm` dictionaries under `ctx.effect()` for clean unload.
 */
export function createDshLocaleBridge(ctx: Context): DshLocaleBridge {
  const listeners = new Set<() => void>()
  let attachedService: DshLocaleServiceLike | undefined
  let lastNotified: SupportedLocale = browserFallbackLocale()

  const readLiveLocale = (): SupportedLocale => {
    const raw = attachedService?.getSnapshot?.()?.active
    if (raw !== undefined) return normalizeLocale(raw)
    const live = (ctx.get('locale') as DshLocaleServiceLike | undefined)?.getSnapshot?.()?.active
    if (live !== undefined) return normalizeLocale(live)
    return browserFallbackLocale()
  }

  const notify = (): void => {
    const next = readLiveLocale()
    if (next === lastNotified) return
    lastNotified = next
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  const attachService = (service: DshLocaleServiceLike): (() => void) => {
    attachedService = service
    const cleanups: Array<() => void> = []
    if (typeof service.register === 'function') {
      try {
        cleanups.push(
          service.register(SWARM_LOCALE_NS, {
            en: EN_MESSAGES,
            zh: ZH_MESSAGES,
          }),
        )
      } catch {
        // Non-fatal if dictionary registration fails in a minimal profile.
      }
    }
    notify()
    if (typeof service.subscribe === 'function') {
      cleanups.push(
        service.subscribe(() => {
          notify()
        }),
      )
    }
    return () => {
      for (const fn of cleanups.reverse()) {
        try {
          fn()
        } catch {
          // Ignore teardown errors.
        }
      }
      if (attachedService === service) {
        attachedService = undefined
      }
    }
  }

  const initialService = ctx.get('locale') as DshLocaleServiceLike | undefined
  if (initialService !== undefined) {
    ctx.effect(() => attachService(initialService), 'dsh-swarm: locale dictionaries')
  } else {
    try {
      ctx.inject(['locale'], (scope) => {
        const service = scope.get('locale') as DshLocaleServiceLike | undefined
        if (service === undefined) return
        scope.effect(() => attachService(service), 'dsh-swarm: locale dictionaries (injected)')
      })
    } catch {
      // Fallback to navigator.language if ctx.locale is not in this profile.
    }
  }

  const source: LocaleSource = {
    getLocale: readLiveLocale,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return {
    source,
    t: (key, params) => formatMessage(readLiveLocale(), key, params),
  }
}
