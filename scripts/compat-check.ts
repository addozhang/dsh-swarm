#!/usr/bin/env tsx
/**
 * Static DSH compatibility checker (`pnpm compat:check`).
 *
 * Verifies that a target DeepSeek Harness checkout still exposes every UI slot,
 * `PLATFORM_MODULES` entry, Host export (`appendPluginRecord`), and bundle row
 * (`agent-loop`) listed in `dsh-compat.json`.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

interface CompatManifest {
  readonly pluginVersion: string
  readonly testedDshVersion: string
  readonly supportedDshRange: string
  readonly requiredPlatformModules: readonly string[]
  readonly uiSlots: readonly string[]
  readonly hostContracts: {
    readonly sessionStoreAppendPluginRecord: string
    readonly platformModulesFile: string
    readonly agentLoopEntryId: string
  }
}

interface CheckResult {
  readonly category: string
  readonly item: string
  readonly ok: boolean
  readonly detail: string
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')

function parseDshRoot(argv: readonly string[]): string {
  let positional: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg || arg === '--') continue
    if (arg === '--dsh-root') {
      const next = argv[i + 1]
      if (!next) {
        console.error('[compat:check] Missing path after --dsh-root')
        process.exit(1)
      }
      return resolve(next)
    }
    if (arg.startsWith('--dsh-root=')) {
      const value = arg.slice('--dsh-root='.length)
      if (!value) {
        console.error('[compat:check] Empty value for --dsh-root=')
        process.exit(1)
      }
      return resolve(value)
    }
    if (arg.startsWith('-')) {
      console.error(`[compat:check] Unknown option: ${arg}`)
      process.exit(1)
    }
    positional ??= arg
  }
  if (positional) return resolve(positional)
  if (process.env.DSH_ROOT) return resolve(process.env.DSH_ROOT)
  return resolve(REPO_ROOT, '..', 'dsh')
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'lib' || entry === 'tests' || entry.startsWith('.')) continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) walkSourceFiles(full, out)
    else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) out.push(full)
  }
  return out
}

function parseSemver(version: string): { major: number; minor: number; patch: number } | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (!m) return undefined
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

function compareSemver(a: { major: number; minor: number; patch: number }, b: { major: number; minor: number; patch: number }): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

function satisfiesRange(version: string, range: string): boolean {
  const parsed = parseSemver(version)
  if (!parsed) return false
  const clauses = range.trim().split(/\s+/).filter(Boolean)
  for (const clause of clauses) {
    const match = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/.exec(clause)
    if (!match) return false
    const op = match[1] ?? '='
    const target = parseSemver(match[2]!)!
    const cmp = compareSemver(parsed, target)
    if (op === '>=' && cmp < 0) return false
    if (op === '<=' && cmp > 0) return false
    if (op === '>' && cmp <= 0) return false
    if (op === '<' && cmp >= 0) return false
    if (op === '=' && cmp !== 0) return false
  }
  return true
}

function main(): void {
  const dshRoot = parseDshRoot(process.argv.slice(2))
  const compatPath = join(REPO_ROOT, 'dsh-compat.json')
  const compat = JSON.parse(readFileSync(compatPath, 'utf8')) as CompatManifest

  if (!existsSync(dshRoot)) {
    console.error(`[compat:check] DSH root not found: ${dshRoot}`)
    console.error('Pass --dsh-root <path> or set DSH_ROOT.')
    process.exit(1)
  }

  const results: CheckResult[] = []

  // 1. Check DSH version against dsh-compat.json
  const appBootPkgPath = join(dshRoot, 'packages/boot/app-boot/package.json')
  if (existsSync(appBootPkgPath)) {
    const pkg = JSON.parse(readFileSync(appBootPkgPath, 'utf8')) as { version?: string }
    const dshVersion = pkg.version ?? 'unknown'
    const inRange = satisfiesRange(dshVersion, compat.supportedDshRange)
    const exactNote = dshVersion === compat.testedDshVersion ? 'exact tested match' : `tested=${compat.testedDshVersion}`
    results.push({
      category: 'version',
      item: `dsh ${dshVersion} in ${compat.supportedDshRange}`,
      ok: inRange,
      detail: inRange ? exactNote : `version ${dshVersion} outside ${compat.supportedDshRange}`,
    })
  } else {
    results.push({
      category: 'version',
      item: 'packages/boot/app-boot/package.json',
      ok: false,
      detail: 'file not found',
    })
  }

  // 2. Check PLATFORM_MODULES in packages/client/web/src/platform.ts
  const platformPath = join(dshRoot, compat.hostContracts.platformModulesFile)
  const platformSource = existsSync(platformPath) ? readFileSync(platformPath, 'utf8') : ''
  for (const mod of compat.requiredPlatformModules) {
    const found = platformSource.includes(`'${mod}'`) || platformSource.includes(`"${mod}"`)
    results.push({
      category: 'platform-module',
      item: mod,
      ok: found,
      detail: found ? compat.hostContracts.platformModulesFile : `missing from ${compat.hostContracts.platformModulesFile}`,
    })
  }

  // 3. Check UI slots & services across packages/client/*/src/
  const clientFiles = walkSourceFiles(join(dshRoot, 'packages/client'))
  const fileContents = new Map<string, string>()
  for (const file of clientFiles) {
    fileContents.set(file, readFileSync(file, 'utf8'))
  }
  for (const slot of compat.uiSlots) {
    let matchedFile: string | undefined
    const needleSingle = `'${slot}'`
    const needleDouble = `"${slot}"`
    for (const [file, content] of fileContents) {
      if (slot === 'main' && !file.includes('ui-layout')) continue
      if (content.includes(needleSingle) || content.includes(needleDouble)) {
        matchedFile = file.slice(dshRoot.length + 1)
        break
      }
    }
    results.push({
      category: 'ui-slot',
      item: slot,
      ok: matchedFile !== undefined,
      detail: matchedFile ?? 'not found in packages/client/*/src/',
    })
  }

  // 4. Check appendPluginRecord export in session-store
  const sessionStorePath = join(dshRoot, compat.hostContracts.sessionStoreAppendPluginRecord)
  const sessionStoreSource = existsSync(sessionStorePath) ? readFileSync(sessionStorePath, 'utf8') : ''
  const hasAppendPluginRecord = /export\s+(?:async\s+)?function\s+appendPluginRecord\b/.test(sessionStoreSource)
  results.push({
    category: 'host-contract',
    item: 'appendPluginRecord',
    ok: hasAppendPluginRecord,
    detail: hasAppendPluginRecord ? compat.hostContracts.sessionStoreAppendPluginRecord : 'export not found',
  })

  // 5. Check agent-loop entry ID in packages/bundle/base/cordis.patch.yml
  const basePatchPath = join(dshRoot, 'packages/bundle/base/cordis.patch.yml')
  const basePatchSource = existsSync(basePatchPath) ? readFileSync(basePatchPath, 'utf8') : ''
  const entryPattern = new RegExp(`\\bid:\\s*${compat.hostContracts.agentLoopEntryId}\\b`)
  const hasAgentLoop = entryPattern.test(basePatchSource)
  results.push({
    category: 'bundle-entry',
    item: `id: ${compat.hostContracts.agentLoopEntryId}`,
    ok: hasAgentLoop,
    detail: hasAgentLoop ? 'packages/bundle/base/cordis.patch.yml' : 'entry id not found in base bundle patch',
  })

  // Print human-readable report
  const passed = results.filter(r => r.ok).length
  const failed = results.filter(r => !r.ok)

  console.log(`\n[dsh-swarm compat:check] Target DSH root: ${dshRoot}`)
  console.log(`Checked ${results.length} contracts: ${passed} passed, ${failed.length} failed.\n`)
  for (const r of results) {
    const icon = r.ok ? 'PASS' : 'FAIL'
    console.log(`  [${icon}] (${r.category}) ${r.item} — ${r.detail}`)
  }
  console.log('')

  if (failed.length > 0) {
    console.error(`[compat:check] FAILED: ${failed.length} required DSH contract(s) missing or incompatible.`)
    process.exit(1)
  }
}

main()
