/**
 * Runtime DSH Host Compatibility Probe (`src/host/dsh-bridge/compat.ts`).
 *
 * Inspects which DSH Cordis Host services are present in the active profile so
 * the plugin degrades gracefully and reports exact bridge health to the UI.
 */

import type { Context } from '@deepseek-ai/cordis'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CompatBridgeStatus, CompatReport } from '../../core/harness/types.ts'

interface CompatManifestSlice {
  readonly pluginVersion: string
  readonly supportedDshRange: string
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url))

function readCompatManifest(): CompatManifestSlice {
  for (const candidate of [
    join(THIS_DIR, '../../../dsh-compat.json'),
    join(THIS_DIR, '../dsh-compat.json'),
  ]) {
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as Partial<CompatManifestSlice>
        return {
          pluginVersion: parsed.pluginVersion ?? '0.1.0',
          supportedDshRange: parsed.supportedDshRange ?? '>=0.2.1 <1.0.0',
        }
      } catch {
        // Fall through to defaults.
      }
    }
  }
  return { pluginVersion: '0.1.0', supportedDshRange: '>=0.2.1 <1.0.0' }
}

function detectDshRuntimeVersion(ctx: Context): string | undefined {
  const profileContext = ctx.get('profileContext') as { dshVersion?: unknown } | undefined
  if (typeof profileContext?.dshVersion === 'string' && profileContext.dshVersion.length > 0) {
    return profileContext.dshVersion
  }
  try {
    const req = createRequire(import.meta.url)
    const pkg = req('@deepseek-ai/dsh-agent/package.json') as { version?: unknown }
    if (typeof pkg.version === 'string' && pkg.version.length > 0) return pkg.version
  } catch {
    // Package metadata may be unresolvable in isolated tests.
  }
  return undefined
}

const HOST_SERVICE_PROBES: ReadonlyArray<{
  readonly service: string
  readonly label: string
  readonly required: boolean
}> = [
  { service: 'connection', label: 'connection.rpc', required: true },
  { service: 'webServer', label: 'webServer.upgrade', required: true },
  { service: 'credentials', label: 'credentials', required: false },
  { service: 'sessionController', label: 'sessionController', required: false },
  { service: 'workspaceRegistry', label: 'workspaceRegistry', required: false },
  { service: 'tools', label: 'tools', required: false },
  { service: 'approval', label: 'approval', required: false },
  { service: 'llm', label: 'llm', required: false },
]

export function probeHostCompat(
  ctx: Context,
  extraBridges: readonly CompatBridgeStatus[] = [],
): CompatReport {
  const manifest = readCompatManifest()
  const dshVersion = detectDshRuntimeVersion(ctx)
  const bridges: CompatBridgeStatus[] = HOST_SERVICE_PROBES.map(({ service, label, required }) => {
    const instance = ctx.get(service)
    if (instance !== undefined) {
      return { name: label, side: 'host', status: 'active' }
    }
    return {
      name: label,
      side: 'host',
      status: required ? 'unavailable' : 'degraded',
      detail: `Host service "${service}" is not mounted in this profile`,
    }
  })

  for (const extra of extraBridges) {
    bridges.push(extra)
  }

  return {
    pluginVersion: manifest.pluginVersion,
    ...(dshVersion !== undefined ? { dshVersion } : {}),
    supportedRange: manifest.supportedDshRange,
    bridges,
  }
}
