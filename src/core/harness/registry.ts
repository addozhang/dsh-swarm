import {
  BUILTIN_HARNESS_PRESETS,
  createDefaultHarnessConfig,
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_MAX_CONCURRENCY,
  scanLocalHarnesses,
} from './presets.ts'
import type {
  AcpRegistryAgent,
  ConfigOption,
  CredentialPort,
  HarnessConfig,
  HarnessConfigInput,
  HarnessDriver,
  HarnessPresetDescriptor,
  HarnessProbeResult,
  HarnessSessionHandle,
  HarnessStatus,
  HarnessSummary,
  HarnessTransport,
  LocalScanEntry,
  OpenSessionRequest,
  ProbeOptions,
  StoragePort,
  TeamPreset,
  TeamPresetInput,
} from './types.ts'

export const DEFAULT_ACP_REGISTRY_URL =
  'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'

export interface HarnessRegistryOptions {
  readonly storage: StoragePort
  readonly credentials?: CredentialPort
  readonly drivers?: readonly HarnessDriver[]
  readonly presets?: readonly HarnessPresetDescriptor[]
  readonly acpRegistryUrl?: string
  readonly fetchImpl?: typeof fetch
  readonly onChange?: () => void
}

interface RegistryCache {
  readonly agents: AcpRegistryAgent[]
  readonly fetchedAt: string
}

function parseAcpRegistryAgent(raw: unknown): AcpRegistryAgent | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  const name = typeof rec.name === 'string' ? rec.name.trim() : ''
  if (!id || !name) return undefined

  let command: string | undefined
  let args: string[] | undefined

  const dist = rec.distribution && typeof rec.distribution === 'object'
    ? (rec.distribution as Record<string, unknown>)
    : undefined

  if (dist) {
    if (dist.npx && typeof dist.npx === 'object') {
      const npx = dist.npx as Record<string, unknown>
      const pkg = typeof npx.package === 'string' ? npx.package : undefined
      const extraArgs = Array.isArray(npx.args) ? npx.args.filter((a): a is string => typeof a === 'string') : []
      if (pkg) {
        command = 'npx'
        args = ['-y', pkg, ...extraArgs]
      }
    } else if (dist.uvx && typeof dist.uvx === 'object') {
      const uvx = dist.uvx as Record<string, unknown>
      const pkg = typeof uvx.package === 'string' ? uvx.package : undefined
      const extraArgs = Array.isArray(uvx.args) ? uvx.args.filter((a): a is string => typeof a === 'string') : []
      if (pkg) {
        command = 'uvx'
        args = [pkg, ...extraArgs]
      }
    } else if (dist.binary && typeof dist.binary === 'object') {
      const binMap = dist.binary as Record<string, unknown>
      const platformKey = `${process.platform}-${process.arch}`
      const target = (binMap[platformKey] ?? Object.values(binMap)[0]) as Record<string, unknown> | undefined
      if (target && typeof target.cmd === 'string') {
        command = target.cmd
        args = Array.isArray(target.args) ? target.args.filter((a): a is string => typeof a === 'string') : []
      }
    }
  }

  return {
    id,
    name,
    version: typeof rec.version === 'string' ? rec.version : undefined,
    description: typeof rec.description === 'string' ? rec.description : undefined,
    repository: typeof rec.repository === 'string' ? rec.repository : undefined,
    command,
    args,
    transport: 'acp-stdio',
    icon: typeof rec.icon === 'string' ? rec.icon : undefined,
  }
}

function deriveHarnessStatus(
  config: HarnessConfig,
  probe?: HarnessProbeResult,
  scan?: LocalScanEntry,
): HarnessStatus {
  if (probe) {
    return probe.status
  }
  if (config.transport === 'dsh-native') {
    return 'ready'
  }
  if (scan) {
    return scan.found ? 'ready' : 'missing'
  }
  return 'unknown'
}

/**
 * Pure TypeScript 3-Tier Harness Registry (zero DSH/Cordis coupling).
 *
 * - Tier 0: Built-in protocol drivers (`acp-stdio`, `pi-rpc`, `dsh-native`)
 * - Tier 1: Declarative presets & custom ACP/RPC harness configs
 * - Tier 2: Runtime `registerDriver()` / `registerPreset()` for third-party plugins
 */
export class HarnessRegistry {
  readonly #storage: StoragePort
  readonly #credentials?: CredentialPort
  readonly #drivers = new Map<HarnessTransport, HarnessDriver>()
  readonly #presets = new Map<string, HarnessPresetDescriptor>()
  readonly #scanMap = new Map<string, LocalScanEntry>()
  readonly #acpRegistryUrl: string
  readonly #fetchImpl: typeof fetch
  readonly #onChange?: () => void
  #registryCache?: RegistryCache

  constructor(options: HarnessRegistryOptions) {
    this.#storage = options.storage
    this.#credentials = options.credentials
    this.#acpRegistryUrl = options.acpRegistryUrl ?? DEFAULT_ACP_REGISTRY_URL
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.#onChange = options.onChange

    for (const preset of options.presets ?? BUILTIN_HARNESS_PRESETS) {
      this.#presets.set(preset.id, preset)
    }
    for (const driver of options.drivers ?? []) {
      this.#drivers.set(driver.transport, driver)
    }
  }

  /** Registers a protocol driver (Tier-0 or Tier-2). Returns a disposer function. */
  registerDriver(driver: HarnessDriver): () => void
  registerDriver(transport: HarnessTransport, driver: HarnessDriver): () => void
  registerDriver(
    transportOrDriver: HarnessTransport | HarnessDriver,
    maybeDriver?: HarnessDriver,
  ): () => void {
    const transport = typeof transportOrDriver === 'string' ? transportOrDriver : transportOrDriver.transport
    const driver = typeof transportOrDriver === 'string' ? maybeDriver! : transportOrDriver
    this.#drivers.set(transport, driver)
    return () => {
      if (this.#drivers.get(transport) === driver) {
        this.#drivers.delete(transport)
      }
    }
  }

  getDriver(transport: HarnessTransport): HarnessDriver | undefined {
    return this.#drivers.get(transport)
  }

  listDrivers(): HarnessTransport[] {
    return [...this.#drivers.keys()]
  }

  /** Registers a Tier-1 declarative preset. Returns a disposer function. */
  registerPreset(descriptor: HarnessPresetDescriptor): () => void {
    this.#presets.set(descriptor.id, descriptor)
    return () => {
      if (this.#presets.get(descriptor.id) === descriptor) {
        this.#presets.delete(descriptor.id)
      }
    }
  }

  listPresets(): HarnessPresetDescriptor[] {
    return [...this.#presets.values()]
  }

  /** Ensures every registered built-in preset has a default persisted config without overwriting user edits. */
  seedDefaults(): HarnessConfig[] {
    const existingIds = new Set(this.#storage.listHarnesses().map((h) => h.id))
    const seeded: HarnessConfig[] = []
    for (const preset of this.#presets.values()) {
      if (!existingIds.has(preset.id)) {
        const config = createDefaultHarnessConfig(preset)
        this.#storage.saveHarness(config)
        seeded.push(config)
      }
    }
    return seeded
  }

  /** Scans local PATH for known harness CLIs and auto-enables detected built-ins on first discovery. */
  async scanLocal(): Promise<{ scanned: LocalScanEntry[]; harnesses: HarnessSummary[] }> {
    this.seedDefaults()
    const scanned = await scanLocalHarnesses(this.listPresets())
    let changed = false

    for (const entry of scanned) {
      this.#scanMap.set(entry.presetId, entry)
      const stored = this.#storage.getHarness(entry.presetId)
      if (stored && entry.found && !stored.enabled && stored.builtIn && !this.#storage.getProbeCache(stored.id)) {
        // Auto-enable freshly detected local built-in CLI (except optional secondary omp-rpc unless explicitly enabled)
        if (stored.id !== 'omp-rpc') {
          this.#storage.saveHarness({
            ...stored,
            enabled: true,
            updatedAt: new Date().toISOString(),
          })
          changed = true
        }
      }
    }

    if (changed) {
      this.#onChange?.()
    }
    return { scanned, harnesses: this.listHarnesses() }
  }

  #buildSummary(
    config: HarnessConfig,
    probe: HarnessProbeResult | undefined,
    scan: LocalScanEntry | undefined,
  ): HarnessSummary {
    const preset = this.#presets.get(config.presetId ?? config.id)
    return {
      config,
      probe,
      detectedBinaryPath: scan?.binaryPath ?? probe?.binaryPath,
      detectedVersion: scan?.version ?? probe?.version,
      status: deriveHarnessStatus(config, probe, scan),
      ...(preset?.supportedTransports ? { supportedTransports: preset.supportedTransports } : {}),
      ...(preset?.cliHints ? { cliHints: preset.cliHints } : {}),
      ...(preset?.safetyNote ? { safetyNote: preset.safetyNote } : {}),
    }
  }

  listHarnesses(): HarnessSummary[] {
    this.seedDefaults()
    const configs = this.#storage.listHarnesses()
    const probeMap = new Map(this.#storage.listProbeCaches().map((p) => [p.harnessId, p]))

    return configs.map((config) => {
      const probe = probeMap.get(config.id)
      const scan = this.#scanMap.get(config.presetId ?? config.id)
      return this.#buildSummary(config, probe, scan)
    })
  }

  getHarness(id: string): HarnessSummary | undefined {
    const config = this.#storage.getHarness(id)
    if (!config) return undefined
    const probe = this.#storage.getProbeCache(id)
    const scan = this.#scanMap.get(config.presetId ?? config.id)
    return this.#buildSummary(config, probe, scan)
  }

  upsertHarness(input: HarnessConfigInput): HarnessSummary {
    const id = input.id.trim()
    if (!id) {
      throw new Error('Harness id must not be empty.')
    }
    const saved: HarnessConfig = {
      ...input,
      id,
      args: [...input.args],
      env: [...input.env],
      maxConcurrency: input.maxConcurrency > 0 ? input.maxConcurrency : DEFAULT_MAX_CONCURRENCY,
      idleTtlMs: input.idleTtlMs > 0 ? input.idleTtlMs : DEFAULT_IDLE_TTL_MS,
      updatedAt: new Date().toISOString(),
    }
    this.#storage.saveHarness(saved)
    this.#onChange?.()
    return this.getHarness(id)!
  }

  deleteHarness(id: string): boolean {
    if (id === 'dsh-native') {
      throw new Error('Cannot delete the built-in dsh-native harness.')
    }
    const deleted = this.#storage.deleteHarness(id)
    if (deleted) {
      this.#storage.deleteProbeCache(id)
      this.#onChange?.()
    }
    return deleted
  }

  async resolveHarnessEnv(config: HarnessConfig): Promise<Record<string, string>> {
    const env: Record<string, string> = {}
    for (const entry of config.env) {
      if (!entry.key) continue
      if (entry.credentialRef && this.#credentials) {
        const secret = await this.#credentials.resolve(entry.credentialRef)
        if (secret !== undefined) {
          env[entry.key] = secret
        }
      } else if (entry.value !== undefined) {
        env[entry.key] = entry.value
      }
    }
    return env
  }

  async probeHarness(
    id: string,
    options: ProbeOptions = {},
  ): Promise<{ probe: HarnessProbeResult; harness: HarnessSummary }> {
    this.seedDefaults()
    const config = this.#storage.getHarness(id)
    if (!config) {
      throw new Error(`Harness "${id}" not found.`)
    }
    const driver = this.#drivers.get(config.transport)
    if (!driver) {
      const probe: HarnessProbeResult = {
        harnessId: id,
        status: 'error',
        probedAt: new Date().toISOString(),
        capabilities: {
          multiTurn: false,
          loadSession: false,
          resumeSession: false,
          listSessions: false,
          forkSession: false,
          closeSession: false,
          nativeSteer: false,
          mcpStdio: false,
          mcpHttp: false,
          mcpSse: false,
          images: false,
          embeddedContext: false,
          additionalDirectories: false,
        },
        authMethods: [],
        configOptions: [],
        error: `No driver registered for transport "${config.transport}".`,
      }
      this.#storage.saveProbeCache(probe)
      this.#onChange?.()
      return { probe, harness: this.getHarness(id)! }
    }

    const resolvedEnv = await this.resolveHarnessEnv(config)
    const mergedEnv = { ...resolvedEnv, ...(options.env ?? {}) }
    const probe = await driver.probe(config, {
      ...options,
      deep: options.deep ?? true,
      env: mergedEnv,
    })
    this.#storage.saveProbeCache(probe)
    this.#onChange?.()
    return { probe, harness: this.getHarness(id)! }
  }

  /**
   * Returns cached `configOptions` for a harness (model / effort / mode), triggering a deep
   * read-only probe when `refresh` is requested or no cached options exist yet.
   */
  async getCachedOrProbeConfigOptions(
    harnessId: string,
    refresh = false,
  ): Promise<{ readonly configOptions: readonly ConfigOption[]; readonly probedAt?: number }> {
    this.seedDefaults()
    const cached = this.#storage.getProbeCache(harnessId)
    if (!refresh && cached && cached.configOptions.length > 0) {
      const parsed = Date.parse(cached.probedAt)
      return {
        configOptions: cached.configOptions,
        probedAt: Number.isFinite(parsed) ? parsed : undefined,
      }
    }

    const { probe } = await this.probeHarness(harnessId, { deep: true })
    const parsed = Date.parse(probe.probedAt)
    return {
      configOptions: probe.configOptions,
      probedAt: Number.isFinite(parsed) ? parsed : undefined,
    }
  }

  async openSession(
    harnessId: string,
    request: Omit<OpenSessionRequest, 'config' | 'env'> & { readonly env?: Readonly<Record<string, string>> },
  ): Promise<HarnessSessionHandle> {
    this.seedDefaults()
    const config = this.#storage.getHarness(harnessId)
    if (!config) {
      throw new Error(`Harness "${harnessId}" not found.`)
    }
    if (!config.enabled) {
      throw new Error(`Harness "${harnessId}" is disabled.`)
    }
    const driver = this.#drivers.get(config.transport)
    if (!driver) {
      throw new Error(`No driver registered for transport "${config.transport}".`)
    }
    const resolvedEnv = await this.resolveHarnessEnv(config)
    return driver.openSession({
      ...request,
      config,
      env: { ...resolvedEnv, ...(request.env ?? {}) },
    })
  }

  async fetchAcpRegistry(
    options: { readonly refresh?: boolean; readonly timeoutMs?: number } = {},
  ): Promise<{ agents: AcpRegistryAgent[]; fetchedAt: string; error?: string }> {
    if (this.#registryCache && !options.refresh) {
      return {
        agents: [...this.#registryCache.agents],
        fetchedAt: this.#registryCache.fetchedAt,
      }
    }

    const fetchedAt = new Date().toISOString()
    const controller = new AbortController()
    const timeoutMs = options.timeoutMs ?? 8000
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()

    try {
      const response = await this.#fetchImpl(this.#acpRegistryUrl, {
        signal: controller.signal,
        headers: { accept: 'application/json' },
      })
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`)
      }
      const body = (await response.json()) as unknown
      const rawAgents = Array.isArray(body)
        ? body
        : body && typeof body === 'object' && Array.isArray((body as Record<string, unknown>).agents)
          ? ((body as Record<string, unknown>).agents as unknown[])
          : []

      const agents: AcpRegistryAgent[] = []
      for (const item of rawAgents) {
        const parsed = parseAcpRegistryAgent(item)
        if (parsed) agents.push(parsed)
      }

      this.#registryCache = { agents, fetchedAt }
      return { agents, fetchedAt }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        agents: this.#registryCache ? [...this.#registryCache.agents] : [],
        fetchedAt: this.#registryCache?.fetchedAt ?? fetchedAt,
        error: `Failed to fetch ACP Registry: ${message}`,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async importFromAcpRegistry(
    agentId: string,
    options: { readonly probe?: boolean } = {},
  ): Promise<{ harness: HarnessSummary; probe?: HarnessProbeResult }> {
    const { agents, error } = await this.fetchAcpRegistry()
    const agent = agents.find((a) => a.id === agentId)
    if (!agent) {
      throw new Error(error ? `${error} (agent "${agentId}" not found)` : `ACP Registry agent "${agentId}" not found.`)
    }

    const harness = this.upsertHarness({
      id: `acp-${agent.id}`,
      name: agent.name,
      description: agent.description,
      presetId: agent.id,
      builtIn: false,
      enabled: true,
      transport: agent.transport,
      command: agent.command,
      args: [...(agent.args ?? [])],
      env: [],
      defaultPermissionPolicy: 'auto-safe',
      defaultWorktreePolicy: 'branch',
      injectBoardMcp: true,
      maxConcurrency: DEFAULT_MAX_CONCURRENCY,
      idleTtlMs: DEFAULT_IDLE_TTL_MS,
    })

    if (options.probe) {
      const probed = await this.probeHarness(harness.config.id)
      return { harness: probed.harness, probe: probed.probe }
    }
    return { harness }
  }

  listTeamPresets(): TeamPreset[] {
    return this.#storage.listTeamPresets()
  }

  upsertTeamPreset(input: TeamPresetInput): TeamPreset {
    const id = input.id.trim()
    if (!id) {
      throw new Error('Team preset id must not be empty.')
    }
    const saved: TeamPreset = {
      ...input,
      id,
      participants: [...input.participants],
      updatedAt: new Date().toISOString(),
    }
    this.#storage.saveTeamPreset(saved)
    this.#onChange?.()
    return saved
  }

  deleteTeamPreset(id: string): boolean {
    const deleted = this.#storage.deleteTeamPreset(id)
    if (deleted) {
      this.#onChange?.()
    }
    return deleted
  }

  async dispose(): Promise<void> {
    const drivers = [...new Set(this.#drivers.values())]
    await Promise.all(drivers.map((d) => d.dispose().catch(() => undefined)))
  }
}
