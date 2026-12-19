import { execFile } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import type {
  HarnessConfig,
  HarnessPresetDescriptor,
  LocalScanEntry,
} from './types.ts'

const execFileAsync = promisify(execFile)

/** Default idle process pool eviction timeout (10 minutes). */
export const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000

/** Default per-harness concurrent worker limit. */
export const DEFAULT_MAX_CONCURRENCY = 4

/** Common user-level CLI directories that GUI/Electron hosts often omit from PATH on macOS/Linux. */
export function getStandardSearchDirs(): string[] {
  const home = homedir()
  const envPath = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const extras = [
    join(home, '.local', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.opencode', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.cargo', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]
  const seen = new Set<string>()
  const result: string[] = []
  for (const dir of [...envPath, ...extras]) {
    if (!seen.has(dir)) {
      seen.add(dir)
      result.push(dir)
    }
  }
  return result
}

/** Tier-1 declarative built-in harness presets. */
export const BUILTIN_HARNESS_PRESETS: readonly HarnessPresetDescriptor[] = [
  {
    id: 'dsh-native',
    name: 'DeepSeek Harness (Native)',
    description: 'In-process DeepSeek Harness sessions with full steering, persistence, and native UI integration.',
    transport: 'dsh-native',
    builtIn: true,
    supportedTransports: ['dsh-native'],
    safetyNote:
      'Models and tool permissions are managed natively by DSH (Settings > Models and the composer permission preset).',
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'inherit',
  },
  {
    id: 'agy',
    name: 'Antigravity CLI (agy)',
    description: 'Google Antigravity coding agent over native ACP stdio (`agy acp`).',
    transport: 'acp-stdio',
    command: 'agy',
    args: ['acp'],
    detectBinaries: ['agy'],
    versionArgs: ['--version'],
    homepage: 'https://antigravity.google',
    builtIn: true,
    supportedTransports: ['acp-stdio'],
    cliHints: ['--sandbox', '--process-per-session', '--dangerously-skip-permissions'],
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'branch',
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    description: 'OpenCode coding agent over native ACP stdio (`opencode acp`).',
    transport: 'acp-stdio',
    command: 'opencode',
    args: ['acp'],
    detectBinaries: ['opencode'],
    versionArgs: ['--version'],
    homepage: 'https://opencode.ai',
    builtIn: true,
    supportedTransports: ['acp-stdio'],
    cliHints: ['--log-level <info|debug>', '--print-logs'],
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'branch',
  },
  {
    id: 'omp',
    name: 'Oh-My-Pi (omp)',
    description: 'Oh-My-Pi coding agent over native ACP stdio (`omp acp`).',
    transport: 'acp-stdio',
    command: 'omp',
    args: ['acp'],
    detectBinaries: ['omp'],
    versionArgs: ['--version'],
    homepage: 'https://github.com/can1357/oh-my-pi',
    builtIn: true,
    supportedTransports: ['acp-stdio'],
    cliHints: ['--profile=<name>', '--approval-mode=always-ask|write|yolo', '--tools=<allowlist>', '--no-lsp'],
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'branch',
  },
  {
    id: 'omp-rpc',
    name: 'Oh-My-Pi (RPC Steer Mode)',
    description: 'Oh-My-Pi via native JSONL RPC (`omp --mode rpc`) with non-abortive mid-turn steering.',
    transport: 'pi-rpc',
    command: 'omp',
    args: ['--mode', 'rpc'],
    detectBinaries: ['omp'],
    versionArgs: ['--version'],
    homepage: 'https://github.com/can1357/oh-my-pi',
    builtIn: true,
    supportedTransports: ['pi-rpc'],
    cliHints: ['--approval-mode=always-ask|write|yolo', '--tools <allowlist>'],
    safetyNote: 'In RPC mode, control native approvals via --approval-mode=always-ask|write|yolo CLI arguments.',
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'branch',
  },
  {
    id: 'pi',
    name: 'Pi Coding Agent',
    description: 'Minimalist Pi coding agent over native JSONL RPC (`pi --mode rpc`) with mid-turn steering.',
    transport: 'pi-rpc',
    command: 'pi',
    args: ['--mode', 'rpc'],
    detectBinaries: ['pi'],
    versionArgs: ['--version'],
    homepage: 'https://pi.dev',
    builtIn: true,
    supportedTransports: ['pi-rpc'],
    cliHints: ['--tools <allowlist>', '--exclude-tools <denylist>', '--no-tools', '--approve'],
    safetyNote:
      'Pi executes enabled tools without per-call approval prompts. Restrict tools with --tools / --exclude-tools CLI args or run inside an isolated workspace.',
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'branch',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    description: 'Google Gemini CLI over native ACP stdio (`gemini --acp`).',
    transport: 'acp-stdio',
    command: 'gemini',
    args: ['--acp'],
    detectBinaries: ['gemini'],
    versionArgs: ['--version'],
    homepage: 'https://geminicli.com',
    builtIn: true,
    supportedTransports: ['acp-stdio'],
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'branch',
  },
  {
    id: 'claude-code',
    name: 'Claude Code (ACP Adapter)',
    description: 'Anthropic Claude Code bridged via official `@agentclientprotocol/claude-agent-acp`.',
    transport: 'acp-stdio',
    command: 'npx',
    args: ['-y', '@agentclientprotocol/claude-agent-acp'],
    detectBinaries: ['claude-agent-acp', 'claude'],
    versionArgs: ['--version'],
    homepage: 'https://agentclientprotocol.com',
    builtIn: true,
    supportedTransports: ['acp-stdio'],
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'branch',
  },
  {
    id: 'codex',
    name: 'Codex CLI (ACP Adapter)',
    description: 'OpenAI Codex CLI bridged via `@zed-industries/codex-acp`.',
    transport: 'acp-stdio',
    command: 'npx',
    args: ['-y', '@zed-industries/codex-acp'],
    detectBinaries: ['codex-acp', 'codex'],
    versionArgs: ['--version'],
    homepage: 'https://agentclientprotocol.com',
    builtIn: true,
    supportedTransports: ['acp-stdio'],
    defaultPermissionPolicy: 'auto-safe',
    defaultWorktreePolicy: 'branch',
  },
]

/** Builds a persisted `HarnessConfig` from a Tier-1 preset descriptor. */
export function createDefaultHarnessConfig(
  preset: HarnessPresetDescriptor,
  overrides: Partial<HarnessConfig> = {},
): HarnessConfig {
  return {
    id: overrides.id ?? preset.id,
    name: overrides.name ?? preset.name,
    description: overrides.description ?? preset.description,
    presetId: overrides.presetId ?? preset.id,
    builtIn: overrides.builtIn ?? preset.builtIn ?? false,
    enabled: overrides.enabled ?? preset.id === 'dsh-native',
    transport: overrides.transport ?? preset.transport,
    command: overrides.command ?? preset.command,
    args: overrides.args ?? [...(preset.args ?? [])],
    url: overrides.url ?? preset.url,
    env: overrides.env ?? [],
    defaultModel: overrides.defaultModel,
    defaultEffort: overrides.defaultEffort,
    defaultMode: overrides.defaultMode,
    defaultPermissionPolicy: overrides.defaultPermissionPolicy ?? preset.defaultPermissionPolicy ?? 'auto-safe',
    defaultWorktreePolicy: overrides.defaultWorktreePolicy ?? preset.defaultWorktreePolicy ?? 'inherit',
    injectBoardMcp: overrides.injectBoardMcp ?? true,
    maxConcurrency: overrides.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
    idleTtlMs: overrides.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
    updatedAt: overrides.updatedAt ?? new Date().toISOString(),
  }
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolves a command name (or explicit path) to an executable file path without spawning a shell.
 */
export async function resolveBinaryOnPath(
  binaryName: string,
  extraDirs: readonly string[] = [],
): Promise<string | undefined> {
  const trimmed = binaryName.trim()
  if (!trimmed) return undefined

  if (trimmed.includes('/') || trimmed.includes('\\')) {
    return (await isExecutable(trimmed)) ? trimmed : undefined
  }

  const dirs = [...extraDirs, ...getStandardSearchDirs()]
  const seen = new Set<string>()
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    const candidate = join(dir, trimmed)
    if (await isExecutable(candidate)) {
      return candidate
    }
  }
  return undefined
}

const ANSI_PATTERN = /\x1B\[[0-9;]*[A-Za-z]/g

/**
 * Runs a non-destructive `--version` probe against an executable and returns the cleaned first line.
 */
export async function readBinaryVersion(
  binaryPath: string,
  versionArgs: readonly string[] = ['--version'],
  timeoutMs = 5000,
): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, [...versionArgs], {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      env: {
        ...process.env,
        PATH: getStandardSearchDirs().join(delimiter),
      },
    })
    const combined = `${stdout ?? ''}\n${stderr ?? ''}`.replace(ANSI_PATTERN, '')
    for (const rawLine of combined.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (line) {
        return line.slice(0, 120)
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Non-destructively scans local PATH (and standard macOS/Linux user bin dirs) for installed harness CLIs.
 */
export async function scanLocalHarnesses(
  presets: readonly HarnessPresetDescriptor[] = BUILTIN_HARNESS_PRESETS,
): Promise<LocalScanEntry[]> {
  const tasks = presets.map(async (preset): Promise<LocalScanEntry> => {
    const candidates = preset.detectBinaries ?? (preset.command ? [preset.command] : [])
    if (candidates.length === 0) {
      return {
        presetId: preset.id,
        binaryName: preset.id,
        found: preset.transport === 'dsh-native',
      }
    }

    for (const binaryName of candidates) {
      const binaryPath = await resolveBinaryOnPath(binaryName)
      if (binaryPath) {
        const version = await readBinaryVersion(binaryPath, preset.versionArgs ?? ['--version'])
        return {
          presetId: preset.id,
          binaryName,
          binaryPath,
          version,
          found: true,
        }
      }
    }

    return {
      presetId: preset.id,
      binaryName: candidates[0] ?? preset.id,
      found: false,
    }
  })

  return Promise.all(tasks)
}
