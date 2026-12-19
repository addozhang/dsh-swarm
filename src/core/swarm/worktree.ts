/**
 * Lean Git worktree manager for isolating parallel swarm workers.
 *
 * ARCHITECTURAL INVARIANT: ZERO DSH or Cordis imports.
 * Never silently discards or stashes user uncommitted changes; gracefully
 * degrades to `'inherit'` (shared directory) for non-git or unborn repos.
 */

import { execFile } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { WorktreePolicy } from '../harness/types.ts'

const execFileAsync = promisify(execFile)

/** Result of probing whether a workspace directory is a Git repository and whether it is dirty. */
export interface WorkspaceInspection {
  readonly cwd: string
  readonly isGitRepo: boolean
  readonly repoRoot?: string
  readonly headSha?: string
  readonly currentBranch?: string
  readonly isDirty: boolean
  readonly dirtySummary?: string
}

/** Inputs for preparing a worker's execution directory. */
export interface PrepareWorkspaceRequest {
  readonly swarmId: string
  readonly workerId: string
  readonly sourceCwd: string
  readonly policy: WorktreePolicy
  readonly baseDir?: string
  readonly branchName?: string
  readonly baseRef?: string
}

/** Resolved workspace binding for a worker. */
export interface PreparedWorkspace {
  readonly requestedPolicy: WorktreePolicy
  readonly effectivePolicy: WorktreePolicy
  readonly cwd: string
  readonly repoRoot?: string
  readonly branchName?: string
  readonly baseCommit?: string
  readonly isWorktree: boolean
  readonly degradedReason?: string
  readonly warning?: string
}

/** Diff summary captured from a worker's isolated worktree. */
export interface WorktreeDiffResult {
  readonly worktreePath: string
  readonly statusShort: string
  readonly stat: string
  readonly patch: string
  readonly hasChanges: boolean
}

/** Outcome of removing a worktree (and optionally its branch). */
export interface WorktreeCleanupResult {
  readonly removed: boolean
  readonly branchDeleted: boolean
  readonly warning?: string
}

/** Configuration options for `WorktreeManager`. */
export interface WorktreeManagerOptions {
  readonly gitCommand?: string
  readonly defaultBaseDir?: string
  readonly timeoutMs?: number
}

interface GitResult {
  readonly stdout: string
  readonly stderr: string
  readonly ok: boolean
  readonly code?: number | string | null
}

/** Resolve the default directory under `$DSH_HOME/swarm-worktrees` (outside user repos). */
export function resolveDefaultWorktreeBaseDir(dshHome?: string): string {
  const home = dshHome ?? process.env['DSH_HOME'] ?? join(homedir(), '.dsh')
  return join(home, 'swarm-worktrees')
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
  return cleaned.length > 0 ? cleaned.slice(0, 64) : fallback
}

const UNSAFE_GIT_REF_CHARS = /[\x00-\x1f\x7f\s~^:?*[\\]/

/**
 * Validate a Git branch name or ref against Git option injection (`-` prefix) and
 * invalid ref-format sequences (`..`, `@{`, control/glob characters).
 */
export function assertSafeGitRef(ref: string, label: string): string {
  const trimmed = ref.trim()
  if (
    trimmed.length === 0
    || trimmed.startsWith('-')
    || trimmed.startsWith('/')
    || trimmed.endsWith('/')
    || trimmed.startsWith('.')
    || trimmed.endsWith('.')
    || trimmed.endsWith('.lock')
    || trimmed.includes('..')
    || trimmed.includes('//')
    || trimmed.includes('@{')
    || UNSAFE_GIT_REF_CHARS.test(trimmed)
  ) {
    throw new Error(`WorktreeManager: invalid ${label} "${ref}"`)
  }
  return trimmed
}

/** Verify that `targetPath` is strictly contained within `baseDir` (never `baseDir` itself or outside). */
function isStrictlyContained(baseDir: string, targetPath: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath))
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

function formatDirtySummary(porcelainOutput: string): string {
  const lines = porcelainOutput
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return ''
  const preview = lines.slice(0, 5).join(', ')
  return lines.length > 5 ? `${lines.length} uncommitted changes (${preview}, ...)` : `${lines.length} uncommitted change(s) (${preview})`
}

/**
 * Manages optional Git worktree isolation for swarm workers without coupling to DSH core.
 */
export class WorktreeManager {
  private readonly gitCommand: string
  private readonly defaultBaseDir: string
  private readonly timeoutMs: number

  constructor(options: WorktreeManagerOptions = {}) {
    this.gitCommand = options.gitCommand ?? 'git'
    this.defaultBaseDir = options.defaultBaseDir ?? resolveDefaultWorktreeBaseDir()
    this.timeoutMs = options.timeoutMs ?? 60_000
  }

  private async runGit(cwd: string, args: readonly string[]): Promise<GitResult> {
    try {
      const { stdout, stderr } = await execFileAsync(this.gitCommand, [...args], {
        cwd,
        timeout: this.timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
        },
      })
      return { stdout: stdout.toString(), stderr: stderr.toString(), ok: true, code: 0 }
    } catch (error: unknown) {
      const err = error as { stdout?: string | Buffer; stderr?: string | Buffer; code?: number | string | null; message?: string }
      return {
        stdout: err.stdout !== undefined ? String(err.stdout) : '',
        stderr: err.stderr !== undefined ? String(err.stderr) : (err.message ?? String(error)),
        ok: false,
        code: err.code ?? null,
      }
    }
  }

  /**
   * Inspect a directory for Git repository root, HEAD commit, branch, and dirty status.
   */
  async inspectWorkspace(cwd: string): Promise<WorkspaceInspection> {
    const resolvedCwd = resolve(cwd)
    const inside = await this.runGit(resolvedCwd, ['rev-parse', '--is-inside-work-tree'])
    if (!inside.ok || inside.stdout.trim() !== 'true') {
      return {
        cwd: resolvedCwd,
        isGitRepo: false,
        isDirty: false,
      }
    }

    const [topLevel, head, branch, status] = await Promise.all([
      this.runGit(resolvedCwd, ['rev-parse', '--show-toplevel']),
      this.runGit(resolvedCwd, ['rev-parse', '--verify', 'HEAD']),
      this.runGit(resolvedCwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
      this.runGit(resolvedCwd, ['status', '--porcelain']),
    ])

    const repoRoot = topLevel.ok ? topLevel.stdout.trim() : resolvedCwd
    const headSha = head.ok ? head.stdout.trim() : undefined
    const rawBranch = branch.ok ? branch.stdout.trim() : undefined
    const currentBranch = rawBranch !== undefined && rawBranch.length > 0 && rawBranch !== 'HEAD' ? rawBranch : undefined
    const statusText = status.ok ? status.stdout : ''
    const isDirty = statusText.trim().length > 0
    const dirtySummary = isDirty ? formatDirtySummary(statusText) : undefined

    return {
      cwd: resolvedCwd,
      isGitRepo: true,
      repoRoot,
      ...(headSha !== undefined ? { headSha } : {}),
      ...(currentBranch !== undefined ? { currentBranch } : {}),
      isDirty,
      ...(dirtySummary !== undefined ? { dirtySummary } : {}),
    }
  }

  /**
   * Prepare an execution directory according to `policy` (`inherit`, `share`, or `branch`).
   */
  async prepareWorkspace(request: PrepareWorkspaceRequest): Promise<PreparedWorkspace> {
    const inspection = await this.inspectWorkspace(request.sourceCwd)

    if (request.policy === 'inherit') {
      return {
        requestedPolicy: 'inherit',
        effectivePolicy: 'inherit',
        cwd: inspection.cwd,
        ...(inspection.repoRoot !== undefined ? { repoRoot: inspection.repoRoot } : {}),
        ...(inspection.headSha !== undefined ? { baseCommit: inspection.headSha } : {}),
        isWorktree: false,
      }
    }

    if (!inspection.isGitRepo || inspection.repoRoot === undefined) {
      return {
        requestedPolicy: request.policy,
        effectivePolicy: 'inherit',
        cwd: inspection.cwd,
        isWorktree: false,
        degradedReason: 'Target directory is not a Git repository; falling back to shared workspace (inherit).',
      }
    }

    const rawBaseCommit = request.baseRef ?? inspection.headSha
    if (rawBaseCommit === undefined) {
      return {
        requestedPolicy: request.policy,
        effectivePolicy: 'inherit',
        cwd: inspection.cwd,
        repoRoot: inspection.repoRoot,
        isWorktree: false,
        degradedReason: 'Git repository has no commits yet (unborn HEAD); falling back to shared workspace (inherit).',
      }
    }
    const baseCommit = assertSafeGitRef(rawBaseCommit, 'baseRef')

    const baseDir = resolve(request.baseDir ?? this.defaultBaseDir)
    const safeSwarm = sanitizeSegment(request.swarmId, 'swarm')
    const safeWorker = sanitizeSegment(request.workerId, 'worker')
    const worktreePath = join(baseDir, safeSwarm, safeWorker)
    if (!isStrictlyContained(baseDir, worktreePath)) {
      throw new Error(`WorktreeManager: computed worktree path "${worktreePath}" escapes baseDir "${baseDir}"`)
    }
    await mkdir(dirname(worktreePath), { recursive: true })

    const warning = inspection.isDirty
      ? `Source working tree has ${inspection.dirtySummary ?? 'uncommitted changes'}; worktree was created from ${baseCommit.slice(0, 12)} without modifying or stashing your working tree.`
      : undefined

    let branchName: string | undefined
    let args: string[]
    if (request.policy === 'branch') {
      branchName = assertSafeGitRef(request.branchName ?? `swarm/${safeSwarm}/${safeWorker}`, 'branchName')
      args = ['worktree', 'add', '-b', branchName, '--', worktreePath, baseCommit]
    } else {
      args = ['worktree', 'add', '--detach', '--', worktreePath, baseCommit]
    }

    const added = await this.runGit(inspection.repoRoot, args)
    if (!added.ok) {
      throw new Error(
        `WorktreeManager: failed to create ${request.policy} worktree at "${worktreePath}": ${added.stderr.trim() || added.stdout.trim()}`,
      )
    }

    return {
      requestedPolicy: request.policy,
      effectivePolicy: request.policy,
      cwd: worktreePath,
      repoRoot: inspection.repoRoot,
      ...(branchName !== undefined ? { branchName } : {}),
      baseCommit,
      isWorktree: true,
      ...(warning !== undefined ? { warning } : {}),
    }
  }

  /**
   * Capture status, diffstat, and unified patch from an active worktree against HEAD.
   */
  async diffWorktree(worktreePath: string): Promise<WorktreeDiffResult> {
    const resolvedPath = resolve(worktreePath)
    const [status, stat, patch] = await Promise.all([
      this.runGit(resolvedPath, ['status', '--short']),
      this.runGit(resolvedPath, ['diff', '--stat', 'HEAD']),
      this.runGit(resolvedPath, ['diff', 'HEAD']),
    ])

    if (!status.ok) {
      throw new Error(`WorktreeManager: failed to inspect worktree "${resolvedPath}": ${status.stderr.trim()}`)
    }

    const statusShort = status.stdout.trimEnd()
    const statText = stat.ok ? stat.stdout.trimEnd() : ''
    const patchText = patch.ok ? patch.stdout : ''
    const hasChanges = statusShort.length > 0 || patchText.trim().length > 0

    return {
      worktreePath: resolvedPath,
      statusShort,
      stat: statText,
      patch: patchText,
      hasChanges,
    }
  }

  /**
   * Remove a created worktree and optionally delete its dedicated branch.
   */
  async cleanupWorktree(
    repoRoot: string,
    worktreePath: string,
    branchName?: string,
  ): Promise<WorktreeCleanupResult> {
    const resolvedRoot = resolve(repoRoot)
    const resolvedWorktree = resolve(worktreePath)
    const warnings: string[] = []

    let removed = false
    const removeResult = await this.runGit(resolvedRoot, ['worktree', 'remove', '--force', '--', resolvedWorktree])
    if (removeResult.ok) {
      removed = true
    } else {
      warnings.push(`git worktree remove failed: ${removeResult.stderr.trim()}`)
      if (!isStrictlyContained(this.defaultBaseDir, resolvedWorktree)) {
        warnings.push(
          `refused fallback directory removal: "${resolvedWorktree}" is outside worktree baseDir "${resolve(this.defaultBaseDir)}"`,
        )
      } else {
        try {
          await rm(resolvedWorktree, { recursive: true, force: true })
          await this.runGit(resolvedRoot, ['worktree', 'prune'])
          removed = true
        } catch (error) {
          warnings.push(`fallback directory removal failed: ${String(error)}`)
        }
      }
    }

    let branchDeleted = false
    if (branchName !== undefined && branchName.length > 0) {
      try {
        const safeBranch = assertSafeGitRef(branchName, 'branchName')
        const del = await this.runGit(resolvedRoot, ['branch', '-D', '--', safeBranch])
        if (del.ok) {
          branchDeleted = true
        } else {
          warnings.push(`git branch -D ${safeBranch} failed: ${del.stderr.trim()}`)
        }
      } catch (error) {
        warnings.push(error instanceof Error ? error.message : String(error))
      }
    }

    return {
      removed,
      branchDeleted,
      ...(warnings.length > 0 ? { warning: warnings.join('; ') } : {}),
    }
  }
}
