/**
 * React i18n context for `dsh-swarm` (`src/client/i18n/context.tsx`).
 *
 * ZERO DSH or Cordis imports.
 */

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { formatMessage, type MessageKey, type SupportedLocale } from './messages.ts'

export interface LocaleSource {
  getLocale(): SupportedLocale
  subscribe(listener: () => void): () => void
}

export interface I18nValue {
  readonly locale: SupportedLocale
  readonly t: (
    key: MessageKey,
    params?: Readonly<Record<string, string | number>>,
  ) => string
}

const DEFAULT_I18N: I18nValue = {
  locale: 'en',
  t: (key, params) => formatMessage('en', key, params),
}

const I18nContext = createContext<I18nValue>(DEFAULT_I18N)

const NOOP_SUBSCRIBE = () => () => {}

export interface I18nProviderProps {
  readonly source?: LocaleSource
  readonly locale?: SupportedLocale
  readonly children: ReactNode
}

export function I18nProvider({ source, locale: explicitLocale, children }: I18nProviderProps) {
  const subscribedLocale = useSyncExternalStore(
    source?.subscribe ?? NOOP_SUBSCRIBE,
    source?.getLocale ?? (() => explicitLocale ?? 'en'),
  )
  const locale = explicitLocale ?? subscribedLocale

  const t = useCallback(
    (key: MessageKey, params?: Readonly<Record<string, string | number>>) =>
      formatMessage(locale, key, params),
    [locale],
  )

  const value = useMemo<I18nValue>(() => ({ locale, t }), [locale, t])
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nValue {
  return useContext(I18nContext)
}
