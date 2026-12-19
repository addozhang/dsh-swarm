/**
 * Standalone zero-dependency stdio MCP proxy (`lib/board-mcp-stdio.js`).
 *
 * Bridges ACP baseline `stdio` MCP (`agy acp` and any agent that omits `mcpCapabilities.http`)
 * to the DSH Swarm Host's loopback `BoardServer` REST API using the per-worker scoped bearer token.
 *
 * STRICT INVARIANT: ZERO `@deepseek-ai/*` or external package imports; stdout is strictly NDJSON JSON-RPC 2.0.
 */

const BOARD_TOOLS = [
  {
    name: 'board_read',
    description:
      'Read messages from the shared Swarm message board, oldest first. Pass `since` (last seen seq) to read only newer posts.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'number', description: 'Return messages with seq strictly greater than this value.' },
        limit: { type: 'number', description: 'Maximum number of messages to return (default 50).' },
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
        text: { type: 'string', description: 'Concise message body to post on the shared board.' },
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
        path: { type: 'string', description: 'File or directory path of the artifact.' },
        summary: { type: 'string', description: 'Short summary of what changed or was produced.' },
        diff: { type: 'string', description: 'Optional unified diff excerpt.' },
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
] as const

const TOOL_ENDPOINTS: Readonly<Record<string, string>> = {
  board_read: '/api/board/read',
  board_post: '/api/board/post',
  publish_artifact: '/api/board/artifact',
  swarm_status: '/api/board/status',
}

const FETCH_TIMEOUT_MS = 30_000

function writeJsonRpc(message: unknown): void {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`)
  } catch {
    // Ignore EPIPE on closing stdout; error handler exits cleanly
  }
}

async function callBoardRest(
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const endpoint = TOOL_ENDPOINTS[toolName]
  if (!endpoint) {
    return {
      content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
      isError: true,
    }
  }

  const baseUrl = (process.env.DSH_SWARM_BOARD_URL ?? '').replace(/\/+$/, '')
  const token = process.env.DSH_SWARM_BOARD_TOKEN ?? ''
  if (!baseUrl || !token) {
    return {
      content: [{ type: 'text', text: 'Missing DSH_SWARM_BOARD_URL or DSH_SWARM_BOARD_TOKEN environment variable.' }],
      isError: true,
    }
  }

  try {
    const response = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    const text = await response.text()
    if (!response.ok) {
      return {
        content: [{ type: 'text', text: `Board API error (HTTP ${response.status}): ${text}` }],
        isError: true,
      }
    }
    return {
      content: [{ type: 'text', text }],
    }
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Board API network error: ${err instanceof Error ? err.message : String(err)}` }],
      isError: true,
    }
  }
}

async function handleJsonRpcLine(line: string): Promise<void> {
  let msg: Record<string, unknown>
  try {
    const parsed = JSON.parse(line) as unknown
    if (!parsed || typeof parsed !== 'object') return
    msg = parsed as Record<string, unknown>
  } catch {
    writeJsonRpc({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    })
    return
  }

  const id = msg.id
  const method = typeof msg.method === 'string' ? msg.method : ''
  const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>

  // Notifications have no id and expect no reply
  if (id === undefined) {
    return
  }

  if (method === 'initialize') {
    writeJsonRpc({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-swarm-board-stdio', version: '0.1.0' },
      },
    })
    return
  }

  if (method === 'ping') {
    writeJsonRpc({ jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'tools/list') {
    writeJsonRpc({
      jsonrpc: '2.0',
      id,
      result: { tools: BOARD_TOOLS },
    })
    return
  }

  if (method === 'tools/call') {
    const name = typeof params.name === 'string' ? params.name : ''
    const args = (params.arguments && typeof params.arguments === 'object'
      ? params.arguments
      : {}) as Record<string, unknown>
    const result = await callBoardRest(name, args)
    writeJsonRpc({ jsonrpc: '2.0', id, result })
    return
  }

  writeJsonRpc({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  })
}

let buffer = ''
let chain: Promise<void> = Promise.resolve()
let exiting = false

function shutdown(exitCode = 0): void {
  if (exiting) return
  exiting = true
  void chain.finally(() => {
    process.exit(exitCode)
  })
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => {
  buffer += chunk
  let nl = buffer.indexOf('\n')
  while (nl !== -1) {
    let line = buffer.slice(0, nl)
    buffer = buffer.slice(nl + 1)
    if (line.endsWith('\r')) {
      line = line.slice(0, -1)
    }
    if (line.trim().length > 0) {
      const captured = line
      chain = chain
        .then(() => handleJsonRpcLine(captured))
        .catch((err: unknown) => {
          process.stderr.write(
            `dsh-swarm-board-stdio error: ${err instanceof Error ? err.message : String(err)}\n`,
          )
        })
    }
    nl = buffer.indexOf('\n')
  }
})

process.stdin.on('end', () => shutdown(0))
process.stdin.on('close', () => shutdown(0))
process.stdin.on('error', () => shutdown(0))
process.stdout.on('error', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))
