import { describe, expect, it } from 'vitest'
import { HarnessRegistry } from '../../../src/core/harness/registry.ts'
import type {
  CredentialPort,
  HarnessConfig,
  HarnessDriver,
  HarnessProbeResult,
  StoragePort,
  TeamPreset,
} from '../../../src/core/harness/types.ts'

function createMemoryStorage(): StoragePort {
  const harnesses = new Map<string, HarnessConfig>()
  const probes = new Map<string, HarnessProbeResult>()
  const presets = new Map<string, TeamPreset>()
  const sessionConfigs = new Map<string, import('../../../src/core/harness/types.ts').SessionEngineConfig>()
  return {
    listHarnesses: () => [...harnesses.values()],
    getHarness: (id) => harnesses.get(id),
    saveHarness: (c) => {
      harnesses.set(c.id, c)
    },
    deleteHarness: (id) => harnesses.delete(id),
    getProbeCache: (id) => probes.get(id),
    listProbeCaches: () => [...probes.values()],
    saveProbeCache: (p) => {
      probes.set(p.harnessId, p)
    },
    deleteProbeCache: (id) => {
      probes.delete(id)
    },
    listTeamPresets: () => [...presets.values()],
    getTeamPreset: (id) => presets.get(id),
    saveTeamPreset: (p) => {
      presets.set(p.id, p)
    },
    deleteTeamPreset: (id) => presets.delete(id),
    getSessionConfig: (sid) => sessionConfigs.get(sid) ?? null,
    saveSessionConfig: (sid, cfg) => {
      sessionConfigs.set(sid, cfg)
    },
    deleteSessionConfig: (sid) => sessionConfigs.delete(sid),
    close: () => {},
  }
}

describe('HarnessRegistry', () => {
  it('seeds defaults, supports Tier-2 driver registration, credential resolution, and CRUD', async () => {
    const storage = createMemoryStorage()
    const secrets = new Map<string, string>([['CUSTOM_API_KEY', 'sk-secret-123']])
    const credentials: CredentialPort = {
      resolve: async (ref) => secrets.get(ref),
      describe: async (ref) => ({
        ref,
        configured: secrets.has(ref),
        writable: true,
      }),
      set: async (ref, val) => {
        secrets.set(ref, val)
      },
      unset: async (ref) => {
        secrets.delete(ref)
      },
    }

    let seenProbeEnv: Readonly<Record<string, string>> | undefined
    let seenProbeDeep: boolean | undefined
    const customDriver: HarnessDriver = {
      transport: 'custom-proto',
      probe: async (config, options) => {
        seenProbeEnv = options?.env
        seenProbeDeep = options?.deep
        return {
          harnessId: config.id,
          status: 'ready',
          probedAt: new Date().toISOString(),
          capabilities: {
            multiTurn: true,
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
        }
      },
      openSession: async () => {
        throw new Error('not needed')
      },
      dispose: async () => {},
    }

    const registry = new HarnessRegistry({ storage, credentials })
    const unregister = registry.registerDriver(customDriver)

    const initial = registry.listHarnesses()
    const dshSummary = initial.find((h) => h.config.id === 'dsh-native')
    const agySummary = initial.find((h) => h.config.id === 'agy')
    const piSummary = initial.find((h) => h.config.id === 'pi')
    const ompRpcSummary = initial.find((h) => h.config.id === 'omp-rpc')
    expect(dshSummary?.supportedTransports).toEqual(['dsh-native'])
    expect(dshSummary?.safetyNote).toContain('Settings > Models')
    expect(agySummary?.supportedTransports).toEqual(['acp-stdio'])
    expect(agySummary?.cliHints).toContain('--sandbox')
    expect(piSummary?.supportedTransports).toEqual(['pi-rpc'])
    expect(piSummary?.safetyNote).toContain('without per-call approval prompts')
    expect(ompRpcSummary?.supportedTransports).toEqual(['pi-rpc'])
    expect(ompRpcSummary?.cliHints).toContain('--approval-mode=always-ask|write|yolo')

    const created = registry.upsertHarness({
      id: 'my-custom',
      name: 'My Custom Agent',
      enabled: true,
      transport: 'custom-proto',
      command: 'my-agent',
      args: ['serve'],
      env: [{ key: 'API_KEY', credentialRef: 'CUSTOM_API_KEY' }],
      defaultPermissionPolicy: 'auto-safe',
      defaultWorktreePolicy: 'branch',
      injectBoardMcp: true,
      maxConcurrency: 2,
      idleTtlMs: 60_000,
    })
    expect(created.config.id).toBe('my-custom')

    const { probe } = await registry.probeHarness('my-custom')
    expect(probe.status).toBe('ready')
    expect(seenProbeEnv).toEqual({ API_KEY: 'sk-secret-123' })
    expect(seenProbeDeep).toBe(true)

    expect(() => registry.deleteHarness('dsh-native')).toThrow()
    expect(registry.deleteHarness('my-custom')).toBe(true)

    unregister()
    expect(registry.getDriver('custom-proto')).toBeUndefined()
  })

  it('fetches & imports from ACP Registry and degrades gracefully when offline', async () => {
    const storage = createMemoryStorage()
    const okFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          agents: [
            {
              id: 'claude-acp',
              name: 'Claude Code ACP',
              version: '1.0.0',
              description: 'Claude via ACP',
              distribution: {
                npx: { package: '@agentclientprotocol/claude-agent-acp', args: [] },
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )

    const registry = new HarnessRegistry({ storage, fetchImpl: okFetch })
    const fetched = await registry.fetchAcpRegistry()
    expect(fetched.error).toBeUndefined()
    expect(fetched.agents).toHaveLength(1)
    expect(fetched.agents[0]?.command).toBe('npx')

    const imported = await registry.importFromAcpRegistry('claude-acp')
    expect(imported.harness.config.id).toBe('acp-claude-acp')
    expect(imported.harness.config.args).toEqual(['-y', '@agentclientprotocol/claude-agent-acp'])

    const offlineRegistry = new HarnessRegistry({
      storage,
      fetchImpl: async () => {
        throw new Error('ENOTFOUND')
      },
    })
    const offline = await offlineRegistry.fetchAcpRegistry({ refresh: true })
    expect(offline.agents).toEqual([])
    expect(offline.error).toContain('ENOTFOUND')
  })

  it('supports TeamPreset CRUD', () => {
    const storage = createMemoryStorage()
    const registry = new HarnessRegistry({ storage })

    const saved = registry.upsertTeamPreset({
      id: 'default-team',
      name: 'Full-Stack Swarm',
      coordinatorHarnessId: 'dsh-native',
      participants: [
        { id: 'p1', harnessId: 'agy', roleName: 'architect', count: 1 },
        { id: 'p2', harnessId: 'opencode', roleName: 'coder', count: 2 },
      ],
    })
    expect(saved.id).toBe('default-team')
    expect(registry.listTeamPresets()).toHaveLength(1)
    expect(registry.deleteTeamPreset('default-team')).toBe(true)
    expect(registry.listTeamPresets()).toHaveLength(0)
  })
})
