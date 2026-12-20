import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { delimiter } from 'node:path'
import { Readable, Writable } from 'node:stream'
import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type InitializeResponse,
  type McpServer,
  type NewSessionResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type Stream,
} from '@agentclientprotocol/sdk'
import { evaluatePermission, normalizeToolKind, PermissionBroker } from './permissions.ts'
import {
  DEFAULT_IDLE_TTL_MS,
  getStandardSearchDirs,
  readBinaryVersion,
  resolveBinaryOnPath,
} from './presets.ts'
import type {
  AuthMethodInfo,
  ConfigOption,
  ConfigOptionChoice,
  HarnessCapabilities,
  HarnessConfig,
  HarnessDriver,
  HarnessProbeResult,
  HarnessSessionHandle,
  HarnessTransport,
  McpServerSpec,
  NormalizedAgentEvent,
  OpenSessionRequest,
  PermissionDecision,
  PermissionOption,
  PermissionPolicy,
  ProbeOptions,
  PromptTurnResult,
  TokenUsage,
} from './types.ts'

const EMPTY_CAPABILITIES: HarnessCapabilities = {
  multiTurn: true,
  loadSession: false,
  resumeSession: false,
  listSessions: false,
  forkSession: false,
  closeSession: false,
  nativeSteer: false,
  mcpStdio: true,
  mcpHttp: false,
  mcpSse: false,
  images: false,
  embeddedContext: false,
  additionalDirectories: false,
}

type LegacyModeState = {
  readonly currentModeId?: string
  readonly availableModes?: readonly { readonly id: string; readonly name: string; readonly description?: string | null }[]
}

type LegacyModelState = {
  readonly currentModelId?: string
  readonly availableModels?: readonly { readonly modelId: string; readonly name: string; readonly description?: string | null }[]
}

function flattenConfigOptionChoices(rawOptions: unknown): ConfigOptionChoice[] {
  if (!Array.isArray(rawOptions)) return []
  const choices: ConfigOptionChoice[] = []
  for (const item of rawOptions) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (Array.isArray(rec.options)) {
      const groupName = typeof rec.name === 'string' ? rec.name : typeof rec.group === 'string' ? rec.group : undefined
      for (const nested of rec.options) {
        if (!nested || typeof nested !== 'object') continue
        const n = nested as Record<string, unknown>
        if (typeof n.value === 'string') {
          choices.push({
            value: n.value,
            name: typeof n.name === 'string' ? n.name : n.value,
            description: typeof n.description === 'string' ? n.description : undefined,
            group: groupName,
          })
        }
      }
    } else if (typeof rec.value === 'string') {
      choices.push({
        value: rec.value,
        name: typeof rec.name === 'string' ? rec.name : rec.value,
        description: typeof rec.description === 'string' ? rec.description : undefined,
      })
    }
  }
  return choices
}

/**
 * Normalizes ACP `configOptions` (plus optional legacy `modes`/`models` states) into
 * category-indexed `ConfigOption[]`.
 */
export function normalizeAcpConfigOptions(
  raw: readonly SessionConfigOption[] | null | undefined,
  legacyModes?: LegacyModeState | null,
  legacyModels?: LegacyModelState | null,
): ConfigOption[] {
  const normalized: ConfigOption[] = []
  const seenCategories = new Set<string>()
  const seenIds = new Set<string>()

  if (Array.isArray(raw)) {
    for (const opt of raw) {
      if (!opt || typeof opt !== 'object') continue
      const rec = opt as Record<string, unknown>
      const id = typeof rec.id === 'string' ? rec.id : ''
      if (!id) continue
      const category = typeof rec.category === 'string' ? rec.category : undefined
      const typeRaw = typeof rec.type === 'string' ? rec.type : 'select'
      const type: ConfigOption['type'] =
        typeRaw === 'boolean' || typeRaw === 'string' ? typeRaw : 'select'
      const currentValue =
        typeof rec.currentValue === 'string'
          ? rec.currentValue
          : typeof rec.currentValue === 'boolean'
            ? String(rec.currentValue)
            : undefined

      normalized.push({
        id,
        name: typeof rec.name === 'string' ? rec.name : id,
        description: typeof rec.description === 'string' ? rec.description : undefined,
        category,
        type,
        currentValue,
        options: flattenConfigOptionChoices(rec.options),
      })
      seenIds.add(id)
      if (category) seenCategories.add(category)
    }
  }

  if (legacyModels?.availableModels?.length && !seenCategories.has('model') && !seenIds.has('model')) {
    normalized.push({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: legacyModels.currentModelId,
      options: legacyModels.availableModels.map((m) => ({
        value: m.modelId,
        name: m.name,
        description: m.description ?? undefined,
      })),
    })
  }

  if (legacyModes?.availableModes?.length && !seenCategories.has('mode') && !seenIds.has('mode')) {
    normalized.push({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: legacyModes.currentModeId,
      options: legacyModes.availableModes.map((m) => ({
        value: m.id,
        name: m.name,
        description: m.description ?? undefined,
      })),
    })
  }

  return normalized
}

/**
 * Resolves a `ConfigOption` by semantic `category` first (`model`, `thought_level`, `mode`),
 * then by exact `id`. This avoids cross-harness ID drift (`effort` vs `thinking` vs `reasoning_effort`).
 */
export function findConfigOption(
  options: readonly ConfigOption[],
  categoryOrId: string,
): ConfigOption | undefined {
  const byCategory = options.find((opt) => opt.category === categoryOrId)
  if (byCategory) return byCategory
  return options.find((opt) => opt.id === categoryOrId)
}

/** Normalizes ACP `initialize` response capabilities into `HarnessCapabilities`. */
export function normalizeAcpCapabilities(init: InitializeResponse): HarnessCapabilities {
  const caps = (init.agentCapabilities ?? {}) as Record<string, unknown>
  const mcp = (caps.mcpCapabilities ?? {}) as Record<string, unknown>
  const prompt = (caps.promptCapabilities ?? {}) as Record<string, unknown>
  const sess = (caps.sessionCapabilities ?? caps.session_capabilities ?? {}) as Record<string, unknown>

  return {
    multiTurn: true,
    loadSession: Boolean(caps.loadSession ?? caps.load_session ?? sess.load),
    resumeSession: Boolean(sess.resume),
    listSessions: Boolean(sess.list),
    forkSession: Boolean(sess.fork),
    closeSession: Boolean(sess.close),
    nativeSteer: false,
    mcpStdio: true,
    mcpHttp: Boolean(mcp.http),
    mcpSse: Boolean(mcp.sse),
    images: Boolean(prompt.image),
    embeddedContext: Boolean(prompt.embeddedContext),
    additionalDirectories: Boolean(sess.additionalDirectories),
  }
}

function extractTextFromContent(content: unknown): string {
  if (!content || typeof content !== 'object') return ''
  const rec = content as Record<string, unknown>
  if (rec.type === 'text' && typeof rec.text === 'string') {
    return rec.text
  }
  if (typeof rec.text === 'string') {
    return rec.text
  }
  return ''
}

function extractLocations(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      out.push(item)
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>
      if (typeof rec.path === 'string') {
        out.push(typeof rec.line === 'number' ? `${rec.path}:${rec.line}` : rec.path)
      }
    }
  }
  return out.length > 0 ? out : undefined
}

function extractDiffText(rawContent: unknown): string | undefined {
  if (!Array.isArray(rawContent)) return undefined
  const parts: string[] = []
  for (const item of rawContent) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (rec.type === 'diff' && typeof rec.path === 'string') {
      const oldText = typeof rec.oldText === 'string' ? rec.oldText : ''
      const newText = typeof rec.newText === 'string' ? rec.newText : ''
      parts.push(`--- ${rec.path}\n+++ ${rec.path}\n- ${oldText.slice(0, 400)}\n+ ${newText.slice(0, 400)}`)
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

function normalizeToolStatus(raw: unknown): 'pending' | 'in_progress' | 'completed' | 'failed' {
  if (raw === 'in_progress' || raw === 'completed' || raw === 'failed' || raw === 'pending') {
    return raw
  }
  return 'pending'
}

function parseFiniteNonNegative(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined
}

/** Parses experimental ACP `PromptResponse.usage` into a normalized `TokenUsage` (tokens only; no cost). */
export function normalizeAcpPromptUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  const inputTokens = parseFiniteNonNegative(rec.inputTokens)
  const outputTokens = parseFiniteNonNegative(rec.outputTokens)
  const thoughtTokens = parseFiniteNonNegative(rec.thoughtTokens)
  const cachedReadTokens = parseFiniteNonNegative(rec.cachedReadTokens)
  const cachedWriteTokens = parseFiniteNonNegative(rec.cachedWriteTokens)
  const explicitTotal = parseFiniteNonNegative(rec.totalTokens)

  const hasComponent =
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    thoughtTokens !== undefined ||
    cachedReadTokens !== undefined ||
    cachedWriteTokens !== undefined

  if (!hasComponent && explicitTotal === undefined) {
    return undefined
  }

  const totalTokens =
    explicitTotal ??
    (inputTokens ?? 0) +
      (outputTokens ?? 0) +
      (thoughtTokens ?? 0) +
      (cachedReadTokens ?? 0) +
      (cachedWriteTokens ?? 0)

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    totalTokens,
  }
}

/** Normalizes an ACP `session/update` notification into a `NormalizedAgentEvent`. */
export function normalizeAcpUpdate(notification: SessionNotification): NormalizedAgentEvent | undefined {
  const timestamp = new Date().toISOString()
  const update = notification.update as Record<string, unknown> | undefined
  if (!update || typeof update !== 'object') return undefined

  const kind = update.sessionUpdate
  if (kind === 'agent_message_chunk') {
    const text = extractTextFromContent(update.content)
    return text ? { type: 'message_chunk', text, timestamp } : undefined
  }
  if (kind === 'agent_thought_chunk') {
    const text = extractTextFromContent(update.content)
    return text ? { type: 'thought_chunk', text, timestamp } : undefined
  }
  if (kind === 'tool_call') {
    const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : 'unknown'
    return {
      type: 'tool_call',
      toolCallId,
      title: typeof update.title === 'string' ? update.title : toolCallId,
      kind: normalizeToolKind(typeof update.kind === 'string' ? update.kind : undefined),
      status: normalizeToolStatus(update.status),
      rawInput: update.rawInput,
      locations: extractLocations(update.locations),
      timestamp,
    }
  }
  if (kind === 'tool_call_update') {
    const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : 'unknown'
    return {
      type: 'tool_call_update',
      toolCallId,
      title: typeof update.title === 'string' ? update.title : undefined,
      kind: typeof update.kind === 'string' ? normalizeToolKind(update.kind) : undefined,
      status: typeof update.status === 'string' ? normalizeToolStatus(update.status) : undefined,
      rawOutput: update.rawOutput,
      diff: extractDiffText(update.content),
      timestamp,
    }
  }
  if (kind === 'plan') {
    const rawEntries = Array.isArray(update.entries) ? update.entries : []
    const entries = rawEntries
      .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
      .map((e) => ({
        content: typeof e.content === 'string' ? e.content : '',
        status: typeof e.status === 'string' ? e.status : 'pending',
        priority: typeof e.priority === 'string' ? e.priority : undefined,
      }))
    return { type: 'plan', entries, timestamp }
  }
  if (kind === 'config_option_update') {
    const rawOptions = Array.isArray(update.configOptions)
      ? (update.configOptions as SessionConfigOption[])
      : []
    return {
      type: 'config_options_updated',
      configOptions: normalizeAcpConfigOptions(rawOptions),
      timestamp,
    }
  }
  if (kind === 'usage_update') {
    const contextUsed = parseFiniteNonNegative(update.used)
    const contextSize = parseFiniteNonNegative(update.size)
    if (contextUsed === undefined && contextSize === undefined) {
      return undefined
    }
    return {
      type: 'usage_update',
      usage: {
        ...(contextUsed !== undefined ? { contextUsed } : {}),
        ...(contextSize !== undefined ? { contextSize } : {}),
      },
      timestamp,
    }
  }
  return undefined
}

/** Converts our normalized `McpServerSpec` into an ACP `McpServer` wire entry. */
export function mapMcpServerToAcp(spec: McpServerSpec): McpServer {
  if (spec.type === 'stdio') {
    return {
      name: spec.name,
      command: spec.command,
      args: [...spec.args],
      env: Object.entries(spec.env ?? {}).map(([name, value]) => ({ name, value })),
    }
  }
  return {
    type: 'http',
    name: spec.name,
    url: spec.url,
    headers: Object.entries(spec.headers ?? {}).map(([name, value]) => ({ name, value })),
  }
}

function mapPermissionOptions(raw: RequestPermissionRequest['options']): PermissionOption[] {
  return raw.map((opt) => ({
    optionId: opt.optionId,
    name: opt.name,
    kind: opt.kind,
  }))
}

function toAcpPermissionResponse(decision: PermissionDecision): RequestPermissionResponse {
  if (decision.outcome === 'selected') {
    return { outcome: { outcome: 'selected', optionId: decision.optionId } }
  }
  return { outcome: { outcome: 'cancelled' } }
}

interface SessionListener {
  readonly harnessId: string
  readonly permissionPolicy: PermissionPolicy
  readonly onEvent?: (event: NormalizedAgentEvent) => void
  readonly onPermissionRequest?: (request: import('./types.ts').PermissionRequest) => Promise<PermissionDecision>
  readonly onConfigOptions?: (options: ConfigOption[]) => void
  onChunk?: (text: string) => void
  onUsage?: (usage: TokenUsage) => void
}

interface PooledAcpProcess {
  readonly key: string
  readonly harnessId: string
  readonly child?: ChildProcess
  readonly connection: ClientConnection
  readonly initResponse: InitializeResponse
  readonly capabilities: HarnessCapabilities
  readonly listeners: Map<string, SessionListener>
  readonly idleTtlMs: number
  stderrLines: string[]
  activeSessions: number
  idleTimer?: ReturnType<typeof setTimeout>
  disposed: boolean
}

export interface AcpSpawnResult {
  readonly stream: Stream
  readonly child?: ChildProcess
  readonly getStderr: () => string
  readonly terminate: () => Promise<void>
}

export type AcpTransportFactory = (
  command: string,
  args: readonly string[],
  env: Record<string, string>,
  cwd?: string,
) => Promise<AcpSpawnResult>

export interface AcpDriverOptions {
  readonly transport?: HarnessTransport
  readonly permissionBroker?: PermissionBroker
  readonly transportFactory?: AcpTransportFactory
  readonly probeTimeoutMs?: number
  readonly clientInfo?: { readonly name: string; readonly version: string }
}

async function terminateChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  try {
    child.stdin?.end()
  } catch {
    // ignore
  }
  const exited = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 1500)
    timer.unref?.()
    child.once('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
  if (exited || child.exitCode !== null || child.signalCode !== null) return
  try {
    child.kill('SIGTERM')
  } catch {
    // ignore
  }
  const terminated = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 1500)
    timer.unref?.()
    child.once('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
  if (!terminated && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
  }
}

const defaultStdioTransportFactory: AcpTransportFactory = async (command, args, env, cwd) => {
  const child = spawn(command, [...args], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const stderrLines: string[] = []
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    stderrLines.push(chunk)
    if (stderrLines.length > 50) {
      stderrLines.shift()
    }
  })

  if (!child.stdin || !child.stdout) {
    await terminateChildProcess(child)
    throw new Error(`ACP subprocess "${command}" did not expose stdio pipes`)
  }

  const writable = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>
  const readable = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
  const stream = ndJsonStream(writable, readable)

  return {
    stream,
    child,
    getStderr: () => stderrLines.join('').trim(),
    terminate: () => terminateChildProcess(child),
  }
}

function buildProcessEnv(extraEnv?: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') env[k] = v
  }
  env.PATH = getStandardSearchDirs().join(delimiter)
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      env[k] = v
    }
  }
  return env
}

function hashPoolKey(harnessId: string, command: string, args: readonly string[], env?: Readonly<Record<string, string>>): string {
  const h = createHash('sha256')
  h.update(harnessId)
  h.update('\0')
  h.update(command)
  h.update('\0')
  h.update(JSON.stringify(args))
  if (env) {
    const sorted = Object.keys(env)
      .sort()
      .map((k) => [k, env[k]])
    h.update('\0')
    h.update(JSON.stringify(sorted))
  }
  return h.digest('hex').slice(0, 16)
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

function redactSensitiveText(text: string, secretValues: readonly string[] = []): string {
  if (!text) return text
  let redacted = text
    .replace(/\bdshb_[0-9a-f]{48}\b/gi, '[REDACTED_TOKEN]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
  for (const secret of secretValues) {
    if (secret.length >= 6) {
      redacted = redacted.split(secret).join('[REDACTED]')
    }
  }
  return redacted
}

function collectSecretValues(env?: Readonly<Record<string, string>>): string[] {
  if (!env) return []
  const values: string[] = []
  for (const value of Object.values(env)) {
    if (typeof value === 'string' && value.length >= 6) {
      values.push(value)
    }
  }
  return values
}

/**
 * Universal ACP (`acp-stdio` and extensible `acp-http`) `HarnessDriver`.
 *
 * Features:
 * - Warm process pool with concurrent-acquire deduplication, idle TTL eviction, and crash cleanup
 * - Single-writer per-session turn queue (`follow_up` + `interrupt_and_reprompt`)
 * - Category-based `configOptions` resolution (`model`, `thought_level`, `mode`)
 * - Universal `ToolKind` permission bridging via `PermissionBroker` (single-enqueue)
 * - Non-destructive read-only `probe()` (initialize + optional ephemeral session/new) with stderr redaction
 */
export class AcpDriver implements HarnessDriver {
  readonly transport: HarnessTransport
  readonly permissionBroker: PermissionBroker
  readonly #transportFactory: AcpTransportFactory
  readonly #probeTimeoutMs: number
  readonly #clientInfo: { readonly name: string; readonly version: string }
  readonly #pool = new Map<string, PooledAcpProcess>()
  readonly #acquiring = new Map<string, Promise<PooledAcpProcess>>()
  #disposed = false

  constructor(options: AcpDriverOptions = {}) {
    this.transport = options.transport ?? 'acp-stdio'
    this.permissionBroker = options.permissionBroker ?? new PermissionBroker()
    this.#transportFactory = options.transportFactory ?? defaultStdioTransportFactory
    this.#probeTimeoutMs = options.probeTimeoutMs ?? 12_000
    this.#clientInfo = options.clientInfo ?? { name: 'dsh-swarm', version: '0.1.0' }
  }

  async probe(config: HarnessConfig, options: ProbeOptions = {}): Promise<HarnessProbeResult> {
    const startedAt = Date.now()
    const probedAt = new Date().toISOString()

    if (config.transport === 'acp-http') {
      return {
        harnessId: config.id,
        status: config.url ? 'unknown' : 'error',
        probedAt,
        capabilities: EMPTY_CAPABILITIES,
        authMethods: [],
        configOptions: [],
        error: config.url
          ? 'ACP HTTP transport probing requires a configured remote ACP HTTP endpoint (not yet connected in M1).'
          : 'Missing URL for acp-http harness.',
        latencyMs: Date.now() - startedAt,
      }
    }

    const rawCommand = config.command?.trim()
    if (!rawCommand) {
      return {
        harnessId: config.id,
        status: 'error',
        probedAt,
        capabilities: EMPTY_CAPABILITIES,
        authMethods: [],
        configOptions: [],
        error: 'Missing command for acp-stdio harness.',
        latencyMs: Date.now() - startedAt,
      }
    }

    const binaryPath =
      this.#transportFactory === defaultStdioTransportFactory
        ? await resolveBinaryOnPath(rawCommand)
        : rawCommand

    if (!binaryPath) {
      return {
        harnessId: config.id,
        status: 'missing',
        probedAt,
        capabilities: EMPTY_CAPABILITIES,
        authMethods: [],
        configOptions: [],
        error: `Executable "${rawCommand}" not found on PATH.`,
        latencyMs: Date.now() - startedAt,
      }
    }

    const version =
      this.#transportFactory === defaultStdioTransportFactory && rawCommand !== 'npx' && rawCommand !== 'uvx'
        ? await readBinaryVersion(binaryPath, ['--version'], 4000)
        : undefined

    let spawned: AcpSpawnResult | undefined
    let connection: ClientConnection | undefined
    const secretValues = [
      ...collectSecretValues(options.env),
      ...config.env
        .map((e) => e.value)
        .filter((v): v is string => typeof v === 'string' && v.length >= 6),
    ]
    const safeStderr = (): string | undefined => {
      const raw = spawned?.getStderr()
      return raw ? redactSensitiveText(raw, secretValues) : undefined
    }

    try {
      const env = buildProcessEnv(options.env)
      spawned = await this.#transportFactory(binaryPath, config.args, env, options.cwd)
      const collectedConfigOptions: ConfigOption[] = []

      const app = client()
        .onNotification('session/update', ({ params }) => {
          const ev = normalizeAcpUpdate(params)
          if (ev?.type === 'config_options_updated') {
            collectedConfigOptions.splice(0, collectedConfigOptions.length, ...ev.configOptions)
          }
        })
        .onRequest('session/request_permission', async () => ({
          outcome: { outcome: 'cancelled' },
        }))

      connection = app.connect(spawned.stream)

      const init = await withTimeout(
        connection.agent.request<InitializeResponse>('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: this.#clientInfo,
        }),
        this.#probeTimeoutMs,
        `${config.id} ACP initialize`,
      )

      const capabilities = normalizeAcpCapabilities(init)
      const authMethods: AuthMethodInfo[] = (init.authMethods ?? []).map((m) => ({
        id: m.id,
        name: m.name,
        description: m.description ?? undefined,
      }))

      let configOptions: ConfigOption[] = []

      if (options.deep) {
        const probeCwd = options.cwd ?? tmpdir()
        try {
          const newSession = await withTimeout(
            connection.agent.request('session/new', {
              cwd: probeCwd,
              mcpServers: [],
            }),
            this.#probeTimeoutMs,
            `${config.id} ACP session/new (probe)`,
          )
          const rawRec = newSession as unknown as Record<string, unknown>
          configOptions = normalizeAcpConfigOptions(
            newSession.configOptions,
            newSession.modes,
            rawRec.models as LegacyModelState | undefined,
          )
          if (configOptions.length === 0 && collectedConfigOptions.length > 0) {
            configOptions = [...collectedConfigOptions]
          }

          const sessCaps = ((init.agentCapabilities ?? {}) as Record<string, unknown>).sessionCapabilities as
            | Record<string, unknown>
            | undefined
          if (sessCaps && 'delete' in sessCaps) {
            await connection.agent
              .request('session/delete', { sessionId: newSession.sessionId })
              .catch(() => undefined)
          } else if (capabilities.closeSession) {
            await connection.agent
              .request('session/close', { sessionId: newSession.sessionId })
              .catch(() => undefined)
          }
        } catch (deepErr) {
          const msg = redactSensitiveText(deepErr instanceof Error ? deepErr.message : String(deepErr), secretValues)
          if (/auth|login|unauth|credential|api.?key/i.test(msg)) {
            return {
              harnessId: config.id,
              status: 'unauthenticated',
              probedAt,
              binaryPath,
              version,
              agentName: init.agentInfo?.name,
              agentVersion: init.agentInfo?.version,
              protocolVersion: init.protocolVersion,
              capabilities,
              authMethods,
              configOptions,
              error: msg,
              stderr: safeStderr(),
              latencyMs: Date.now() - startedAt,
            }
          }
        }
      }

      return {
        harnessId: config.id,
        status: 'ready',
        probedAt,
        binaryPath,
        version,
        agentName: init.agentInfo?.name,
        agentVersion: init.agentInfo?.version,
        protocolVersion: init.protocolVersion,
        capabilities,
        authMethods,
        configOptions,
        stderr: safeStderr(),
        latencyMs: Date.now() - startedAt,
      }
    } catch (error) {
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error), secretValues)
      return {
        harnessId: config.id,
        status: /auth|login|unauth/i.test(message) ? 'unauthenticated' : 'error',
        probedAt,
        binaryPath,
        version,
        capabilities: EMPTY_CAPABILITIES,
        authMethods: [],
        configOptions: [],
        error: message,
        stderr: safeStderr(),
        latencyMs: Date.now() - startedAt,
      }
    } finally {
      try {
        connection?.close()
      } catch {
        // ignore
      }
      if (spawned) {
        await spawned.terminate().catch(() => undefined)
      }
    }
  }

  async openSession(request: OpenSessionRequest): Promise<HarnessSessionHandle> {
    if (request.config.transport === 'acp-http') {
      throw new Error('ACP HTTP remote transport is not implemented in M1 yet.')
    }

    const mergedEnv =
      request.env || request.extraEnv
        ? { ...(request.env ?? {}), ...(request.extraEnv ?? {}) }
        : undefined
    const effectiveConfig: HarnessConfig =
      request.extraArgs && request.extraArgs.length > 0
        ? { ...request.config, args: [...request.config.args, ...request.extraArgs] }
        : request.config

    const pooled = await this.#acquireProcess(effectiveConfig, mergedEnv, request.cwd)
    pooled.activeSessions += 1
    if (pooled.idleTimer) {
      clearTimeout(pooled.idleTimer)
      pooled.idleTimer = undefined
    }

    const mcpServers: McpServer[] = []
    if (request.mcpServers) {
      for (const spec of request.mcpServers) {
        if (spec.type === 'http' && !pooled.capabilities.mcpHttp) {
          continue
        }
        mcpServers.push(mapMcpServerToAcp(spec))
      }
    }

    let sessionId = ''
    let cachedConfigOptions: ConfigOption[] = []
    const resumeId = request.resumeExternalSessionId ?? request.resumeSessionId

    const extractSessionConfigOptions = (res: unknown): ConfigOption[] => {
      const rec = (res && typeof res === 'object' ? res : {}) as Record<string, unknown>
      return normalizeAcpConfigOptions(
        rec.configOptions as readonly SessionConfigOption[] | undefined,
        rec.modes as LegacyModeState | undefined,
        rec.models as LegacyModelState | undefined,
      )
    }

    const openViaNew = async (): Promise<void> => {
      const res: NewSessionResponse = await pooled.connection.agent.request('session/new', {
        cwd: request.cwd,
        mcpServers,
      })
      sessionId = res.sessionId
      cachedConfigOptions = extractSessionConfigOptions(res)
    }

    try {
      if (resumeId) {
        let resumed = false
        if (pooled.capabilities.resumeSession) {
          try {
            const res = await pooled.connection.agent.request('session/resume', {
              sessionId: resumeId,
              cwd: request.cwd,
              mcpServers,
            })
            sessionId = resumeId
            cachedConfigOptions = extractSessionConfigOptions(res)
            resumed = true
          } catch {
            // Fall through to session/load or session/new
          }
        }
        if (!resumed && pooled.capabilities.loadSession) {
          try {
            // Install a temporary replay-only listener so config_option_update is captured
            // while historical message/tool replay chunks are not emitted as live turn output.
            const replayCaptured: ConfigOption[] = []
            pooled.listeners.set(resumeId, {
              harnessId: request.config.id,
              permissionPolicy: request.permissionPolicy ?? request.config.defaultPermissionPolicy,
              onConfigOptions: (opts) => {
                replayCaptured.splice(0, replayCaptured.length, ...opts)
              },
            })
            try {
              const res = await pooled.connection.agent.request('session/load', {
                sessionId: resumeId,
                cwd: request.cwd,
                mcpServers,
              })
              sessionId = resumeId
              cachedConfigOptions = extractSessionConfigOptions(res)
              if (cachedConfigOptions.length === 0 && replayCaptured.length > 0) {
                cachedConfigOptions = [...replayCaptured]
              }
              resumed = true
            } finally {
              pooled.listeners.delete(resumeId)
            }
          } catch {
            // Fall through to session/new
          }
        }
        if (!resumed) {
          await openViaNew()
        }
      } else {
        await openViaNew()
      }
    } catch (error) {
      pooled.activeSessions = Math.max(0, pooled.activeSessions - 1)
      this.#scheduleIdleEviction(pooled)
      throw error
    }

    const listener: SessionListener = {
      harnessId: request.config.id,
      permissionPolicy: request.permissionPolicy ?? request.config.defaultPermissionPolicy,
      onEvent: request.onEvent,
      onPermissionRequest: request.onPermissionRequest,
      onConfigOptions: (opts) => {
        cachedConfigOptions = [...opts]
      },
    }
    pooled.listeners.set(sessionId, listener)

    const applyConfigOption = async (categoryOrId: string, value: string): Promise<readonly ConfigOption[]> => {
      const matched = findConfigOption(cachedConfigOptions, categoryOrId)
      const targetId = matched?.id ?? categoryOrId
      try {
        const res = await pooled.connection.agent.request('session/set_config_option', {
          sessionId,
          configId: targetId,
          value,
        })
        if (res.configOptions) {
          cachedConfigOptions = normalizeAcpConfigOptions(res.configOptions)
        }
        return cachedConfigOptions
      } catch (err) {
        if (categoryOrId === 'mode' || matched?.category === 'mode') {
          await pooled.connection.agent.request('session/set_mode', {
            sessionId,
            modeId: value,
          })
          return cachedConfigOptions
        }
        throw err
      }
    }

    // Apply requested or configured defaults (best-effort; accept both M2 `*Id` and M1 names)
    const initialModel = request.modelId ?? request.model ?? request.config.defaultModel
    const initialEffort = request.effortId ?? request.effort ?? request.config.defaultEffort
    const initialMode = request.modeId ?? request.mode ?? request.config.defaultMode
    if (initialMode && findConfigOption(cachedConfigOptions, 'mode')) {
      await applyConfigOption('mode', initialMode).catch(() => undefined)
    }
    if (initialModel && findConfigOption(cachedConfigOptions, 'model')) {
      await applyConfigOption('model', initialModel).catch(() => undefined)
    }
    if (initialEffort && findConfigOption(cachedConfigOptions, 'thought_level')) {
      await applyConfigOption('thought_level', initialEffort).catch(() => undefined)
    }

    // Single-writer turn queue per session
    let turnTail: Promise<unknown> = Promise.resolve()
    let inFlight = false
    let closed = false

    const executePrompt = async (text: string, signal?: AbortSignal): Promise<PromptTurnResult> => {
      if (closed) {
        throw new Error(`ACP session "${sessionId}" is closed`)
      }

      const run = async (): Promise<PromptTurnResult> => {
        if (closed || signal?.aborted) {
          return { stopReason: 'cancelled', text: '' }
        }
        inFlight = true
        const chunks: string[] = []
        let latestContext: Pick<TokenUsage, 'contextUsed' | 'contextSize'> | undefined
        listener.onChunk = (chunk) => chunks.push(chunk)
        listener.onUsage = (usage) => {
          if (usage.contextUsed !== undefined || usage.contextSize !== undefined) {
            latestContext = {
              ...(usage.contextUsed !== undefined ? { contextUsed: usage.contextUsed } : {}),
              ...(usage.contextSize !== undefined ? { contextSize: usage.contextSize } : {}),
            }
          }
        }
        request.onEvent?.({ type: 'turn_start', timestamp: new Date().toISOString() })

        const onAbort = (): void => {
          void pooled.connection.agent.notify('session/cancel', { sessionId }).catch(() => undefined)
          this.permissionBroker.cancelSession(sessionId, 'aborted')
        }
        signal?.addEventListener('abort', onAbort, { once: true })

        try {
          const response = await pooled.connection.agent.request('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text }],
          })
          const turnTokens = normalizeAcpPromptUsage((response as { usage?: unknown }).usage)
          const usage: TokenUsage | undefined =
            turnTokens || latestContext
              ? {
                  ...(turnTokens ?? {}),
                  ...(latestContext ?? {}),
                }
              : undefined
          const result: PromptTurnResult = {
            stopReason: response.stopReason,
            text: chunks.join(''),
            ...(usage ? { usage } : {}),
          }
          request.onEvent?.({
            type: 'turn_end',
            stopReason: response.stopReason,
            ...(usage ? { usage } : {}),
            timestamp: new Date().toISOString(),
          })
          return result
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          const wasCancelled = Boolean(signal?.aborted) || /cancel/i.test(message)
          const stopReason = wasCancelled ? 'cancelled' : 'error'
          request.onEvent?.({
            type: 'turn_end',
            stopReason,
            error: wasCancelled ? undefined : message,
            ...(latestContext ? { usage: latestContext } : {}),
            timestamp: new Date().toISOString(),
          })
          return {
            stopReason,
            text: chunks.join(''),
            error: wasCancelled ? undefined : message,
            ...(latestContext ? { usage: latestContext } : {}),
          }
        } finally {
          signal?.removeEventListener('abort', onAbort)
          listener.onChunk = undefined
          listener.onUsage = undefined
          inFlight = false
        }
      }

      const scheduled = turnTail.then(run, run)
      turnTail = scheduled.then(
        () => undefined,
        () => undefined,
      )
      return scheduled
    }

    const cancelActive = async (): Promise<void> => {
      if (closed) return
      this.permissionBroker.cancelSession(sessionId, 'cancelled')
      await pooled.connection.agent.notify('session/cancel', { sessionId }).catch(() => undefined)
    }

    const handle: HarnessSessionHandle = {
      sessionId,
      harnessId: request.config.id,
      cwd: request.cwd,
      configOptions: () => cachedConfigOptions,
      prompt: (text, signal) => executePrompt(text, signal),
      steer: async (text, mode = 'interrupt_and_reprompt') => {
        if (closed) throw new Error(`ACP session "${sessionId}" is closed`)
        if (mode === 'follow_up') {
          void executePrompt(text).catch(() => undefined)
          return
        }
        // ACP v1 does not standardize non-abortive mid-turn steer yet: cancel active turn & reprompt
        if (inFlight) {
          await cancelActive()
          await turnTail.catch(() => undefined)
        }
        if (!closed) {
          void executePrompt(text).catch(() => undefined)
        }
      },
      cancel: cancelActive,
      setConfigOption: applyConfigOption,
      close: async () => {
        if (closed) return
        closed = true
        this.permissionBroker.cancelSession(sessionId, 'closed')
        pooled.listeners.delete(sessionId)
        if (pooled.capabilities.closeSession && !pooled.disposed) {
          await pooled.connection.agent
            .request('session/close', { sessionId })
            .catch(() => undefined)
        }
        pooled.activeSessions = Math.max(0, pooled.activeSessions - 1)
        this.#scheduleIdleEviction(pooled)
      },
    }

    return handle
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    this.permissionBroker.cancelAll('driver_disposed')
    const entries = [...this.#pool.values()]
    this.#pool.clear()
    await Promise.all(entries.map((entry) => this.#destroyProcess(entry)))
  }

  /** Exposed for tests & diagnostics: number of warm ACP processes currently pooled. */
  pooledProcessCount(): number {
    return this.#pool.size
  }

  async #acquireProcess(
    config: HarnessConfig,
    extraEnv: Readonly<Record<string, string>> | undefined,
    cwd: string,
  ): Promise<PooledAcpProcess> {
    if (this.#disposed) {
      throw new Error('AcpDriver has been disposed.')
    }
    const rawCommand = config.command?.trim()
    if (!rawCommand) {
      throw new Error(`Harness "${config.id}" has no command configured.`)
    }
    const binaryPath =
      this.#transportFactory === defaultStdioTransportFactory
        ? await resolveBinaryOnPath(rawCommand)
        : rawCommand
    if (!binaryPath) {
      throw new Error(`Executable "${rawCommand}" not found on PATH for harness "${config.id}".`)
    }

    const key = hashPoolKey(config.id, binaryPath, config.args, extraEnv)
    const existing = this.#pool.get(key)
    if (existing && !existing.disposed && !existing.connection.signal.aborted) {
      return existing
    }

    const inFlightAcquire = this.#acquiring.get(key)
    if (inFlightAcquire) {
      return inFlightAcquire
    }

    const acquirePromise = this.#spawnPooledProcess(key, config, binaryPath, extraEnv, cwd)
    this.#acquiring.set(key, acquirePromise)
    try {
      return await acquirePromise
    } finally {
      if (this.#acquiring.get(key) === acquirePromise) {
        this.#acquiring.delete(key)
      }
    }
  }

  async #spawnPooledProcess(
    key: string,
    config: HarnessConfig,
    binaryPath: string,
    extraEnv: Readonly<Record<string, string>> | undefined,
    cwd: string,
  ): Promise<PooledAcpProcess> {
    const env = buildProcessEnv(extraEnv)
    const spawned = await this.#transportFactory(binaryPath, config.args, env, cwd)
    if (this.#disposed) {
      await spawned.terminate().catch(() => undefined)
      throw new Error('AcpDriver has been disposed.')
    }
    const listeners = new Map<string, SessionListener>()

    const app = client()
      .onNotification('session/update', ({ params }) => {
        const listener = listeners.get(params.sessionId)
        if (!listener) return
        const event = normalizeAcpUpdate(params)
        if (!event) return
        if (event.type === 'message_chunk') {
          listener.onChunk?.(event.text)
        } else if (event.type === 'config_options_updated') {
          listener.onConfigOptions?.([...event.configOptions])
        } else if (event.type === 'usage_update') {
          listener.onUsage?.(event.usage)
        }
        listener.onEvent?.(event)
      })
      .onRequest('session/request_permission', async ({ params, signal }) => {
        const listener = listeners.get(params.sessionId)
        const options = mapPermissionOptions(params.options)
        const toolCall = params.toolCall
        const toolKind = normalizeToolKind(toolCall.kind ?? undefined)
        const title = toolCall.title ?? toolCall.toolCallId

        if (!listener) {
          return { outcome: { outcome: 'cancelled' } }
        }

        // Single-enqueue rule: when the caller supplies `onPermissionRequest` (e.g. SwarmOrchestrator
        // or ExternalHarnessAgent), evaluate auto-policies directly here and delegate interactive
        // requests straight to the caller without double-enqueuing in AcpDriver's own PermissionBroker.
        if (listener.onPermissionRequest) {
          if (signal.aborted) {
            return { outcome: { outcome: 'cancelled' } }
          }
          const evaluation = evaluatePermission(listener.permissionPolicy, toolKind, options)
          if (evaluation.action === 'auto') {
            return toAcpPermissionResponse(evaluation.decision)
          }

          const permReq: import('./types.ts').PermissionRequest = {
            requestId: `perm_${randomUUID()}`,
            harnessId: listener.harnessId,
            sessionId: params.sessionId,
            toolCallId: toolCall.toolCallId,
            title,
            toolKind,
            rawInput: toolCall.rawInput,
            options,
            createdAt: new Date().toISOString(),
          }
          listener.onEvent?.({
            type: 'permission_requested',
            request: permReq,
            timestamp: permReq.createdAt,
          })

          const decision = await new Promise<PermissionDecision>((resolveDecision) => {
            let done = false
            const finish = (d: PermissionDecision): void => {
              if (done) return
              done = true
              signal.removeEventListener('abort', onAbort)
              resolveDecision(d)
            }
            const onAbort = (): void => finish({ outcome: 'cancelled', reason: 'aborted' })
            signal.addEventListener('abort', onAbort, { once: true })
            void listener.onPermissionRequest!(permReq).then(
              (d) => finish(d),
              () => finish({ outcome: 'cancelled', reason: 'handler_error' }),
            )
          })

          listener.onEvent?.({
            type: 'permission_resolved',
            requestId: permReq.requestId,
            decision,
            timestamp: new Date().toISOString(),
          })
          return toAcpPermissionResponse(decision)
        }

        const decision = await this.permissionBroker.request(
          {
            harnessId: listener.harnessId,
            sessionId: params.sessionId,
            toolCallId: toolCall.toolCallId,
            title,
            toolKind,
            rawInput: toolCall.rawInput,
            options,
          },
          listener.permissionPolicy,
          {
            signal,
            onPending: (req) => {
              listener.onEvent?.({
                type: 'permission_requested',
                request: req,
                timestamp: req.createdAt,
              })
            },
            onResolved: (requestId, d) => {
              listener.onEvent?.({
                type: 'permission_resolved',
                requestId,
                decision: d,
                timestamp: new Date().toISOString(),
              })
            },
          },
        )
        return toAcpPermissionResponse(decision)
      })

    const connection = app.connect(spawned.stream)

    try {
      const initResponse = await withTimeout(
        connection.agent.request<InitializeResponse>('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: this.#clientInfo,
        }),
        this.#probeTimeoutMs,
        `${config.id} ACP initialize`,
      )

      if (this.#disposed) {
        throw new Error('AcpDriver has been disposed.')
      }

      const entry: PooledAcpProcess = {
        key,
        harnessId: config.id,
        child: spawned.child,
        connection,
        initResponse,
        capabilities: normalizeAcpCapabilities(initResponse),
        listeners,
        idleTtlMs: config.idleTtlMs > 0 ? config.idleTtlMs : DEFAULT_IDLE_TTL_MS,
        stderrLines: [],
        activeSessions: 0,
        disposed: false,
      }

      this.#pool.set(key, entry)

      const onClosed = (): void => {
        if (this.#pool.get(key) === entry) {
          this.#pool.delete(key)
        }
        entry.disposed = true
        for (const sid of entry.listeners.keys()) {
          this.permissionBroker.cancelSession(sid, 'process_exited')
        }
      }
      spawned.child?.once('exit', onClosed)
      void connection.closed.then(onClosed, onClosed)

      return entry
    } catch (error) {
      connection.close()
      await spawned.terminate().catch(() => undefined)
      throw error
    }
  }

  #scheduleIdleEviction(entry: PooledAcpProcess): void {
    if (entry.disposed || entry.activeSessions > 0) return
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    entry.idleTimer = setTimeout(() => {
      if (entry.activeSessions === 0 && !entry.disposed) {
        if (this.#pool.get(entry.key) === entry) {
          this.#pool.delete(entry.key)
        }
        void this.#destroyProcess(entry)
      }
    }, entry.idleTtlMs)
    entry.idleTimer.unref?.()
  }

  async #destroyProcess(entry: PooledAcpProcess): Promise<void> {
    if (entry.disposed) return
    entry.disposed = true
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
    try {
      entry.connection.close()
    } catch {
      // ignore
    }
    if (entry.child) {
      await terminateChildProcess(entry.child)
    }
  }
}
