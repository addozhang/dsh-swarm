/**
 * Standalone zero-dependency Pi Coding Agent extension (`lib/pi-board-ext.js`).
 *
 * Loaded per Swarm worker via `pi -e <bundle>/lib/pi-board-ext.js --mode rpc`.
 * Registers `board_read`, `board_post`, `publish_artifact`, and `swarm_status`
 * directly via `pi.registerTool()` calling DSH Swarm's loopback `BoardServer` REST API.
 *
 * STRICT INVARIANT: ZERO `@deepseek-ai/*` or external package imports.
 */

export interface PiToolResult {
  readonly content: Array<{ readonly type: 'text'; readonly text: string }>
  readonly details: Record<string, unknown>
}

export interface PiToolDefinition {
  readonly name: string
  readonly label: string
  readonly description: string
  readonly promptSnippet: string
  readonly promptGuidelines?: readonly string[]
  readonly parameters: {
    readonly type: 'object'
    readonly properties: Record<string, unknown>
    readonly required?: readonly string[]
  }
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<PiToolResult>
}

export interface PiExtensionApiLike {
  registerTool(tool: PiToolDefinition): void
}

async function postBoard(
  endpoint: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PiToolResult> {
  if (signal?.aborted) {
    return { content: [{ type: 'text', text: 'Cancelled' }], details: { cancelled: true } }
  }

  const baseUrl = (process.env.DSH_SWARM_BOARD_URL ?? '').replace(/\/+$/, '')
  const token = process.env.DSH_SWARM_BOARD_TOKEN ?? ''
  if (!baseUrl || !token) {
    return {
      content: [
        {
          type: 'text',
          text: 'Error: DSH_SWARM_BOARD_URL or DSH_SWARM_BOARD_TOKEN is not set for this worker.',
        },
      ],
      details: { error: 'missing_env' },
    }
  }

  const timeoutSignal = AbortSignal.timeout(30_000)
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

  try {
    const response = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: effectiveSignal,
    })
    const text = await response.text()
    if (!response.ok) {
      return {
        content: [{ type: 'text', text: `Board API error (HTTP ${response.status}): ${text}` }],
        details: { status: response.status, error: true },
      }
    }
    let parsed: Record<string, unknown> = {}
    try {
      const obj = JSON.parse(text) as unknown
      if (obj && typeof obj === 'object') parsed = obj as Record<string, unknown>
    } catch {
      // keep empty details
    }
    return {
      content: [{ type: 'text', text }],
      details: parsed,
    }
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Board API network error: ${err instanceof Error ? err.message : String(err)}` }],
      details: { error: true },
    }
  }
}

/**
 * Pi v1.10+ extension entrypoint (`pi -e lib/pi-board-ext.js`).
 */
export function dshSwarmBoardExtension(pi: PiExtensionApiLike): void {
  pi.registerTool({
    name: 'board_read',
    label: 'Read Swarm Board',
    description: 'Read messages from the shared Swarm message board, oldest first.',
    promptSnippet: 'Read messages from the shared Swarm board (`since`, `limit`)',
    promptGuidelines: [
      'Use board_read before claiming unassigned work or when notified of new board messages.',
    ],
    parameters: {
      type: 'object',
      properties: {
        since: { type: 'number', description: 'Return messages with seq strictly greater than this value.' },
        limit: { type: 'number', description: 'Maximum number of messages to return.' },
      },
    },
    execute: (_id, params, signal) => postBoard('/api/board/read', params ?? {}, signal),
  })

  pi.registerTool({
    name: 'board_post',
    label: 'Post to Swarm Board',
    description:
      'Post a message to the shared Swarm message board. Tag peers with `@name` or `@all`, and start final results with `[done]`.',
    promptSnippet: 'Post a status update, handoff, or `[done]` result to the Swarm board',
    promptGuidelines: [
      'Use board_post with `@coordinator [done] ...` when your assigned deliverable is complete.',
    ],
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Concise message body to post on the board.' },
      },
      required: ['text'],
    },
    execute: (_id, params, signal) => postBoard('/api/board/post', params ?? {}, signal),
  })

  pi.registerTool({
    name: 'publish_artifact',
    label: 'Publish Swarm Artifact',
    description: 'Publish a file or diff artifact summary to the shared Swarm message board.',
    promptSnippet: 'Publish a deliverable file/diff artifact onto the shared Swarm board',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the artifact file or directory.' },
        summary: { type: 'string', description: 'Short summary of the artifact.' },
        diff: { type: 'string', description: 'Optional unified diff excerpt.' },
      },
      required: ['path', 'summary'],
    },
    execute: (_id, params, signal) => postBoard('/api/board/artifact', params ?? {}, signal),
  })

  pi.registerTool({
    name: 'swarm_status',
    label: 'Swarm Status',
    description: 'Inspect the current Swarm goal, workstream threads, and live worker roster.',
    promptSnippet: 'Inspect the current Swarm goal, workstreams, and live worker roster',
    parameters: {
      type: 'object',
      properties: {},
    },
    execute: (_id, _params, signal) => postBoard('/api/board/status', {}, signal),
  })
}

export default dshSwarmBoardExtension
