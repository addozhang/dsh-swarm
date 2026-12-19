/**
 * Synthetic LLM Adapter Bridge (`src/host/dsh-bridge/synthetic-llm.ts`).
 *
 * Registers lightweight synthetic `LlmAdapter` routes (`harness:<id>`) on DSH's
 * `ctx.llm` runtime for every enabled external harness — even before a deep
 * probe runs — exposing cached probe models, reasoning efforts, and image
 * modality so DSH's native `ModelSelect`, `SessionController.selectModel`, and
 * multimodal prompt validation stay accurate when an external harness is active.
 *
 * Refreshes dynamically whenever harnesses are created, updated, deleted, or
 * probed, and tears down cleanly via Cordis `ctx.effect()`.
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  LlmAdapter,
  LlmError,
  type AdapterRegistrationHandle,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmModelReasoningInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type LlmRuntime,
  type ModelModality,
  type ReasoningEffortId,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type {
  CompatBridgeStatus,
  ConfigOption,
  HarnessConfig,
  HarnessProbeResult,
  HarnessSummary,
  SessionEngineConfig,
} from '../../core/harness/types.ts'

export const HARNESS_PROVIDER_PREFIX = 'harness:'

/** Resolved synthetic DSH model selection for an external harness session. */
export interface SyntheticModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** Build the synthetic DSH LLM provider key for an external harness ID. */
export function harnessProviderId(harnessId: string): string {
  return `${HARNESS_PROVIDER_PREFIX}${harnessId}`
}

/** Extract the harness ID from a synthetic provider key, or `undefined` if not a harness route. */
export function parseHarnessProviderId(provider: string): string | undefined {
  if (!provider.startsWith(HARNESS_PROVIDER_PREFIX)) return undefined
  const id = provider.slice(HARNESS_PROVIDER_PREFIX.length)
  return id.length > 0 ? id : undefined
}

const KNOWN_SHORT_NAMES: Readonly<Record<string, string>> = {
  'dsh-native': 'DSH',
  agy: 'Antigravity',
  opencode: 'OpenCode',
  omp: 'Oh-My-Pi',
  pi: 'Pi',
}

/** Crisp short display name for synthetic provider & default model labels. */
export function shortHarnessDisplayName(harness: Pick<HarnessConfig, 'id' | 'name' | 'presetId'>): string {
  const known = KNOWN_SHORT_NAMES[harness.id] ?? (harness.presetId ? KNOWN_SHORT_NAMES[harness.presetId] : undefined)
  if (known) return known
  const trimmed = harness.name.replace(/\s*\([^)]*\)\s*$/, '').trim()
  return trimmed.length > 0 ? trimmed : harness.id
}

function findConfigOption(
  options: readonly ConfigOption[] | undefined,
  category: string,
  fallbackIdPattern: RegExp,
): ConfigOption | undefined {
  if (!options || options.length === 0) return undefined
  const byCategory = options.find(opt => opt.category === category)
  if (byCategory) return byCategory
  return options.find(opt => fallbackIdPattern.test(opt.id))
}

function buildModalities(summary: HarnessSummary): readonly ModelModality[] {
  return summary.probe?.capabilities.images ? ['text', 'image'] : ['text']
}

const MODEL_PROVIDER_PREFIX_RE = /^([a-z0-9][a-z0-9._-]*)\/(.+)$/i

/**
 * Strip leading `<provider>/` prefix from a model display label (e.g.
 * `github-copilot/Gemini 4 Neon` -> `Gemini 4 Neon`) while keeping the full
 * raw `id` untouched for ACP/RPC calls.
 */
export function stripModelProviderPrefix(label: string): {
  readonly display: string
  readonly providerPrefix?: string
} {
  const trimmed = label.trim()
  const match = MODEL_PROVIDER_PREFIX_RE.exec(trimmed)
  if (!match) return { display: trimmed }
  const providerPrefix = match[1]
  const rest = match[2]?.trim() ?? ''
  if (!rest) return { display: trimmed }
  return { display: rest, providerPrefix }
}

function buildModelsForHarness(
  provider: string,
  summary: HarnessSummary,
  extraModels?: ReadonlySet<string>,
): readonly LlmModelInfo[] {
  const modalities = buildModalities(summary)
  const shortName = shortHarnessDisplayName(summary.config)
  const modelOption = findConfigOption(summary.probe?.configOptions, 'model', /model/i)
  const rawEntries: Array<{
    readonly id: string
    readonly rawLabel: string
    readonly description?: string
  }> = []
  const seen = new Set<string>()

  if (modelOption) {
    for (const choice of modelOption.options) {
      if (!choice.value || seen.has(choice.value)) continue
      seen.add(choice.value)
      rawEntries.push({
        id: choice.value,
        rawLabel: choice.name || choice.value,
        ...(choice.description ? { description: choice.description } : {}),
      })
    }
  }

  const configuredDefault = summary.config.defaultModel?.trim() || modelOption?.currentValue?.trim()
  if (configuredDefault && !seen.has(configuredDefault)) {
    seen.add(configuredDefault)
    rawEntries.unshift({
      id: configuredDefault,
      rawLabel: configuredDefault,
    })
  }

  if (rawEntries.length === 0) {
    seen.add('default')
    rawEntries.push({
      id: 'default',
      rawLabel: `${shortName} Default`,
    })
  }

  if (extraModels) {
    for (const modelId of extraModels) {
      if (!modelId || seen.has(modelId)) continue
      seen.add(modelId)
      rawEntries.push({
        id: modelId,
        rawLabel: modelId === 'default' ? `${shortName} Default` : modelId,
      })
    }
  }

  // Strip `<provider>/` prefix for clean display labels, disambiguating only when
  // two distinct models in the same harness share the exact same stripped label.
  const strippedCounts = new Map<string, number>()
  const parsed = rawEntries.map((entry) => {
    const info = stripModelProviderPrefix(entry.rawLabel)
    const key = info.display.toLowerCase()
    strippedCounts.set(key, (strippedCounts.get(key) ?? 0) + 1)
    return { entry, info }
  })

  return parsed.map(({ entry, info }) => {
    const isDuplicate = (strippedCounts.get(info.display.toLowerCase()) ?? 0) > 1
    const name = isDuplicate && info.providerPrefix
      ? `${info.display} (${info.providerPrefix})`
      : info.display
    return {
      provider,
      id: entry.id,
      name,
      ...(entry.description ? { description: entry.description } : {}),
      inputModalities: modalities,
    }
  })
}

function buildReasoningForHarness(
  config: HarnessConfig,
  probe?: HarnessProbeResult,
): LlmModelReasoningInfo | undefined {
  const effortOption = findConfigOption(
    probe?.configOptions,
    'thought_level',
    /^(effort|thinking|reasoning|reasoning_effort|thought_level)$/i,
  )
  if (!effortOption || effortOption.options.length === 0) return undefined
  const efforts = effortOption.options
    .filter(choice => choice.value.length > 0)
    .map(choice => ({
      id: choice.value as ReasoningEffortId,
      name: choice.name || choice.value,
      ...(choice.description ? { description: choice.description } : {}),
    }))
  if (efforts.length === 0) return undefined
  const preferred = config.defaultEffort ?? effortOption.currentValue
  const defaultEffort = preferred && efforts.some(e => e.id === preferred)
    ? (preferred as ReasoningEffortId)
    : undefined
  return {
    efforts,
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
  }
}

/**
 * Resolve the canonical DSH synthetic `ModelSelection` (`provider: 'harness:<id>'`,
 * `model`, optional `reasoningEffort`) for an external harness session.
 *
 * Shared by both `session.config.set` (in `src/index.ts`) and `ExternalHarnessAgent`
 * (in `src/host/dsh-bridge/agent-router.ts`) so native `ModelSelect` stays in sync.
 */
export function resolveSyntheticModelSelection(
  harness: HarnessConfig | HarnessSummary,
  sessionConfig?: SessionEngineConfig | null,
  probeOverride?: HarnessProbeResult,
): SyntheticModelSelection {
  const config = 'config' in harness ? harness.config : harness
  const probe = probeOverride ?? ('probe' in harness ? harness.probe : undefined)
  const provider = harnessProviderId(config.id)

  const modelOption = findConfigOption(probe?.configOptions, 'model', /model/i)
  const model =
    sessionConfig?.modelId?.trim() ||
    config.defaultModel?.trim() ||
    modelOption?.currentValue?.trim() ||
    modelOption?.options[0]?.value?.trim() ||
    'default'

  const reasoning = buildReasoningForHarness(config, probe)
  const requestedEffort =
    sessionConfig?.effortId?.trim() ||
    config.defaultEffort?.trim() ||
    reasoning?.defaultEffort
  const validEffort =
    requestedEffort && reasoning?.efforts.some(entry => entry.id === requestedEffort)
      ? requestedEffort
      : undefined

  return {
    provider,
    model,
    ...(validEffort !== undefined ? { reasoningEffort: validEffort } : {}),
  }
}

class SyntheticHarnessLlmAdapter extends LlmAdapter {
  constructor(
    private readonly getByProvider: (provider: string) => HarnessSummary | undefined,
    private readonly getExtraModels: (provider: string) => ReadonlySet<string> | undefined,
  ) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    const summary = this.getByProvider(provider)
    const label = summary ? shortHarnessDisplayName(summary.config) : provider
    return { id: provider, name: label }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const summary = this.getByProvider(provider)
    if (!summary) return Promise.resolve([])
    return Promise.resolve(buildModelsForHarness(provider, summary, this.getExtraModels(provider)))
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const summary = this.getByProvider(provider)
    if (!summary) {
      return Promise.resolve({ provider, id: model, name: model, inputModalities: ['text'] })
    }
    const models = buildModelsForHarness(provider, summary, this.getExtraModels(provider))
    const matched = models.find(entry => entry.id === model)
    const reasoning = buildReasoningForHarness(summary.config, summary.probe)
    return Promise.resolve({
      provider,
      id: model,
      name:
        matched?.name ??
        (model === 'default'
          ? `${shortHarnessDisplayName(summary.config)} Default`
          : stripModelProviderPrefix(model).display),
      ...(matched?.description ? { description: matched.description } : {}),
      inputModalities: matched?.inputModalities ?? buildModalities(summary),
      ...(reasoning ? { reasoning } : {}),
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted()
    throw new LlmError(
      `Synthetic harness route "${options.provider}" is executed by ExternalHarnessAgent; `
      + 'launch dsh with --patch cordis.agent-router.patch.yml to run external harnesses.',
      'NO_ADAPTER',
    )
  }
}

export interface SyntheticHarnessLlmBridgeOptions {
  readonly ctx: Context
  readonly listHarnesses: () => HarnessSummary[]
}

export class SyntheticHarnessLlmBridge {
  private readonly summariesByProvider = new Map<string, HarnessSummary>()
  private readonly extraModelsByProvider = new Map<string, Set<string>>()
  private readonly adapter: SyntheticHarnessLlmAdapter
  private llmCtx: Context | undefined
  private llm: LlmRuntime | undefined
  private handle: AdapterRegistrationHandle | null = null
  private scopeDisposer: (() => Promise<void> | void) | undefined
  private lastError: string | undefined
  private disposed = false

  constructor(private readonly options: SyntheticHarnessLlmBridgeOptions) {
    this.adapter = new SyntheticHarnessLlmAdapter(
      provider => this.summariesByProvider.get(provider),
      provider => this.extraModelsByProvider.get(provider),
    )
  }

  /** Attach to `ctx.llm` via Cordis `ctx.inject(['llm'], ...)` with automatic cleanup. */
  install(): void {
    if (this.disposed || this.scopeDisposer !== undefined) return
    const scope = this.options.ctx.inject(['llm'], (child) => {
      const llm = child.get('llm') as LlmRuntime | undefined
      if (llm === undefined || typeof llm.registerAdapter !== 'function') return
      this.llmCtx = child
      this.llm = llm
      this.lastError = undefined
      this.refresh()
      child.effect(() => () => {
        this.releaseHandle()
        this.llm = undefined
        this.llmCtx = undefined
      }, 'dsh-swarm: synthetic-llm adapter')
    })
    this.scopeDisposer = () => scope.dispose()
  }

  /** Ensure a session-selected model ID is advertised in the synthetic catalog for `harnessId`. */
  ensureModel(harnessId: string, modelId: string): void {
    const trimmed = modelId.trim()
    if (!harnessId || !trimmed) return
    const provider = harnessProviderId(harnessId)
    let set = this.extraModelsByProvider.get(provider)
    if (!set) {
      set = new Set<string>()
      this.extraModelsByProvider.set(provider, set)
    }
    if (set.has(trimmed)) return
    set.add(trimmed)
    if (!this.disposed && this.llm !== undefined && this.summariesByProvider.has(provider)) {
      try {
        this.llmCtx?.emit('llm/models-updated', provider)
      } catch {
        // Ignore listener errors.
      }
    }
  }

  /** Synchronize registered `harness:<id>` routes and emit model catalog updates. */
  refresh(): void {
    if (this.disposed || this.llm === undefined) return
    const nextMap = new Map<string, HarnessSummary>()
    for (const summary of this.options.listHarnesses()) {
      if (!summary.config.enabled) continue
      if (summary.config.transport === 'dsh-native' || summary.config.id === 'dsh-native') continue
      nextMap.set(harnessProviderId(summary.config.id), summary)
    }

    const providers = [...nextMap.keys()].sort()
    this.summariesByProvider.clear()
    for (const [key, value] of nextMap) {
      this.summariesByProvider.set(key, value)
    }

    try {
      if (this.handle === null) {
        if (providers.length > 0) {
          this.handle = this.llm.registerAdapter(providers, this.adapter)
        }
      } else {
        this.handle.replace(providers)
      }
      this.lastError = undefined
      for (const provider of providers) {
        try {
          this.llmCtx?.emit('llm/models-updated', provider)
        } catch {
          // Non-fatal; individual listeners may throw on catalog refresh.
        }
      }
    } catch (error: unknown) {
      this.lastError = error instanceof Error ? error.message : String(error)
    }
  }

  /** Return currently registered synthetic `harness:<id>` provider IDs. */
  registeredProviders(): string[] {
    return [...this.summariesByProvider.keys()].sort()
  }

  /** Report bridge health for `CompatReport`. */
  compatStatus(): CompatBridgeStatus {
    if (this.lastError !== undefined) {
      return {
        name: 'llm.synthetic',
        side: 'host',
        status: 'degraded',
        detail: this.lastError,
      }
    }
    if (this.llm === undefined) {
      return {
        name: 'llm.synthetic',
        side: 'host',
        status: 'degraded',
        detail: 'Host service "llm" is not mounted in this profile',
      }
    }
    const count = this.summariesByProvider.size
    return {
      name: 'llm.synthetic',
      side: 'host',
      status: 'active',
      detail: `${count} synthetic harness route${count === 1 ? '' : 's'} registered`,
    }
  }

  private releaseHandle(): void {
    if (this.handle !== null) {
      try {
        this.handle()
      } catch {
        // Ignore duplicate disposal errors.
      }
      this.handle = null
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.releaseHandle()
    const disposeScope = this.scopeDisposer
    this.scopeDisposer = undefined
    if (disposeScope) {
      await disposeScope()
    }
    this.summariesByProvider.clear()
    this.extraModelsByProvider.clear()
    this.llm = undefined
    this.llmCtx = undefined
  }
}
