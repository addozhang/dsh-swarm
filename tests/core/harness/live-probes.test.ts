import { afterAll, describe, expect, it } from 'vitest'
import { AcpDriver, findConfigOption } from '../../../src/core/harness/acp-driver.ts'
import { PiRpcDriver } from '../../../src/core/harness/pi-rpc-driver.ts'
import {
  BUILTIN_HARNESS_PRESETS,
  createDefaultHarnessConfig,
  resolveBinaryOnPath,
  scanLocalHarnesses,
} from '../../../src/core/harness/presets.ts'

const acpDriver = new AcpDriver({ probeTimeoutMs: 12_000 })
const piDriver = new PiRpcDriver({ probeTimeoutMs: 12_000 })

afterAll(async () => {
  await Promise.all([acpDriver.dispose(), piDriver.dispose()])
})

describe('Live read-only local harness probes', () => {
  it('scans local PATH non-destructively', async () => {
    const scanned = await scanLocalHarnesses()
    expect(scanned.length).toBe(BUILTIN_HARNESS_PRESETS.length)
    const dsh = scanned.find((s) => s.presetId === 'dsh-native')
    expect(dsh?.found).toBe(true)
  })

  it('probes agy acp (initialize handshake) if installed', async () => {
    const bin = await resolveBinaryOnPath('agy')
    if (!bin) return

    const preset = BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'agy')!
    const result = await acpDriver.probe(createDefaultHarnessConfig(preset, { enabled: true }), {
      deep: false,
    })
    expect(result.status).toBe('ready')
    expect(result.protocolVersion).toBe(1)
    expect(result.capabilities.loadSession).toBe(true)
    expect(result.capabilities.resumeSession).toBe(true)
    expect(result.capabilities.mcpStdio).toBe(true)
  }, 20_000)

  it('probes opencode acp (initialize + deep session/new -> session/delete) if installed', async () => {
    const bin = await resolveBinaryOnPath('opencode')
    if (!bin) return

    const preset = BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'opencode')!
    const result = await acpDriver.probe(createDefaultHarnessConfig(preset, { enabled: true }), {
      deep: true,
    })
    expect(result.status).toBe('ready')
    expect(result.protocolVersion).toBe(1)
    expect(result.capabilities.mcpHttp).toBe(true)
    expect(result.capabilities.resumeSession).toBe(true)
    expect(findConfigOption(result.configOptions, 'model')).toBeDefined()
    expect(findConfigOption(result.configOptions, 'thought_level')).toBeDefined()
  }, 25_000)

  it('probes omp acp (initialize handshake) if installed', async () => {
    const bin = await resolveBinaryOnPath('omp')
    if (!bin) return

    const preset = BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'omp')!
    const result = await acpDriver.probe(createDefaultHarnessConfig(preset, { enabled: true }), {
      deep: false,
    })
    expect(result.status).toBe('ready')
    expect(result.protocolVersion).toBe(1)
    expect(result.capabilities.mcpHttp).toBe(true)
    expect(result.capabilities.loadSession).toBe(true)
    expect(result.capabilities.resumeSession).toBe(true)
  }, 20_000)

  it('probes pi --mode rpc (deep --no-session get_state + models) if installed', async () => {
    const bin = await resolveBinaryOnPath('pi')
    if (!bin) return

    const preset = BUILTIN_HARNESS_PRESETS.find((p) => p.id === 'pi')!
    const result = await piDriver.probe(createDefaultHarnessConfig(preset, { enabled: true }), {
      deep: true,
    })
    expect(result.status).toBe('ready')
    expect(result.capabilities.nativeSteer).toBe(true)
    expect(result.capabilities.multiTurn).toBe(true)
    expect(findConfigOption(result.configOptions, 'thought_level')).toBeDefined()
  }, 20_000)
})
