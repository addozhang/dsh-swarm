import { spawn } from 'node:child_process'
import http from 'node:http'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PiRpcDriver,
  type PiRpcProcessFactory,
  type PiRpcProcessLike,
} from '../../../src/core/harness/pi-rpc-driver.ts'
import { BUILTIN_HARNESS_PRESETS, createDefaultHarnessConfig } from '../../../src/core/harness/presets.ts'
import type { BoardMessage, SwarmArtifact, SwarmSnapshot } from '../../../src/core/harness/types.ts'
import {
  BOARD_MCP_TOOLS,
  BoardServer,
  resolveBoardAttachment,
  type BoardServerHandler,
  type BoardTokenIdentity,
} from '../../../src/core/swarm/board-server.ts'
import {
  dshSwarmBoardExtension,
  type PiToolDefinition,
} from '../../../src/pi-board-ext-entry.ts'

function createInMemoryBoardHandler() {
  const messages: BoardMessage[] = []
  let seq = 0

  const swarmSnapshot: SwarmSnapshot = {
    id: 'swarm-1',
    sessionId: 'sess-1',
    title: 'Test Swarm',
    goal: 'Verify shared board',
    status: 'running',
    coordinatorHarnessId: 'dsh-native',
    sourceCwd: '/tmp',
    threads: [{ id: 't1', title: 'Core', goal: 'Build core', workerNames: ['agy-1'], status: 'in_progress' }],
    workers: [],
    pendingPermissions: [],
    boardHead: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }

  const handler: BoardServerHandler = {
    readBoard: (_ctx, params) => {
      const since = params.since ?? 0
      const limit = params.limit ?? 50
      const filtered = messages.filter((m) => m.seq > since).slice(0, limit)
      return { messages: filtered, head: seq }
    },
    postMessage: (ctx: BoardTokenIdentity, params) => {
      seq += 1
      const msg: BoardMessage = {
        seq,
        swarmId: ctx.swarmId,
        sender: ctx.workerName,
        mentions: [],
        text: params.text,
        artifacts: [...(params.artifacts ?? [])],
        isDone: params.text.includes('[done]'),
        createdAt: Date.now(),
      }
      messages.push(msg)
      return msg
    },
    publishArtifact: (ctx: BoardTokenIdentity, params) => {
      const artifact: SwarmArtifact = {
        id: `art-${seq + 1}`,
        path: params.path,
        summary: params.summary,
        diff: params.diff,
        createdAt: Date.now(),
        author: ctx.workerName,
      }
      seq += 1
      const message: BoardMessage = {
        seq,
        swarmId: ctx.swarmId,
        sender: ctx.workerName,
        mentions: [],
        text: `Published artifact ${params.path}: ${params.summary}`,
        artifacts: [artifact],
        isDone: false,
        createdAt: Date.now(),
      }
      messages.push(message)
      return { artifact, message }
    },
    getStatus: () => ({ ...swarmSnapshot, boardHead: seq }),
  }

  return { handler, messages }
}

describe('BoardServer (Dual-Head REST + Streamable HTTP MCP)', () => {
  let server: BoardServer | undefined

  afterEach(async () => {
    await server?.stop()
    server = undefined
  })

  it('enforces per-worker scoped bearer tokens and serves Streamable HTTP MCP tools', async () => {
    const { handler, messages } = createInMemoryBoardHandler()
    server = new BoardServer({ handler })
    const baseUrl = await server.start()

    // Unauthenticated request -> 401
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    expect(unauth.status).toBe(401)

    const token = server.issueToken({
      swarmId: 'swarm-1',
      workerId: 'w-opencode',
      workerName: 'coder-opencode',
    })
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    }

    // MCP initialize
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    expect(initRes.status).toBe(200)
    const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } }
    expect(initJson.result.serverInfo.name).toBe('dsh-swarm-board')

    // MCP notification -> 202
    const notifRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    expect(notifRes.status).toBe(202)

    // MCP tools/list
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } }
    expect(listJson.result.tools.map((t) => t.name)).toEqual(BOARD_MCP_TOOLS.map((t) => t.name))

    // MCP tools/call -> board_post (sender is bound to token's workerName!)
    const postRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'board_post', arguments: { text: '@coordinator [done] finished API' } },
      }),
    })
    expect(postRes.status).toBe(200)
    expect(messages).toHaveLength(1)
    expect(messages[0]?.sender).toBe('coder-opencode')
    expect(messages[0]?.isDone).toBe(true)

    // MCP tools/call -> publish_artifact + swarm_status + board_read
    const artRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'publish_artifact',
          arguments: { path: 'src/api.ts', summary: 'Added endpoint', diff: '+export const ok = true' },
        },
      }),
    })
    expect(artRes.status).toBe(200)
    expect(messages).toHaveLength(2)
    expect(messages[1]?.artifacts[0]?.author).toBe('coder-opencode')

    const readRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'board_read', arguments: { since: 1 } },
      }),
    })
    const readJson = (await readRes.json()) as { result: { content: Array<{ text: string }> } }
    const readParsed = JSON.parse(readJson.result.content[0]!.text) as { messages: BoardMessage[]; head: number }
    expect(readParsed.head).toBe(2)
    expect(readParsed.messages).toHaveLength(1)
    expect(readParsed.messages[0]?.seq).toBe(2)

    // Revoking swarm invalidates token immediately
    expect(server.revokeSwarm('swarm-1')).toBe(1)
    const afterRevoke = await fetch(`${baseUrl}/api/board/status`, {
      method: 'POST',
      headers,
      body: '{}',
    })
    expect(afterRevoke.status).toBe(401)
  })

  it('rejects non-loopback Host headers (DNS rebinding), enforces auth before 405, and closes keep-alive sockets on stop()', async () => {
    const { handler } = createInMemoryBoardHandler()
    server = new BoardServer({ handler })
    const baseUrl = await server.start()
    const parsedUrl = new URL(baseUrl)
    const port = Number(parsedUrl.port)
    const token = server.issueToken({
      swarmId: 'swarm-1',
      workerId: 'w-sec',
      workerName: 'sec-worker',
    })

    // 1. Unauthenticated GET /mcp returns 401 (auth checked before method 405)
    const unauthGet = await fetch(`${baseUrl}/mcp`, { method: 'GET' })
    expect(unauthGet.status).toBe(401)

    // Authenticated GET /mcp returns 405
    const authGet = await fetch(`${baseUrl}/mcp`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(authGet.status).toBe(405)

    // 2. Non-loopback Host header rejected with 403 even with a valid Bearer token
    const evilHostStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/board/status',
          method: 'POST',
          headers: {
            Host: 'evil.example:1234',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Content-Length': 2,
          },
        },
        (res) => {
          res.resume()
          resolveStatus(res.statusCode ?? 0)
        },
      )
      req.on('error', rejectStatus)
      req.end('{}')
    })
    expect(evilHostStatus).toBe(403)

    // 3. Active HTTP keep-alive socket does not block server.stop()
    const keepAliveAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000 })
    try {
      const okStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: '/api/board/status',
            method: 'POST',
            agent: keepAliveAgent,
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              'Content-Length': 2,
            },
          },
          (res) => {
            res.resume()
            res.on('end', () => resolveStatus(res.statusCode ?? 0))
          },
        )
        req.on('error', rejectStatus)
        req.end('{}')
      })
      expect(okStatus).toBe(200)

      const stopStart = Date.now()
      await server.stop()
      const stopElapsedMs = Date.now() - stopStart
      server = undefined
      expect(stopElapsedMs).toBeLessThan(1500)
    } finally {
      keepAliveAgent.destroy()
    }
  })

  it('bridges real spawned board-mcp-stdio subprocess to loopback BoardServer', async () => {
    const { handler, messages } = createInMemoryBoardHandler()
    server = new BoardServer({ handler })
    const baseUrl = await server.start()
    const token = server.issueToken({
      swarmId: 'swarm-1',
      workerId: 'w-agy',
      workerName: 'architect-agy',
    })

    const proxyEntry = resolve(process.cwd(), 'src/board-mcp-stdio-entry.ts')
    const child = spawn(process.execPath, [proxyEntry], {
      env: {
        ...process.env,
        DSH_SWARM_BOARD_URL: baseUrl,
        DSH_SWARM_BOARD_TOKEN: token,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const responses: Array<Record<string, unknown>> = []
    let buf = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buf += chunk
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line) responses.push(JSON.parse(line) as Record<string, unknown>)
        nl = buf.indexOf('\n')
      }
    })

    const send = (obj: unknown) => {
      child.stdin.write(`${JSON.stringify(obj)}\n`)
    }
    const waitForId = async (id: number) => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const found = responses.find((r) => r.id === id)
        if (found) return found
        await new Promise((r) => setTimeout(r, 15))
      }
      throw new Error(`Timed out waiting for stdio response id=${id}`)
    }

    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
      const init = await waitForId(1)
      expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe('dsh-swarm-board-stdio')

      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      const listed = await waitForId(2)
      expect(((listed.result as { tools: unknown[] }).tools)).toHaveLength(4)

      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'board_post', arguments: { text: '@coder-opencode spec ready' } },
      })
      await waitForId(3)
      expect(messages).toHaveLength(1)
      expect(messages[0]?.sender).toBe('architect-agy')

      send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'swarm_status', arguments: {} },
      })
      const status = await waitForId(4)
      const statusText = ((status.result as { content: Array<{ text: string }> }).content[0]!).text
      expect(JSON.parse(statusText).swarm.id).toBe('swarm-1')
    } finally {
      child.stdin.end()
      await new Promise<void>((res) => child.once('exit', () => res()))
    }
  })

  it('registers all 4 tools in pi-board-ext-entry and executes against loopback BoardServer', async () => {
    const { handler, messages } = createInMemoryBoardHandler()
    server = new BoardServer({ handler })
    const baseUrl = await server.start()
    const token = server.issueToken({
      swarmId: 'swarm-1',
      workerId: 'w-pi',
      workerName: 'verifier-pi',
    })

    const prevUrl = process.env.DSH_SWARM_BOARD_URL
    const prevTok = process.env.DSH_SWARM_BOARD_TOKEN
    process.env.DSH_SWARM_BOARD_URL = baseUrl
    process.env.DSH_SWARM_BOARD_TOKEN = token

    try {
      const registered = new Map<string, PiToolDefinition>()
      dshSwarmBoardExtension({
        registerTool: (tool) => registered.set(tool.name, tool),
      })

      expect([...registered.keys()]).toEqual(['board_read', 'board_post', 'publish_artifact', 'swarm_status'])
      for (const tool of registered.values()) {
        expect(tool.promptSnippet.length).toBeGreaterThan(5)
      }

      const postRes = await registered.get('board_post')!.execute('c1', { text: '@coordinator [done] tests green' })
      expect(postRes.content[0]?.text).toContain('verifier-pi')
      expect(messages[0]?.sender).toBe('verifier-pi')

      const readRes = await registered.get('board_read')!.execute('c2', { since: 0 })
      expect(readRes.details.head).toBe(1)
    } finally {
      if (prevUrl === undefined) delete process.env.DSH_SWARM_BOARD_URL
      else process.env.DSH_SWARM_BOARD_URL = prevUrl
      if (prevTok === undefined) delete process.env.DSH_SWARM_BOARD_TOKEN
      else process.env.DSH_SWARM_BOARD_TOKEN = prevTok
    }
  })
})

describe('resolveBoardAttachment & PiRpcDriver worker isolation', () => {
  it('selects exact per-harness attachment based on transport and mcpHttp capability', () => {
    const common = {
      serverUrl: 'http://127.0.0.1:45678/',
      workerToken: 'dshb_tok',
      stdioProxyPath: '/opt/dsh-swarm/lib/board-mcp-stdio.js',
      piExtensionPath: '/opt/dsh-swarm/lib/pi-board-ext.js',
      nodeExecutable: '/usr/local/bin/node',
    }

    expect(resolveBoardAttachment({ ...common, transport: 'dsh-native' })).toEqual({ kind: 'in-process' })

    expect(
      resolveBoardAttachment({ ...common, transport: 'acp-stdio', capabilities: { mcpHttp: true } }),
    ).toEqual({
      kind: 'acp-http',
      mcpServer: {
        type: 'http',
        name: 'dsh-swarm-board',
        url: 'http://127.0.0.1:45678/mcp',
        headers: { Authorization: 'Bearer dshb_tok' },
      },
    })

    expect(
      resolveBoardAttachment({ ...common, transport: 'acp-stdio', capabilities: { mcpHttp: false } }),
    ).toEqual({
      kind: 'acp-stdio',
      mcpServer: {
        type: 'stdio',
        name: 'dsh-swarm-board',
        command: '/usr/local/bin/node',
        args: ['/opt/dsh-swarm/lib/board-mcp-stdio.js'],
        env: {
          DSH_SWARM_BOARD_URL: 'http://127.0.0.1:45678',
          DSH_SWARM_BOARD_TOKEN: 'dshb_tok',
        },
      },
    })

    expect(resolveBoardAttachment({ ...common, transport: 'pi-rpc' })).toEqual({
      kind: 'pi-extension',
      extensionPath: '/opt/dsh-swarm/lib/pi-board-ext.js',
      extraArgs: ['-e', '/opt/dsh-swarm/lib/pi-board-ext.js'],
      extraEnv: {
        DSH_SWARM_BOARD_URL: 'http://127.0.0.1:45678',
        DSH_SWARM_BOARD_TOKEN: 'dshb_tok',
      },
    })
  })

  it('passes extraArgs & extraEnv on PiRpcDriver and shuts down isolated swarm worker on close', async () => {
    const spawns: Array<{ args: readonly string[]; env: Record<string, string>; shutdownCalled: boolean }> = []
    const factory: PiRpcProcessFactory = (_cmd, args, env) => {
      const record = { args: [...args], env: { ...env }, shutdownCalled: false }
      spawns.push(record)
      const fake: PiRpcProcessLike = {
        closed: false,
        getStderr: () => '',
        onEvent: () => () => {},
        sendCommand: async (payload) => {
          if (payload.type === 'get_state') {
            return { type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-w1' } }
          }
          return { type: 'response', command: String(payload.type), success: true, data: {} }
        },
        shutdown: async () => {
          record.shutdownCalled = true
        },
      }
      return fake
    }

    const driver = new PiRpcDriver({ processFactory: factory })
    const config = createDefaultHarnessConfig(BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'pi')!, {
      enabled: true,
    })

    const worker = await driver.openSession({
      config,
      cwd: '/tmp',
      extraArgs: ['-e', '/opt/dsh-swarm/lib/pi-board-ext.js'],
      extraEnv: {
        DSH_SWARM_BOARD_URL: 'http://127.0.0.1:45678',
        DSH_SWARM_BOARD_TOKEN: 'dshb_secret',
      },
    })

    expect(spawns).toHaveLength(1)
    expect(spawns[0]?.args).toEqual(['--mode', 'rpc', '-e', '/opt/dsh-swarm/lib/pi-board-ext.js'])
    expect(spawns[0]?.env.DSH_SWARM_BOARD_TOKEN).toBe('dshb_secret')

    // Closing an isolated swarm worker shuts down the process instead of returning it to the shared pool
    await worker.close()
    expect(spawns[0]?.shutdownCalled).toBe(true)

    // Opening a normal non-swarm session spawns a fresh clean process without the swarm token
    const normal = await driver.openSession({ config, cwd: '/tmp' })
    expect(spawns).toHaveLength(2)
    expect(spawns[1]?.env.DSH_SWARM_BOARD_TOKEN).toBeUndefined()
    await normal.close()
    await driver.dispose()
  })
})
