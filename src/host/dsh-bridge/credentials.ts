/**
 * DSH Credential Anti-Corruption Bridge (`src/host/dsh-bridge/credentials.ts`).
 *
 * Wraps DSH's `ctx.credentials` (`@deepseek-ai/dsh-credentials`) behind the
 * DSH-agnostic `CredentialPort` interface. Secrets are resolved per spawn and
 * never serialized to SQLite or sent to the browser.
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  credentialRef,
  isCredentialRefName,
  resolveCredentialRef,
  type CredentialProvider,
} from '@deepseek-ai/dsh-credentials'
import type { CredentialPort, CredentialStatus, HarnessConfig } from '../../core/harness/types.ts'

export class DshCredentialBridge implements CredentialPort {
  constructor(private readonly ctx: Context) {}

  private provider(): CredentialProvider | undefined {
    return this.ctx.get('credentials') as CredentialProvider | undefined
  }

  async resolve(ref: string): Promise<string | undefined> {
    if (!isCredentialRefName(ref)) return undefined
    const branded = credentialRef(ref)
    const provider = this.provider()
    if (provider !== undefined) {
      const resolved = await resolveCredentialRef(this.ctx, branded)
      return resolved && resolved.length > 0 ? resolved : undefined
    }
    const ambient = process.env[ref]
    return ambient && ambient.length > 0 ? ambient : undefined
  }

  async describe(ref: string): Promise<CredentialStatus> {
    if (!isCredentialRefName(ref)) {
      return { ref, configured: false, writable: false }
    }
    const branded = credentialRef(ref)
    const provider = this.provider()
    if (provider !== undefined) {
      const info = await provider.describe(branded)
      return {
        ref,
        configured: info.configured,
        ...(info.source !== undefined ? { source: info.source } : {}),
        writable: info.writable,
        ...(info.masked !== undefined ? { preview: info.masked } : {}),
      }
    }
    const ambient = process.env[ref]
    return {
      ref,
      configured: Boolean(ambient && ambient.length > 0),
      ...(ambient && ambient.length > 0 ? { source: 'env' } : {}),
      writable: false,
    }
  }

  async set(ref: string, value: string): Promise<void> {
    if (!isCredentialRefName(ref)) {
      throw new Error(`Invalid credential reference name "${ref}": must match /^[A-Za-z_][A-Za-z0-9_]*$/`)
    }
    if (value.length === 0) {
      throw new Error(`Credential value for "${ref}" must be non-empty (use unset to remove)`)
    }
    const provider = this.provider()
    if (provider === undefined) {
      throw new Error('DSH credentials service is unavailable in this profile')
    }
    await provider.set(credentialRef(ref), value)
  }

  async unset(ref: string): Promise<void> {
    if (!isCredentialRefName(ref)) {
      throw new Error(`Invalid credential reference name "${ref}": must match /^[A-Za-z_][A-Za-z0-9_]*$/`)
    }
    const provider = this.provider()
    if (provider === undefined) {
      throw new Error('DSH credentials service is unavailable in this profile')
    }
    await provider.unset(credentialRef(ref))
  }
}

/**
 * Resolve a harness config's environment entries into a fresh spawn-time env map.
 * Secret references are resolved on demand and never cached.
 */
export async function resolveHarnessEnv(
  config: HarnessConfig,
  credentials: CredentialPort,
): Promise<Record<string, string>> {
  const env: Record<string, string> = {}
  for (const entry of config.env) {
    if (entry.credentialRef) {
      const secret = await credentials.resolve(entry.credentialRef)
      if (secret !== undefined) env[entry.key] = secret
    } else if (entry.value !== undefined) {
      env[entry.key] = entry.value
    }
  }
  return env
}
