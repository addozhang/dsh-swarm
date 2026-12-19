/**
 * DSH Client Transport Anti-Corruption Bridge (`src/client/dsh-bridge/rpc.ts`).
 *
 * Wraps `ctx.connection.rpc.call('/swarm', method, payload, signal)` for unary RPC
 * and `ctx.connection.openWebSocket('/api/swarm/ws')` for real-time push events
 * with exponential-backoff reconnect (works on both Web and Electron Desktop).
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle, ConnectionWebSocket } from '@deepseek-ai/dsh-client-connection/client'
import type {
  SwarmRpcMethod,
  SwarmRpcRequestMap,
  SwarmRpcResponseMap,
  SwarmWsEvent,
} from '../../core/harness/types.ts'

export type SwarmWsConnectionState = 'disconnected' | 'connecting' | 'connected'

/** DSH-agnostic transport port consumed by `SwarmClientStore`. */
export interface SwarmClientRpc {
  call<K extends SwarmRpcMethod>(
    method: K,
    payload: SwarmRpcRequestMap[K],
    signal?: AbortSignal,
  ): Promise<SwarmRpcResponseMap[K]>
  subscribeEvents(listener: (event: SwarmWsEvent) => void): () => void
  subscribeConnection(listener: (state: SwarmWsConnectionState) => void): () => void
  getConnectionState(): SwarmWsConnectionState
  dispose(): void
}

export interface DshSwarmRpcOptions {
  readonly rpcChannel?: string
  readonly wsPath?: string
  readonly initialRetryMs?: number
  readonly maxRetryMs?: number
}

const DEFAULT_RPC_CHANNEL = '/swarm'
const DEFAULT_WS_PATH = '/api/swarm/ws'
const DEFAULT_INITIAL_RETRY_MS = 500
const DEFAULT_MAX_RETRY_MS = 10_000

export class DshSwarmRpcClient implements SwarmClientRpc {
  private readonly rpcChannel: string
  private readonly wsPath: string
  private readonly initialRetryMs: number
  private readonly maxRetryMs: number
  private readonly eventListeners = new Set<(event: SwarmWsEvent) => void>()
  private readonly stateListeners = new Set<(state: SwarmWsConnectionState) => void>()
  private readonly disposers: Array<() => void> = []

  private ws: ConnectionWebSocket | null = null
  private wsState: SwarmWsConnectionState = 'disconnected'
  private retryDelayMs: number
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(
    private readonly ctx: Context,
    options: DshSwarmRpcOptions = {},
  ) {
    this.rpcChannel = options.rpcChannel ?? DEFAULT_RPC_CHANNEL
    this.wsPath = options.wsPath ?? DEFAULT_WS_PATH
    this.initialRetryMs = options.initialRetryMs ?? DEFAULT_INITIAL_RETRY_MS
    this.maxRetryMs = options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS
    this.retryDelayMs = this.initialRetryMs

    const onReset = ctx.on('connection/reset', () => {
      if (this.disposed) return
      this.reconnectNow()
    })
    this.disposers.push(onReset)
    this.connectSocket()
  }

  private connection(): ConnectionHandle | undefined {
    return this.ctx.get('connection') as ConnectionHandle | undefined
  }

  async call<K extends SwarmRpcMethod>(
    method: K,
    payload: SwarmRpcRequestMap[K],
    signal?: AbortSignal,
  ): Promise<SwarmRpcResponseMap[K]> {
    const conn = this.connection()
    if (conn?.rpc === undefined) {
      throw new Error('DSH connection.rpc service is unavailable')
    }
    const result = await conn.rpc.call(this.rpcChannel, method, payload, signal)
    if (!result.ok) {
      const error = new Error(result.error.message || `RPC "${method}" failed (${result.error.code})`)
      ;(error as Error & { code?: string }).code = result.error.code
      throw error
    }
    return result.value as SwarmRpcResponseMap[K]
  }

  subscribeEvents(listener: (event: SwarmWsEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  subscribeConnection(listener: (state: SwarmWsConnectionState) => void): () => void {
    this.stateListeners.add(listener)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  getConnectionState(): SwarmWsConnectionState {
    return this.wsState
  }

  private setWsState(next: SwarmWsConnectionState): void {
    if (this.wsState === next) return
    this.wsState = next
    for (const listener of this.stateListeners) {
      try {
        listener(next)
      } catch {
        // Isolate subscriber exceptions from socket loop.
      }
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private reconnectNow(): void {
    this.clearRetryTimer()
    this.retryDelayMs = this.initialRetryMs
    if (this.ws !== null) {
      const prev = this.ws
      this.ws = null
      try {
        prev.close(1000, 'reconnect')
      } catch {
        // Ignore close errors during reconnect.
      }
    }
    this.connectSocket()
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.retryTimer !== null) return
    const delay = Math.round(this.retryDelayMs * (0.75 + Math.random() * 0.25))
    this.retryDelayMs = Math.min(this.maxRetryMs, this.retryDelayMs * 2)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.connectSocket()
    }, delay)
  }

  private connectSocket(): void {
    if (this.disposed || this.ws !== null) return
    const conn = this.connection()
    if (conn === undefined || typeof conn.openWebSocket !== 'function') {
      this.setWsState('disconnected')
      return
    }
    this.setWsState('connecting')
    let socket: ConnectionWebSocket
    try {
      socket = conn.openWebSocket(this.wsPath)
    } catch {
      this.setWsState('disconnected')
      this.scheduleReconnect()
      return
    }
    this.ws = socket

    socket.addEventListener('open', () => {
      if (this.ws !== socket || this.disposed) return
      this.retryDelayMs = this.initialRetryMs
      this.setWsState('connected')
    })

    socket.addEventListener('message', (event) => {
      if (this.ws !== socket || this.disposed) return
      if (typeof event.data !== 'string') return
      let parsed: unknown
      try {
        parsed = JSON.parse(event.data)
      } catch {
        return
      }
      if (typeof parsed !== 'object' || parsed === null || !('type' in parsed)) return
      const wsEvent = parsed as SwarmWsEvent
      for (const listener of this.eventListeners) {
        try {
          listener(wsEvent)
        } catch {
          // Isolate subscriber errors.
        }
      }
    })

    const handleClose = (): void => {
      if (this.ws !== socket) return
      this.ws = null
      this.setWsState('disconnected')
      this.scheduleReconnect()
    }

    socket.addEventListener('close', handleClose)
    socket.addEventListener('error', handleClose)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearRetryTimer()
    if (this.ws !== null) {
      const current = this.ws
      this.ws = null
      try {
        current.close(1000, 'disposed')
      } catch {
        // Ignore teardown errors.
      }
    }
    for (const dispose of this.disposers.splice(0)) {
      dispose()
    }
    this.eventListeners.clear()
    this.stateListeners.clear()
    this.setWsState('disconnected')
  }
}
