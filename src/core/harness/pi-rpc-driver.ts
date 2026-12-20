import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { delimiter } from 'node:path'
import { normalizeToolKind } from './permissions.ts'
import {
  DEFAULT_IDLE_TTL_MS,
  getStandardSearchDirs,
  readBinaryVersion,
  resolveBinaryOnPath,
} from './presets.ts'
import type {
  ConfigOption,
  ConfigOptionChoice,
  HarnessCapabilities,
  HarnessConfig,
  HarnessDriver,
  HarnessProbeResult,
  HarnessSessionHandle,
  HarnessTransport,
  NormalizedAgentEvent,
  OpenSessionRequest,
  ProbeOptions,
  PromptTurnResult,
  TokenUsage,
} from './types.ts'

const PI_RPC_CAPABILITIES: HarnessCapabilities = {
  multiTurn: true,
  loadSession: false,
  resumeSession: true,
  listSessions: false,
  forkSession: true,
  closeSession: true,
  nativeSteer: true,
  mcpStdio: true,
  mcpHttp: true,
  mcpSse: false,
  images: true,
  embeddedContext: false,
  additionalDirectories: false,
}

const DEFAULT_THINKING_LEVELS: readonly ConfigOptionChoice[] = [
  { value: 'off', name: 'Off' },
  { value: 'minimal', name: 'Minimal' },
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'high', name: 'High' },
  { value: 'xhigh', name: 'Extra High' },
  { value: 'max', name: 'Max' },
]

interface RpcResponseRecord {
  readonly id?: string
  readonly type: 'response'
  readonly command: string
  readonly success: boolean
  readonly data?: unknown
  readonly error?: string
}

interface PendingCommand {
  readonly resolve: (record: RpcResponseRecord) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

/**
 * Low-level LF-framed JSONL client for `pi --mode rpc` and `omp --mode rpc`.
 *
 * Splits strictly on LF (`0x0a`), stripping optional preceding CR (`0x0d`), so U+2028/U+2029
 * inside JSON string literals never corrupt framing (per `pi/docs/rpc.md`).
 */
export class PiRpcProcess {
  readonly child: ChildProcess
  readonly #pending = new Map<string, PendingCommand>()
  readonly #eventListeners = new Set<(record: Record<string, unknown>) => void>()
  readonly #exitListeners = new Set<(error: Error) => void>()
  readonly #stderrChunks: string[] = []
  #buffer = ''
  #closed = false
  #exitError?: Error

  constructor(child: ChildProcess) {
    this.child = child

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      this.#stderrChunks.push(chunk)
      if (this.#stderrChunks.length > 50) {
        this.#stderrChunks.shift()
      }
    })

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      this.#buffer += chunk
      let nlIndex = this.#buffer.indexOf('\n')
      while (nlIndex !== -1) {
        let line = this.#buffer.slice(0, nlIndex)
        this.#buffer = this.#buffer.slice(nlIndex + 1)
        if (line.endsWith('\r')) {
          line = line.slice(0, -1)
        }
        if (line.trim().length > 0) {
          this.#handleLine(line)
        }
        nlIndex = this.#buffer.indexOf('\n')
      }
    })

    const onExit = (errOrCode?: unknown): void => {
      if (this.#closed && this.#exitError) return
      this.#closed = true
      const err =
        errOrCode instanceof Error
          ? errOrCode
          : new Error(`Pi RPC process exited (code=${child.exitCode}, signal=${child.signalCode})`)
      this.#exitError = err
      for (const [id, pending] of this.#pending.entries()) {
        clearTimeout(pending.timer)
        pending.reject(err)
        this.#pending.delete(id)
      }
      for (const listener of [...this.#exitListeners]) {
        try {
          listener(err)
        } catch {
          // ignore
        }
      }
    }
    child.once('exit', onExit)
    child.once('error', onExit)
  }

  get closed(): boolean {
    return this.#closed || this.child.exitCode !== null || this.child.signalCode !== null
  }

  getStderr(): string {
    return this.#stderrChunks.join('').trim()
  }

  onEvent(listener: (record: Record<string, unknown>) => void): () => void {
    this.#eventListeners.add(listener)
    return () => {
      this.#eventListeners.delete(listener)
    }
  }

  onExit(listener: (error: Error) => void): () => void {
    if (this.#closed) {
      const err = this.#exitError ?? new Error('Pi RPC process already exited')
      queueMicrotask(() => listener(err))
      return () => {}
    }
    this.#exitListeners.add(listener)
    return () => {
      this.#exitListeners.delete(listener)
    }
  }

  sendCommand(payload: Record<string, unknown>, timeoutMs = 15_000): Promise<RpcResponseRecord> {
    if (this.closed || !this.child.stdin) {
      return Promise.reject(new Error('Pi RPC process is closed'))
    }
    const id = typeof payload.id === 'string' ? payload.id : `rpc_${randomUUID()}`
    const wire = JSON.stringify({ ...payload, id }) + '\n'

    return new Promise<RpcResponseRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`Pi RPC command "${String(payload.type)}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()

      this.#pending.set(id, { resolve, reject, timer })
      this.child.stdin!.write(wire, 'utf8', (err) => {
        if (err) {
          clearTimeout(timer)
          this.#pending.delete(id)
          reject(err)
        }
      })
    })
  }

  async shutdown(): Promise<void> {
    if (this.closed) return
    this.#closed = true
    try {
      this.child.stdin?.end()
    } catch {
      // ignore
    }
    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500)
      timer.unref?.()
      this.child.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
    if (exited || this.child.exitCode !== null || this.child.signalCode !== null) return
    try {
      this.child.kill('SIGTERM')
    } catch {
      // ignore
    }
    const terminated = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500)
      timer.unref?.()
      this.child.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
    if (!terminated && this.child.exitCode === null && this.child.signalCode === null) {
      try {
        this.child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
  }

  #handleLine(line: string): void {
    let record: Record<string, unknown>
    try {
      const parsed = JSON.parse(line) as unknown
      if (!parsed || typeof parsed !== 'object') return
      record = parsed as Record<string, unknown>
    } catch {
      return
    }

    if (record.type === 'response' && typeof record.id === 'string') {
      const pending = this.#pending.get(record.id)
      if (pending) {
        clearTimeout(pending.timer)
        this.#pending.delete(record.id)
        pending.resolve(record as unknown as RpcResponseRecord)
        return
      }
    }

    for (const listener of this.#eventListeners) {
      listener(record)
    }
  }
}

function parsePiNonNegative(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined
}

/** Extracts normalized `TokenUsage` (tokens only; ignores `cost`) from a Pi `message_end` / `turn_end` record. */
export function extractPiMessageUsage(record: Record<string, unknown>): TokenUsage | undefined {
  let rawUsage: unknown
  if (record.message && typeof record.message === 'object') {
    const msg = record.message as Record<string, unknown>
    if (msg.role !== undefined && msg.role !== 'assistant') {
      return undefined
    }
    rawUsage = msg.usage
  } else {
    rawUsage = record.usage
  }

  if (!rawUsage || typeof rawUsage !== 'object') return undefined
  const u = rawUsage as Record<string, unknown>
  const inputTokens = parsePiNonNegative(u.input ?? u.inputTokens)
  const outputTokens = parsePiNonNegative(u.output ?? u.outputTokens)
  const thoughtTokens = parsePiNonNegative(u.thought ?? u.thoughtTokens ?? u.reasoning)
  const cachedReadTokens = parsePiNonNegative(u.cacheRead ?? u.cachedReadTokens)
  const cachedWriteTokens = parsePiNonNegative(u.cacheWrite ?? u.cachedWriteTokens)
  const explicitTotal = parsePiNonNegative(u.totalTokens ?? u.total)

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
    ...(thoughtTokens !== undefined && thoughtTokens > 0 ? { thoughtTokens } : {}),
    ...(cachedReadTokens !== undefined && cachedReadTokens > 0 ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined && cachedWriteTokens > 0 ? { cachedWriteTokens } : {}),
    totalTokens,
  }
}

function accumulatePiTurnUsage(prev: TokenUsage | undefined, step: TokenUsage): TokenUsage {
  if (!prev) return step
  const sumOpt = (a: number | undefined, b: number | undefined): number | undefined => {
    if (a === undefined && b === undefined) return undefined
    return (a ?? 0) + (b ?? 0)
  }
  const inputTokens = sumOpt(prev.inputTokens, step.inputTokens)
  const outputTokens = sumOpt(prev.outputTokens, step.outputTokens)
  const thoughtTokens = sumOpt(prev.thoughtTokens, step.thoughtTokens)
  const cachedReadTokens = sumOpt(prev.cachedReadTokens, step.cachedReadTokens)
  const cachedWriteTokens = sumOpt(prev.cachedWriteTokens, step.cachedWriteTokens)
  const totalTokens = sumOpt(prev.totalTokens, step.totalTokens)
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
}

/** Normalizes a Pi JSONL session event into a `NormalizedAgentEvent`. */
export function normalizePiRpcEvent(record: Record<string, unknown>): NormalizedAgentEvent | undefined {
  const timestamp = new Date().toISOString()
  const type = record.type

  if (type === 'message_update' && record.assistantMessageEvent && typeof record.assistantMessageEvent === 'object') {
    const ev = record.assistantMessageEvent as Record<string, unknown>
    if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
      return { type: 'message_chunk', text: ev.delta, timestamp }
    }
    if (ev.type === 'thinking_delta' && typeof ev.delta === 'string') {
      return { type: 'thought_chunk', text: ev.delta, timestamp }
    }
  }

  if (type === 'tool_execution_start') {
    const toolCallId = typeof record.toolCallId === 'string' ? record.toolCallId : `tool_${randomUUID()}`
    const toolName = typeof record.toolName === 'string' ? record.toolName : toolCallId
    return {
      type: 'tool_call',
      toolCallId,
      title: toolName,
      kind: normalizeToolKind(toolName),
      status: 'in_progress',
      rawInput: record.args,
      timestamp,
    }
  }

  if (type === 'tool_execution_end') {
    const toolCallId = typeof record.toolCallId === 'string' ? record.toolCallId : 'unknown'
    const toolName = typeof record.toolName === 'string' ? record.toolName : undefined
    const isError = Boolean(record.isError)
    return {
      type: 'tool_call_update',
      toolCallId,
      title: toolName,
      kind: toolName ? normalizeToolKind(toolName) : undefined,
      status: isError ? 'failed' : 'completed',
      rawOutput: record.result,
      timestamp,
    }
  }

  if (type === 'error' && typeof record.message === 'string') {
    return { type: 'error', message: record.message, timestamp }
  }

  return undefined
}

function buildPiConfigOptions(stateData: unknown, modelsData: unknown): ConfigOption[] {
  const state = (stateData && typeof stateData === 'object' ? stateData : {}) as Record<string, unknown>
  const currentModelObj =
    state.model && typeof state.model === 'object' ? (state.model as Record<string, unknown>) : undefined
  const currentModelValue =
    currentModelObj && typeof currentModelObj.provider === 'string' && typeof currentModelObj.id === 'string'
      ? `${currentModelObj.provider}/${currentModelObj.id}`
      : undefined
  const currentThinking = typeof state.thinkingLevel === 'string' ? state.thinkingLevel : 'off'

  const modelChoices: ConfigOptionChoice[] = []
  const rawModels =
    modelsData && typeof modelsData === 'object' && Array.isArray((modelsData as Record<string, unknown>).models)
      ? ((modelsData as Record<string, unknown>).models as unknown[])
      : Array.isArray(modelsData)
        ? modelsData
        : []

  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue
    const m = item as Record<string, unknown>
    const provider = typeof m.provider === 'string' ? m.provider : ''
    const id = typeof m.id === 'string' ? m.id : ''
    if (!id) continue
    const value = provider ? `${provider}/${id}` : id
    modelChoices.push({
      value,
      name: typeof m.name === 'string' ? m.name : value,
      description: provider || undefined,
      group: provider || undefined,
    })
  }

  const options: ConfigOption[] = []
  if (modelChoices.length > 0 || currentModelValue) {
    options.push({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: currentModelValue,
      options: modelChoices,
    })
  }

  options.push({
    id: 'thinking',
    name: 'Thinking Level',
    category: 'thought_level',
    type: 'select',
    currentValue: currentThinking,
    options: DEFAULT_THINKING_LEVELS,
  })

  return options
}

function buildEnv(extraEnv?: Readonly<Record<string, string>>): Record<string, string> {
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

function redactPiSensitiveText(text: string, secretValues: readonly string[] = []): string {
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

export interface PiRpcProcessLike {
  readonly closed: boolean
  getStderr(): string
  onEvent(listener: (record: Record<string, unknown>) => void): () => void
  onExit?(listener: (error: Error) => void): () => void
  sendCommand(payload: Record<string, unknown>, timeoutMs?: number): Promise<RpcResponseRecord>
  shutdown(): Promise<void>
}

export type PiRpcProcessFactory = (
  command: string,
  args: readonly string[],
  env: Record<string, string>,
  cwd: string,
) => PiRpcProcessLike

interface IdlePiProcess {
  readonly key: string
  readonly proc: PiRpcProcessLike
  readonly timer: ReturnType<typeof setTimeout>
}

export interface PiRpcDriverOptions {
  readonly probeTimeoutMs?: number
  readonly processFactory?: PiRpcProcessFactory
}

const defaultPiProcessFactory: PiRpcProcessFactory = (command, args, env, cwd) => {
  const child = spawn(command, [...args], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  return new PiRpcProcess(child)
}

/**
 * Native JSONL RPC driver for `pi --mode rpc` and `omp --mode rpc`.
 *
 * Supports warm process pooling, repeated multi-turn `prompt`, native non-abortive mid-turn
 * `steer` and `follow_up`, `abort`, `set_model`/`set_thinking_level`, and read-only `--no-session` probing.
 */
export class PiRpcDriver implements HarnessDriver {
  readonly transport: HarnessTransport = 'pi-rpc'
  readonly #probeTimeoutMs: number
  readonly #processFactory: PiRpcProcessFactory
  readonly #idlePool: IdlePiProcess[] = []
  readonly #activeProcesses = new Set<PiRpcProcessLike>()

  constructor(options: PiRpcDriverOptions = {}) {
    this.#probeTimeoutMs = options.probeTimeoutMs ?? 12_000
    this.#processFactory = options.processFactory ?? defaultPiProcessFactory
  }

  async probe(config: HarnessConfig, options: ProbeOptions = {}): Promise<HarnessProbeResult> {
    const startedAt = Date.now()
    const probedAt = new Date().toISOString()

    const rawCommand = config.command?.trim()
    if (!rawCommand) {
      return {
        harnessId: config.id,
        status: 'error',
        probedAt,
        capabilities: PI_RPC_CAPABILITIES,
        authMethods: [],
        configOptions: [],
        error: 'Missing command for pi-rpc harness.',
        latencyMs: Date.now() - startedAt,
      }
    }

    const binaryPath =
      this.#processFactory === defaultPiProcessFactory
        ? await resolveBinaryOnPath(rawCommand)
        : rawCommand
    if (!binaryPath) {
      return {
        harnessId: config.id,
        status: 'missing',
        probedAt,
        capabilities: PI_RPC_CAPABILITIES,
        authMethods: [],
        configOptions: [],
        error: `Executable "${rawCommand}" not found on PATH.`,
        latencyMs: Date.now() - startedAt,
      }
    }

    const version =
      this.#processFactory === defaultPiProcessFactory
        ? await readBinaryVersion(binaryPath, ['--version'], 4000)
        : undefined

    if (!options.deep) {
      return {
        harnessId: config.id,
        status: 'ready',
        probedAt,
        binaryPath,
        version,
        agentName: config.name,
        agentVersion: version,
        capabilities: PI_RPC_CAPABILITIES,
        authMethods: [],
        configOptions: [],
        latencyMs: Date.now() - startedAt,
      }
    }

    const probeArgs = config.args.includes('--no-session')
      ? [...config.args]
      : [...config.args, '--no-session']

    let proc: PiRpcProcessLike | undefined
    const secretValues = [
      ...Object.values(options.env ?? {}),
      ...config.env.map((e) => e.value),
    ].filter((v): v is string => typeof v === 'string' && v.length >= 6)
    const safeStderr = (): string | undefined => {
      const raw = proc?.getStderr()
      return raw ? redactPiSensitiveText(raw, secretValues) : undefined
    }
    try {
      proc = this.#processFactory(binaryPath, probeArgs, buildEnv(options.env), options.cwd ?? tmpdir())

      const stateRes = await proc.sendCommand({ type: 'get_state' }, this.#probeTimeoutMs)
      const modelsRes = await proc
        .sendCommand({ type: 'get_available_models' }, this.#probeTimeoutMs)
        .catch(() => undefined)

      const configOptions = buildPiConfigOptions(stateRes.data, modelsRes?.data)
      return {
        harnessId: config.id,
        status: stateRes.success ? 'ready' : 'error',
        probedAt,
        binaryPath,
        version,
        agentName: config.name,
        agentVersion: version,
        capabilities: PI_RPC_CAPABILITIES,
        authMethods: [],
        configOptions,
        error: stateRes.success ? undefined : redactPiSensitiveText(stateRes.error ?? 'Probe failed', secretValues),
        stderr: safeStderr(),
        latencyMs: Date.now() - startedAt,
      }
    } catch (error) {
      const message = redactPiSensitiveText(error instanceof Error ? error.message : String(error), secretValues)
      return {
        harnessId: config.id,
        status: 'error',
        probedAt,
        binaryPath,
        version,
        capabilities: PI_RPC_CAPABILITIES,
        authMethods: [],
        configOptions: [],
        error: message,
        stderr: safeStderr(),
        latencyMs: Date.now() - startedAt,
      }
    } finally {
      if (proc) {
        await proc.shutdown().catch(() => undefined)
      }
    }
  }

  async openSession(request: OpenSessionRequest): Promise<HarnessSessionHandle> {
    const rawCommand = request.config.command?.trim()
    if (!rawCommand) {
      throw new Error(`Harness "${request.config.id}" has no command configured.`)
    }
    const binaryPath =
      this.#processFactory === defaultPiProcessFactory
        ? await resolveBinaryOnPath(rawCommand)
        : rawCommand
    if (!binaryPath) {
      throw new Error(`Executable "${rawCommand}" not found on PATH for harness "${request.config.id}".`)
    }

    const extraArgs = request.extraArgs ?? []
    const extraEnv = request.extraEnv ?? {}
    const isIsolatedWorker = extraArgs.length > 0 || Object.keys(extraEnv).length > 0
    const effectiveArgs = [...request.config.args, ...extraArgs]
    const effectiveEnv = { ...(request.env ?? {}), ...extraEnv }

    const poolKey = `${request.config.id}|${binaryPath}|${request.cwd}|${JSON.stringify(effectiveArgs)}`
    const reusedFromPool = isIsolatedWorker ? undefined : this.#takeIdle(poolKey)
    const proc = reusedFromPool ?? this.#processFactory(binaryPath, effectiveArgs, buildEnv(effectiveEnv), request.cwd)
    this.#activeProcesses.add(proc)

    const resumeId = request.resumeExternalSessionId ?? request.resumeSessionId
    if (resumeId) {
      let switched = false
      try {
        const sw = await proc.sendCommand({ type: 'switch_session', sessionPath: resumeId })
        switched = sw.success
      } catch {
        switched = false
      }
      if (!switched) {
        await proc.sendCommand({ type: 'new_session' }).catch(() => undefined)
      }
    } else if (reusedFromPool) {
      // Ensure a freshly opened non-resumed session on a pooled process starts clean
      await proc.sendCommand({ type: 'new_session' }).catch(() => undefined)
    }

    const stateRes = await proc.sendCommand({ type: 'get_state' })
    const modelsRes = await proc.sendCommand({ type: 'get_available_models' }).catch(() => undefined)
    const stateObj = (stateRes.data && typeof stateRes.data === 'object' ? stateRes.data : {}) as Record<string, unknown>
    const sessionId = typeof stateObj.sessionId === 'string' && stateObj.sessionId ? stateObj.sessionId : `pi_${randomUUID()}`
    let cachedConfigOptions = buildPiConfigOptions(stateRes.data, modelsRes?.data)

    const setConfigOption = async (categoryOrId: string, value: string): Promise<readonly ConfigOption[]> => {
      if (categoryOrId === 'model') {
        const slash = value.indexOf('/')
        if (slash > 0) {
          const provider = value.slice(0, slash)
          const modelId = value.slice(slash + 1)
          await proc.sendCommand({ type: 'set_model', provider, modelId })
        }
      } else if (categoryOrId === 'thought_level' || categoryOrId === 'thinking' || categoryOrId === 'effort') {
        await proc.sendCommand({ type: 'set_thinking_level', level: value })
      }
      const refreshed = await proc.sendCommand({ type: 'get_state' }).catch(() => undefined)
      if (refreshed?.success) {
        cachedConfigOptions = buildPiConfigOptions(refreshed.data, modelsRes?.data)
      }
      return cachedConfigOptions
    }

    const initialModel = request.modelId ?? request.model ?? request.config.defaultModel
    const initialEffort = request.effortId ?? request.effort ?? request.config.defaultEffort
    if (initialModel) {
      await setConfigOption('model', initialModel).catch(() => undefined)
    }
    if (initialEffort) {
      await setConfigOption('thought_level', initialEffort).catch(() => undefined)
    }

    let isStreaming = false
    let closed = false
    let settleInFlightPrompt: ((result: PromptTurnResult) => void) | undefined

    const handle: HarnessSessionHandle = {
      sessionId,
      harnessId: request.config.id,
      cwd: request.cwd,
      configOptions: () => cachedConfigOptions,
      prompt: async (text, signal): Promise<PromptTurnResult> => {
        if (closed || proc.closed) {
          throw new Error(`Pi RPC session "${sessionId}" is closed`)
        }
        if (signal?.aborted) {
          return { stopReason: 'cancelled', text: '' }
        }
        isStreaming = true
        const chunks: string[] = []
        let turnUsage: TokenUsage | undefined
        let countedMessageEndForStep = false
        request.onEvent?.({ type: 'turn_start', timestamp: new Date().toISOString() })

        return new Promise<PromptTurnResult>((resolve, reject) => {
          let settled = false
          let sawAgentEnd = false
          let agentEndFallbackTimer: ReturnType<typeof setTimeout> | undefined

          const finish = (result: PromptTurnResult): void => {
            if (settled) return
            settled = true
            isStreaming = false
            if (settleInFlightPrompt === finish) {
              settleInFlightPrompt = undefined
            }
            if (agentEndFallbackTimer) clearTimeout(agentEndFallbackTimer)
            unsubscribe()
            unsubscribeExit()
            signal?.removeEventListener('abort', onAbort)
            const finalUsage = result.usage ?? turnUsage
            const finalResult: PromptTurnResult = finalUsage ? { ...result, usage: finalUsage } : result
            request.onEvent?.({
              type: 'turn_end',
              stopReason: finalResult.stopReason,
              error: finalResult.error,
              ...(finalUsage ? { usage: finalUsage } : {}),
              timestamp: new Date().toISOString(),
            })
            resolve(finalResult)
          }

          settleInFlightPrompt = finish

          const onAbort = (): void => {
            void proc.sendCommand({ type: 'abort' }).catch(() => undefined)
          }
          signal?.addEventListener('abort', onAbort, { once: true })

          const unsubscribeExit =
            proc.onExit?.((err) => {
              finish({
                stopReason: closed || signal?.aborted ? 'cancelled' : 'error',
                text: chunks.join(''),
                error: closed || signal?.aborted ? undefined : err.message,
              })
            }) ?? (() => {})

          const unsubscribe = proc.onEvent((record) => {
            const normalized = normalizePiRpcEvent(record)
            if (normalized) {
              if (normalized.type === 'message_chunk') {
                chunks.push(normalized.text)
              }
              request.onEvent?.(normalized)
            }

            if (record.type === 'message_start') {
              countedMessageEndForStep = false
            } else if (record.type === 'message_end') {
              const stepUsage = extractPiMessageUsage(record)
              if (stepUsage) {
                countedMessageEndForStep = true
                turnUsage = accumulatePiTurnUsage(turnUsage, stepUsage)
                request.onEvent?.({
                  type: 'usage_update',
                  usage: turnUsage,
                  timestamp: new Date().toISOString(),
                })
              }
            } else if (record.type === 'turn_end') {
              if (!countedMessageEndForStep) {
                const stepUsage = extractPiMessageUsage(record)
                if (stepUsage) {
                  turnUsage = accumulatePiTurnUsage(turnUsage, stepUsage)
                  request.onEvent?.({
                    type: 'usage_update',
                    usage: turnUsage,
                    timestamp: new Date().toISOString(),
                  })
                }
              }
              countedMessageEndForStep = false
            }

            if (record.type === 'agent_settled') {
              finish({
                stopReason: signal?.aborted ? 'cancelled' : 'end_turn',
                text: chunks.join(''),
              })
            } else if (record.type === 'agent_end' && !sawAgentEnd) {
              sawAgentEnd = true
              // Pi v1.10+ emits `agent_settled` shortly after `agent_end` once retries/follow-ups drain;
              // fallback timer ensures compatibility with builds that stop at `agent_end`.
              agentEndFallbackTimer = setTimeout(() => {
                finish({
                  stopReason: signal?.aborted ? 'cancelled' : 'end_turn',
                  text: chunks.join(''),
                })
              }, 350)
              agentEndFallbackTimer.unref?.()
            }
          })

          proc
            .sendCommand({ type: 'prompt', message: text })
            .then((res) => {
              if (!res.success) {
                finish({ stopReason: 'error', text: chunks.join(''), error: res.error ?? 'Prompt rejected' })
                return
              }
              const disposition =
                res.data && typeof res.data === 'object'
                  ? (res.data as Record<string, unknown>).disposition
                  : undefined
              if (disposition === 'handled') {
                finish({ stopReason: 'end_turn', text: chunks.join('') })
              }
            })
            .catch((err) => {
              if (!settled) {
                settled = true
                isStreaming = false
                if (settleInFlightPrompt === finish) {
                  settleInFlightPrompt = undefined
                }
                if (agentEndFallbackTimer) clearTimeout(agentEndFallbackTimer)
                unsubscribe()
                unsubscribeExit()
                signal?.removeEventListener('abort', onAbort)
                request.onEvent?.({
                  type: 'turn_end',
                  stopReason: 'error',
                  error: err instanceof Error ? err.message : String(err),
                  timestamp: new Date().toISOString(),
                })
                reject(err)
              }
            })
        })
      },
      steer: async (text, mode = 'steer') => {
        if (closed || proc.closed) {
          throw new Error(`Pi RPC session "${sessionId}" is closed`)
        }
        if (mode === 'interrupt_and_reprompt') {
          if (isStreaming) {
            await proc.sendCommand({ type: 'abort' })
          }
          await proc.sendCommand({ type: 'prompt', message: text })
          return
        }
        if (mode === 'follow_up') {
          await proc.sendCommand(isStreaming ? { type: 'follow_up', message: text } : { type: 'prompt', message: text })
          return
        }
        // Native non-abortive mid-turn steer
        await proc.sendCommand(isStreaming ? { type: 'steer', message: text } : { type: 'prompt', message: text })
      },
      cancel: async () => {
        if (closed || proc.closed) return
        await proc.sendCommand({ type: 'abort' }).catch(() => undefined)
      },
      setConfigOption,
      close: async () => {
        if (closed) return
        closed = true
        settleInFlightPrompt?.({ stopReason: 'cancelled', text: '' })
        this.#activeProcesses.delete(proc)
        if (!proc.closed) {
          if (isIsolatedWorker) {
            // Never return a process carrying scoped Swarm tokens / worker extensions to the shared pool
            await proc.shutdown().catch(() => undefined)
          } else {
            const ttl = request.config.idleTtlMs > 0 ? request.config.idleTtlMs : DEFAULT_IDLE_TTL_MS
            this.#returnIdle(poolKey, proc, ttl)
          }
        }
      },
    }

    return handle
  }

  async dispose(): Promise<void> {
    const idle = this.#idlePool.splice(0, this.#idlePool.length)
    for (const entry of idle) {
      clearTimeout(entry.timer)
    }
    const all = [...idle.map((e) => e.proc), ...this.#activeProcesses]
    this.#activeProcesses.clear()
    await Promise.all(all.map((p) => p.shutdown().catch(() => undefined)))
  }

  #takeIdle(key: string): PiRpcProcessLike | undefined {
    const idx = this.#idlePool.findIndex((e) => e.key === key && !e.proc.closed)
    if (idx === -1) return undefined
    const [entry] = this.#idlePool.splice(idx, 1)
    if (!entry) return undefined
    clearTimeout(entry.timer)
    return entry.proc
  }

  #returnIdle(key: string, proc: PiRpcProcessLike, ttlMs: number): void {
    const timer = setTimeout(() => {
      const idx = this.#idlePool.findIndex((e) => e.proc === proc)
      if (idx !== -1) {
        this.#idlePool.splice(idx, 1)
      }
      void proc.shutdown().catch(() => undefined)
    }, ttlMs)
    timer.unref?.()
    this.#idlePool.push({ key, proc, timer })
  }
}
