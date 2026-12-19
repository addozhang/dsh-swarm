import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type {
  BoardMessage,
  HarnessCapabilities,
  HarnessTransport,
  McpServerSpec,
  SwarmArtifact,
  SwarmSnapshot,
} from '../harness/types.ts'

/** Identity cryptographically bound to a per-worker scoped bearer token. */
export interface BoardTokenIdentity {
  readonly swarmId: string
  readonly workerId: string
  readonly workerName: string
}

/** Decoupled handler interface implemented by `SwarmOrchestrator` (or mocks in tests). */
export interface BoardServerHandler {
  readBoard(
    ctx: BoardTokenIdentity,
    params: { readonly since?: number; readonly limit?: number },
  ): Promise<{ readonly messages: readonly BoardMessage[]; readonly head: number }> | {
    readonly messages: readonly BoardMessage[]
    readonly head: number
  }
  postMessage(
    ctx: BoardTokenIdentity,
    params: { readonly text: string; readonly artifacts?: readonly SwarmArtifact[] },
  ): Promise<BoardMessage> | BoardMessage
  publishArtifact(
    ctx: BoardTokenIdentity,
    params: { readonly path: string; readonly summary: string; readonly diff?: string },
  ): Promise<{ readonly artifact: SwarmArtifact; readonly message: BoardMessage }> | {
    readonly artifact: SwarmArtifact
    readonly message: BoardMessage
  }
  getStatus(ctx: BoardTokenIdentity): Promise<SwarmSnapshot | null> | SwarmSnapshot | null
}

export interface BoardMcpToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: {
    readonly type: 'object'
    readonly properties: Record<string, unknown>
    readonly required?: readonly string[]
  }
}

/** Canonical MCP tool definitions exposed over both Streamable HTTP `/mcp` and stdio proxy. */
export const BOARD_MCP_TOOLS: readonly BoardMcpToolDefinition[] = [
  {
    name: 'board_read',
    description:
      'Read messages from the shared Swarm message board, oldest first. Pass `since` (last seen seq) to read only newer posts.',
    inputSchema: {
      type: 'object',
      properties: {
        since: {
          type: 'number',
          description: 'Return messages with seq strictly greater than this value.',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of messages to return (default 50).',
        },
      },
    },
  },
  {
    name: 'board_post',
    description:
      'Post a message to the shared Swarm message board. Use `@worker-name` or `@all` to wake peers, and start final handoffs with `[done]`.',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Concise message body to post on the shared board.',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'publish_artifact',
    description:
      'Publish a file/deliverable artifact summary (and optional diff) to the shared Swarm board.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File or directory path of the artifact.',
        },
        summary: {
          type: 'string',
          description: 'Short summary of what changed or was produced.',
        },
        diff: {
          type: 'string',
          description: 'Optional unified diff excerpt.',
        },
      },
      required: ['path', 'summary'],
    },
  },
  {
    name: 'swarm_status',
    description:
      'Get the current Swarm overview, planned workstreams/threads, and live roster of all workers.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
]

export interface BoardServerOptions {
  readonly handler?: BoardServerHandler
  readonly host?: string
  readonly port?: number
}

const MAX_BODY_BYTES = 2 * 1024 * 1024

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match?.[1]?.trim() || undefined
}

function hashTokenDigest(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest()
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true
  const normalized = hostHeader.trim().toLowerCase()
  return (
    /^127\.0\.0\.1(?::\d+)?$/.test(normalized)
    || /^localhost(?::\d+)?$/.test(normalized)
    || /^\[::1\](?::\d+)?$/.test(normalized)
  )
}

interface StoredTokenEntry {
  readonly digest: Buffer
  readonly identity: BoardTokenIdentity
}

/**
 * Pure-Node loopback Dual-Head Shared Board server:
 * - REST API (`/api/board/{read,post,artifact,status}`) for `board-mcp-stdio` and `pi-board-ext`
 * - Streamable HTTP MCP (`/mcp`) for ACP harnesses with `mcpCapabilities.http === true`
 *
 * Every request is authenticated via a per-worker scoped bearer token whose identity
 * (`swarmId`, `workerId`, `workerName`) is bound server-side so models cannot spoof senders.
 */
export class BoardServer {
  readonly #host: string
  readonly #port: number
  readonly #tokens = new Map<string, StoredTokenEntry>()
  #handler?: BoardServerHandler
  #server?: Server
  #boundUrl?: string

  constructor(options: BoardServerOptions = {}) {
    this.#handler = options.handler
    this.#host = options.host ?? '127.0.0.1'
    this.#port = options.port ?? 0
  }

  setHandler(handler: BoardServerHandler): void {
    this.#handler = handler
  }

  get isRunning(): boolean {
    return this.#server !== undefined && this.#boundUrl !== undefined
  }

  get url(): string {
    if (!this.#boundUrl) {
      throw new Error('BoardServer is not running; call start() first.')
    }
    return this.#boundUrl
  }

  issueToken(identity: BoardTokenIdentity): string {
    const token = `dshb_${randomBytes(24).toString('hex')}`
    const digest = hashTokenDigest(token)
    this.#tokens.set(digest.toString('hex'), { digest, identity: { ...identity } })
    return token
  }

  verifyToken(token: string): BoardTokenIdentity | undefined {
    const digest = hashTokenDigest(token)
    const entry = this.#tokens.get(digest.toString('hex'))
    if (!entry) return undefined
    if (entry.digest.length !== digest.length || !timingSafeEqual(entry.digest, digest)) {
      return undefined
    }
    return entry.identity
  }

  revokeToken(token: string): boolean {
    return this.#tokens.delete(hashTokenDigest(token).toString('hex'))
  }

  revokeSwarm(swarmId: string): number {
    let removed = 0
    for (const [key, entry] of [...this.#tokens.entries()]) {
      if (entry.identity.swarmId === swarmId) {
        this.#tokens.delete(key)
        removed += 1
      }
    }
    return removed
  }

  async start(): Promise<string> {
    if (this.#boundUrl) return this.#boundUrl

    const server = createServer((req, res) => {
      void this.#handleRequest(req, res)
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.#port, this.#host, () => {
        server.off('error', reject)
        resolve()
      })
    })

    const addr = server.address() as AddressInfo | null
    if (!addr || typeof addr === 'string') {
      server.close()
      throw new Error('BoardServer failed to resolve bound TCP address.')
    }

    this.#server = server
    this.#boundUrl = `http://${this.#host}:${addr.port}`
    return this.#boundUrl
  }

  async stop(): Promise<void> {
    this.#tokens.clear()
    const server = this.#server
    this.#server = undefined
    this.#boundUrl = undefined
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
    })
  }

  async #handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, { error: 'Forbidden: non-loopback Host header rejected' })
      return
    }

    const token = extractBearerToken(req)
    const identity = token ? this.verifyToken(token) : undefined
    if (!identity) {
      sendJson(res, 401, { error: 'Unauthorized: invalid or missing Swarm board bearer token' })
      return
    }

    const urlPath = (req.url ?? '/').split('?')[0] ?? '/'

    if (req.method === 'GET' && urlPath === '/mcp') {
      res.writeHead(405, { allow: 'POST' })
      res.end()
      return
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method Not Allowed' })
      return
    }

    if (!this.#handler) {
      sendJson(res, 503, { error: 'Swarm board handler not attached' })
      return
    }

    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON request body' })
      return
    }

    try {
      if (urlPath === '/mcp') {
        await this.#handleMcpJsonRpc(identity, body, res)
        return
      }
      if (urlPath === '/api/board/read') {
        const rec = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
        const result = await this.#handler.readBoard(identity, {
          since: typeof rec.since === 'number' ? rec.since : undefined,
          limit: typeof rec.limit === 'number' ? rec.limit : undefined,
        })
        sendJson(res, 200, result)
        return
      }
      if (urlPath === '/api/board/post') {
        const rec = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
        if (typeof rec.text !== 'string' || !rec.text.trim()) {
          sendJson(res, 400, { error: 'Missing required non-empty "text" string' })
          return
        }
        const artifacts = Array.isArray(rec.artifacts) ? (rec.artifacts as SwarmArtifact[]) : undefined
        const message = await this.#handler.postMessage(identity, {
          text: rec.text,
          artifacts,
        })
        sendJson(res, 200, { message })
        return
      }
      if (urlPath === '/api/board/artifact') {
        const rec = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
        if (typeof rec.path !== 'string' || !rec.path.trim() || typeof rec.summary !== 'string' || !rec.summary.trim()) {
          sendJson(res, 400, { error: 'Missing required "path" and "summary" strings' })
          return
        }
        const result = await this.#handler.publishArtifact(identity, {
          path: rec.path,
          summary: rec.summary,
          diff: typeof rec.diff === 'string' ? rec.diff : undefined,
        })
        sendJson(res, 200, result)
        return
      }
      if (urlPath === '/api/board/status') {
        const swarm = await this.#handler.getStatus(identity)
        sendJson(res, 200, { swarm })
        return
      }
      sendJson(res, 404, { error: `Unknown board endpoint: ${urlPath}` })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      sendJson(res, 500, { error: message })
    }
  }

  async #handleMcpJsonRpc(
    identity: BoardTokenIdentity,
    raw: unknown,
    res: ServerResponse,
  ): Promise<void> {
    if (!raw || typeof raw !== 'object') {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request' },
      })
      return
    }

    const req = raw as Record<string, unknown>
    const id = req.id as string | number | null | undefined
    const method = typeof req.method === 'string' ? req.method : ''
    const params = (req.params && typeof req.params === 'object' ? req.params : {}) as Record<string, unknown>

    // Notification (no id)
    if (id === undefined) {
      res.writeHead(202)
      res.end()
      return
    }

    if (method === 'initialize') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'dsh-swarm-board', version: '0.1.0' },
        },
      })
      return
    }

    if (method === 'ping') {
      sendJson(res, 200, { jsonrpc: '2.0', id, result: {} })
      return
    }

    if (method === 'tools/list') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { tools: BOARD_MCP_TOOLS },
      })
      return
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name : ''
      const args = (params.arguments && typeof params.arguments === 'object'
        ? params.arguments
        : {}) as Record<string, unknown>
      const callResult = await this.#executeTool(identity, toolName, args)
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: callResult,
      })
      return
    }

    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
  }

  async #executeTool(
    identity: BoardTokenIdentity,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    const handler = this.#handler!
    try {
      if (toolName === 'board_read') {
        const data = await handler.readBoard(identity, {
          since: typeof args.since === 'number' ? args.since : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
        })
        return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
      }
      if (toolName === 'board_post') {
        if (typeof args.text !== 'string' || !args.text.trim()) {
          return {
            content: [{ type: 'text', text: 'Error: "text" is required and must be non-empty.' }],
            isError: true,
          }
        }
        const message = await handler.postMessage(identity, { text: args.text })
        return { content: [{ type: 'text', text: JSON.stringify({ message }, null, 2) }] }
      }
      if (toolName === 'publish_artifact') {
        if (typeof args.path !== 'string' || !args.path.trim() || typeof args.summary !== 'string' || !args.summary.trim()) {
          return {
            content: [{ type: 'text', text: 'Error: "path" and "summary" are required.' }],
            isError: true,
          }
        }
        const result = await handler.publishArtifact(identity, {
          path: args.path,
          summary: args.summary,
          diff: typeof args.diff === 'string' ? args.diff : undefined,
        })
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
      }
      if (toolName === 'swarm_status') {
        const swarm = await handler.getStatus(identity)
        return { content: [{ type: 'text', text: JSON.stringify({ swarm }, null, 2) }] }
      }
      return {
        content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
        isError: true,
      }
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Tool error: ${err instanceof Error ? err.message : String(err)}` }],
        isError: true,
      }
    }
  }
}

export interface ResolveBoardAttachmentParams {
  readonly capabilities?: Partial<HarnessCapabilities>
  readonly transport: HarnessTransport
  readonly serverUrl: string
  readonly workerToken: string
  readonly stdioProxyPath: string
  readonly piExtensionPath: string
  readonly nodeExecutable?: string
}

export type BoardAttachment =
  | { readonly kind: 'in-process' }
  | { readonly kind: 'acp-http'; readonly mcpServer: McpServerSpec }
  | { readonly kind: 'acp-stdio'; readonly mcpServer: McpServerSpec }
  | {
      readonly kind: 'pi-extension'
      readonly extensionPath: string
      readonly extraArgs: readonly string[]
      readonly extraEnv: Readonly<Record<string, string>>
    }

/**
 * Capability-negotiated per-harness Swarm Board attachment strategy:
 * - `dsh-native` -> in-process tools (zero network hop)
 * - `pi-rpc` (`pi`, `omp-rpc`) -> `-e <pi-board-ext.js>` + scoped bearer token env
 * - ACP with `capabilities.mcpHttp === true` (`opencode`, `omp`, `dsh`) -> Streamable HTTP MCP (`/mcp`)
 * - ACP without `mcpHttp` (`agy`, baseline ACP) -> stdio MCP proxy (`board-mcp-stdio.js`)
 */
export function resolveBoardAttachment(params: ResolveBoardAttachmentParams): BoardAttachment {
  const baseUrl = params.serverUrl.replace(/\/+$/, '')

  if (params.transport === 'dsh-native') {
    return { kind: 'in-process' }
  }

  if (params.transport === 'pi-rpc') {
    return {
      kind: 'pi-extension',
      extensionPath: params.piExtensionPath,
      extraArgs: ['-e', params.piExtensionPath],
      extraEnv: {
        DSH_SWARM_BOARD_URL: baseUrl,
        DSH_SWARM_BOARD_TOKEN: params.workerToken,
      },
    }
  }

  if (params.capabilities?.mcpHttp === true) {
    return {
      kind: 'acp-http',
      mcpServer: {
        type: 'http',
        name: 'dsh-swarm-board',
        url: `${baseUrl}/mcp`,
        headers: {
          Authorization: `Bearer ${params.workerToken}`,
        },
      },
    }
  }

  return {
    kind: 'acp-stdio',
    mcpServer: {
      type: 'stdio',
      name: 'dsh-swarm-board',
      command: params.nodeExecutable ?? process.execPath,
      args: [params.stdioProxyPath],
      env: {
        DSH_SWARM_BOARD_URL: baseUrl,
        DSH_SWARM_BOARD_TOKEN: params.workerToken,
      },
    },
  }
}
