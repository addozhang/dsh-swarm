/**
 * DSH Host Transport Anti-Corruption Bridge (`src/host/dsh-bridge/transport.ts`).
 *
 * Mounts:
 *   1. `ctx.connection.rpc.handle('/swarm', ...)` for typed unary JSON RPC
 *      (works across Web, Electron Desktop, and in-process test carriers).
 *   2. `ctx.webServer.registerUpgrade({ path: '/api/swarm/ws', ... })` for
 *      authenticated real-time WebSocket push (opened via `ctx.connection.openWebSocket` on Client).
 *
 * SECURITY INVARIANTS:
 *   - Both RPC and WebSocket routes enforce `peer?.principal.kind === 'owner'`.
 *     Non-owner Peers (e.g., LiveShare viewers) receive 403 / `swarm/forbidden`.
 *   - Every WebSocket binds to `peer.signal` so Peer logout or revocation
 *     immediately closes the socket.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  ConnectionRpcHandlerResult,
  HostConnectionHandle,
} from '@deepseek-ai/dsh-client-connection'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { WebSocket, WebSocketServer } from 'ws'
import type {
  CompatReport,
  SwarmRpcMethod,
  SwarmRpcRequestMap,
  SwarmRpcResponseMap,
  SwarmWsEvent,
} from '../../core/harness/types.ts'

export type SwarmRpcHandlers = {
  readonly [K in SwarmRpcMethod]: (
    payload: SwarmRpcRequestMap[K],
    signal: AbortSignal,
  ) => Promise<SwarmRpcResponseMap[K]> | SwarmRpcResponseMap[K]
}

export interface SwarmTransportOptions {
  readonly ctx: Context
  readonly handlers: SwarmRpcHandlers
  readonly getCompat: () => CompatReport
  readonly rpcChannel?: string
  readonly wsPath?: string
}

const DEFAULT_RPC_CHANNEL = '/swarm'
const DEFAULT_WS_PATH = '/api/swarm/ws'
/** Server-push-only WS channel; cap inbound frames at 64 KiB for defense-in-depth. */
const MAX_WS_PAYLOAD_BYTES = 64 * 1024
/** Grace window before force-terminating half-open WebSockets during plugin disposal. */
const WS_CLOSE_GRACE_MS = 250

function isOwnerPeer(peer: PeerScope | undefined): peer is PeerScope {
  return peer !== undefined && peer.principal.kind === 'owner'
}

export class SwarmTransport {
  private readonly rpcChannel: string
  private readonly wsPath: string
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES })
  private readonly sockets = new Set<WebSocket>()
  private readonly disposers: Array<() => void | Promise<void>> = []
  private disposed = false
  private _rpcMounted = false
  private _wsMounted = false

  constructor(private readonly options: SwarmTransportOptions) {
    this.rpcChannel = options.rpcChannel ?? DEFAULT_RPC_CHANNEL
    this.wsPath = options.wsPath ?? DEFAULT_WS_PATH
  }

  get rpcMounted(): boolean {
    return this._rpcMounted
  }

  get wsMounted(): boolean {
    return this._wsMounted
  }

  /**
   * Attach RPC and WebSocket handlers through Cordis `ctx.inject()` so they
   * mount immediately when services exist and automatically rebind on reload.
   */
  install(): { rpcMounted: boolean; wsMounted: boolean } {
    const { ctx, handlers, getCompat } = this.options

    // Inject BOTH `connection` and `webServer`: DSH provides `ctx.connection`
    // before `WebServer[Service.init]()` finishes binding, and `connection.rpc.handle()`
    // synchronously requires `owner.get('webServer')` to register its HTTP prefix route.
    const rpcScope = ctx.inject(['connection', 'webServer'], (child) => {
      const connection = child.get('connection') as HostConnectionHandle | undefined
      if (connection?.rpc === undefined) return
      const disposeRpc = connection.rpc.handle(
        this.rpcChannel,
        async (endpoint, payload, signal, peer): Promise<ConnectionRpcHandlerResult> => {
          if (!isOwnerPeer(peer)) {
            return {
              ok: false,
              error: {
                code: 'swarm/forbidden',
                message: 'Owner access is required for dsh-swarm operations',
                details: {},
              },
            }
          }
          if (peer.signal.aborted) {
            return {
              ok: false,
              error: {
                code: 'gateway/peer-disposed',
                message: 'Peer session has ended',
                details: {},
              },
            }
          }
          const handler = handlers[endpoint as SwarmRpcMethod]
          if (typeof handler !== 'function') {
            return {
              ok: false,
              error: {
                code: 'swarm/unknown-method',
                message: `Unknown dsh-swarm RPC method "${endpoint}"`,
                details: { endpoint },
              },
            }
          }
          const combinedSignal = AbortSignal.any([signal, peer.signal])
          try {
            const value = await (handler as (p: unknown, s: AbortSignal) => Promise<unknown>)(
              payload ?? {},
              combinedSignal,
            )
            return { ok: true, value }
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error)
            const code =
              error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
                ? (error as { code: string }).code
                : 'swarm/error'
            return {
              ok: false,
              error: { code, message, details: {} },
            }
          }
        },
      )
      this._rpcMounted = true
      child.effect(() => async () => {
        this._rpcMounted = false
        await disposeRpc()
      })
    })
    this.disposers.push(() => rpcScope.dispose())

    const wsScope = ctx.inject(['webServer'], (child) => {
      const webServer = child.get('webServer') as WebServer | undefined
      if (webServer === undefined) return
      // Omit `auth` so WebServer defaults to `auth: 'required'`, enforcing Connection's
      // Host/Origin checks and DSH cookie/Desktop authentication before reaching handler.
      const disposeWs = webServer.registerUpgrade({
        path: this.wsPath,
        handler: (req, socket, head, peer) => {
          if (this.disposed) {
            socket.destroy()
            return
          }
          if (!isOwnerPeer(peer)) {
            const body = 'forbidden'
            socket.end(
              `HTTP/1.1 403 Forbidden\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`,
            )
            return
          }
          if (peer.signal.aborted) {
            socket.destroy()
            return
          }
          this.wss.handleUpgrade(req, socket, head, (ws) => {
            this.sockets.add(ws)
            const onPeerAbort = (): void => {
              try {
                ws.close(4001, 'peer-disposed')
              } catch {
                ws.terminate()
              }
            }
            peer.signal.addEventListener('abort', onPeerAbort, { once: true })
            ws.once('close', () => {
              this.sockets.delete(ws)
              peer.signal.removeEventListener('abort', onPeerAbort)
            })
            ws.on('error', () => {
              this.sockets.delete(ws)
              peer.signal.removeEventListener('abort', onPeerAbort)
            })
            const hello: SwarmWsEvent = { type: 'connected', compat: getCompat() }
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify(hello))
            }
          })
        },
      })
      this._wsMounted = true
      child.effect(() => () => {
        this._wsMounted = false
        disposeWs()
      })
    })
    this.disposers.push(() => wsScope.dispose())

    return { rpcMounted: this._rpcMounted, wsMounted: this._wsMounted }
  }

  /** Broadcast one event to every connected owner WebSocket client. */
  broadcast(event: SwarmWsEvent): void {
    if (this.disposed || this.sockets.size === 0) return
    const payload = JSON.stringify(event)
    for (const ws of this.sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(payload)
        } catch {
          // Individual dead sockets will clean up on close/error.
        }
      }
    }
  }

  /** Unregister routes and close all active WebSocket connections. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const activeSockets = [...this.sockets]
    for (const ws of activeSockets) {
      try {
        ws.close(1001, 'plugin-disposed')
      } catch {
        ws.terminate()
      }
    }
    if (activeSockets.length > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          for (const ws of activeSockets) {
            if (ws.readyState !== WebSocket.CLOSED) {
              try {
                ws.terminate()
              } catch {
                // Ignore already-closed sockets.
              }
            }
          }
          resolve()
        }, WS_CLOSE_GRACE_MS)
        timer.unref?.()
        // Resolve early if every socket closed cleanly before the grace timeout.
        const checkDone = (): void => {
          if (activeSockets.every(ws => ws.readyState === WebSocket.CLOSED)) {
            clearTimeout(timer)
            resolve()
          }
        }
        for (const ws of activeSockets) {
          if (typeof ws.once === 'function') {
            ws.once('close', checkDone)
          }
        }
        checkDone()
      })
    }
    this.sockets.clear()
    await new Promise<void>((resolve) => {
      this.wss.close(() => {
        resolve()
      })
    })
    for (const dispose of this.disposers.splice(0).reverse()) {
      await dispose()
    }
  }
}
