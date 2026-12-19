/**
 * SQLite persistence layer for `dsh-swarm` backed by Node 24+'s built-in `node:sqlite`.
 *
 * ARCHITECTURAL INVARIANT: ZERO DSH or Cordis imports.
 */

import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  HarnessConfig,
  HarnessProbeResult,
  SessionEngineConfig,
  StoragePort,
  TeamPreset,
} from '../harness/types.ts'

/** Monotonic schema version for `swarm.db`. */
export const SWARM_SCHEMA_VERSION = 2

/** Persisted Swarm session record (used in M3+). */
export interface SwarmRecord {
  readonly id: string
  readonly sessionId?: string
  readonly title: string
  readonly goal: string
  readonly status: string
  readonly config: Record<string, unknown>
  readonly createdAt: string
  readonly updatedAt: string
}

/** Persisted Swarm worker record (used in M3+). */
export interface SwarmWorkerRecord {
  readonly id: string
  readonly swarmId: string
  readonly harnessId: string
  readonly externalSessionId?: string
  readonly role: string
  readonly state: string
  readonly worktreePath?: string
  readonly meta: Record<string, unknown>
  readonly updatedAt: string
}

/** Persisted shared-board message record (used in M3+). */
export interface BoardMessageRecord {
  readonly seq: number
  readonly swarmId: string
  readonly sender: string
  readonly mentions: readonly string[]
  readonly text: string
  readonly artifacts: readonly Record<string, unknown>[]
  readonly createdAt: string
}

/** Input for appending a new shared-board message. */
export type AppendBoardMessageInput = Omit<BoardMessageRecord, 'seq' | 'createdAt'> & {
  readonly createdAt?: string
}

/**
 * Resolve the default on-disk SQLite path under `$DSH_HOME/dsh-swarm/swarm.db`.
 */
export function resolveDefaultDbPath(dshHome?: string): string {
  const home = dshHome ?? process.env['DSH_HOME'] ?? join(homedir(), '.dsh')
  return join(home, 'dsh-swarm', 'swarm.db')
}

function parseJsonColumn<T>(raw: unknown, context: string): T {
  if (typeof raw !== 'string') {
    throw new Error(`SwarmStorage: expected JSON string for ${context}`)
  }
  try {
    return JSON.parse(raw) as T
  } catch (error) {
    throw new Error(`SwarmStorage: invalid JSON in ${context}: ${String(error)}`, { cause: error })
  }
}

function safeParseJsonColumn<T>(raw: unknown, context: string): T | undefined {
  try {
    return parseJsonColumn<T>(raw, context)
  } catch (error) {
    console.warn(`SwarmStorage: skipping corrupt row (${context}): ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/**
 * Synchronous SQLite storage implementation of `StoragePort` plus M3 swarm/board tables.
 */
export class SwarmStorage implements StoragePort {
  private readonly db: DatabaseSync
  private closed = false

  constructor(readonly dbPath: string = resolveDefaultDbPath()) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;')
      this.db.exec('PRAGMA synchronous = NORMAL;')
    }
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.migrate()
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('SwarmStorage: database is closed')
    }
  }

  /** Return the current persisted schema version. */
  getSchemaVersion(): number {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_version')
      .get() as { version?: number } | undefined
    return typeof row?.version === 'number' ? row.version : 0
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `)

    const current = this.getSchemaVersion()
    if (current > SWARM_SCHEMA_VERSION) {
      throw new Error(
        `SwarmStorage: database schema version ${current} is newer than supported version ${SWARM_SCHEMA_VERSION}`,
      )
    }

    if (current < 1) {
      this.db.exec('BEGIN IMMEDIATE;')
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS harnesses (
            id TEXT PRIMARY KEY,
            config_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS probe_cache (
            harness_id TEXT PRIMARY KEY,
            result_json TEXT NOT NULL,
            probed_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS team_presets (
            id TEXT PRIMARY KEY,
            preset_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS swarms (
            id TEXT PRIMARY KEY,
            session_id TEXT,
            title TEXT NOT NULL,
            goal TEXT NOT NULL,
            status TEXT NOT NULL,
            config_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS swarm_workers (
            id TEXT PRIMARY KEY,
            swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
            harness_id TEXT NOT NULL,
            external_session_id TEXT,
            role TEXT NOT NULL,
            state TEXT NOT NULL,
            worktree_path TEXT,
            meta_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_swarm_workers_swarm_id
            ON swarm_workers(swarm_id);

          CREATE TABLE IF NOT EXISTS board_messages (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
            sender TEXT NOT NULL,
            mentions_json TEXT NOT NULL,
            text TEXT NOT NULL,
            artifacts_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_board_messages_swarm_seq
            ON board_messages(swarm_id, seq);
        `)
        this.db
          .prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)')
          .run(1, new Date().toISOString())
        this.db.exec('COMMIT;')
      } catch (error) {
        this.db.exec('ROLLBACK;')
        throw error
      }
    }

    if (current < 2) {
      this.db.exec('BEGIN IMMEDIATE;')
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS session_configs (
            session_id TEXT PRIMARY KEY,
            config_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
        `)
        this.db
          .prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)')
          .run(2, new Date().toISOString())
        this.db.exec('COMMIT;')
      } catch (error) {
        this.db.exec('ROLLBACK;')
        throw error
      }
    }
  }

  // ── Harnesses ──────────────────────────────────────────────────────────────

  listHarnesses(): HarnessConfig[] {
    this.assertOpen()
    const rows = this.db
      .prepare('SELECT id, config_json FROM harnesses ORDER BY id ASC')
      .all() as Array<{ id: string; config_json: string }>
    const out: HarnessConfig[] = []
    for (const row of rows) {
      const parsed = safeParseJsonColumn<HarnessConfig>(row.config_json, `harnesses[${row.id}]`)
      if (parsed !== undefined) out.push(parsed)
    }
    return out
  }

  getHarness(id: string): HarnessConfig | undefined {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT config_json FROM harnesses WHERE id = ?')
      .get(id) as { config_json: string } | undefined
    if (!row) return undefined
    return safeParseJsonColumn<HarnessConfig>(row.config_json, `harnesses[${id}]`)
  }

  saveHarness(config: HarnessConfig): void {
    this.assertOpen()
    this.db
      .prepare(`
        INSERT INTO harnesses (id, config_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          config_json = excluded.config_json,
          updated_at = excluded.updated_at
      `)
      .run(config.id, JSON.stringify(config), config.updatedAt)
  }

  deleteHarness(id: string): boolean {
    this.assertOpen()
    const result = this.db.prepare('DELETE FROM harnesses WHERE id = ?').run(id)
    this.db.prepare('DELETE FROM probe_cache WHERE harness_id = ?').run(id)
    return Number(result.changes) > 0
  }

  // ── Probe Cache ────────────────────────────────────────────────────────────

  getProbeCache(harnessId: string): HarnessProbeResult | undefined {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT result_json FROM probe_cache WHERE harness_id = ?')
      .get(harnessId) as { result_json: string } | undefined
    if (!row) return undefined
    return safeParseJsonColumn<HarnessProbeResult>(row.result_json, `probe_cache[${harnessId}]`)
  }

  listProbeCaches(): HarnessProbeResult[] {
    this.assertOpen()
    const rows = this.db
      .prepare('SELECT harness_id, result_json FROM probe_cache ORDER BY harness_id ASC')
      .all() as Array<{ harness_id: string; result_json: string }>
    const out: HarnessProbeResult[] = []
    for (const row of rows) {
      const parsed = safeParseJsonColumn<HarnessProbeResult>(row.result_json, `probe_cache[${row.harness_id}]`)
      if (parsed !== undefined) out.push(parsed)
    }
    return out
  }

  saveProbeCache(result: HarnessProbeResult): void {
    this.assertOpen()
    this.db
      .prepare(`
        INSERT INTO probe_cache (harness_id, result_json, probed_at)
        VALUES (?, ?, ?)
        ON CONFLICT(harness_id) DO UPDATE SET
          result_json = excluded.result_json,
          probed_at = excluded.probed_at
      `)
      .run(result.harnessId, JSON.stringify(result), result.probedAt)
  }

  deleteProbeCache(harnessId: string): void {
    this.assertOpen()
    this.db.prepare('DELETE FROM probe_cache WHERE harness_id = ?').run(harnessId)
  }

  // ── Team Presets ───────────────────────────────────────────────────────────

  listTeamPresets(): TeamPreset[] {
    this.assertOpen()
    const rows = this.db
      .prepare('SELECT id, preset_json FROM team_presets ORDER BY id ASC')
      .all() as Array<{ id: string; preset_json: string }>
    const out: TeamPreset[] = []
    for (const row of rows) {
      const parsed = safeParseJsonColumn<TeamPreset>(row.preset_json, `team_presets[${row.id}]`)
      if (parsed !== undefined) out.push(parsed)
    }
    return out
  }

  getTeamPreset(id: string): TeamPreset | undefined {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT preset_json FROM team_presets WHERE id = ?')
      .get(id) as { preset_json: string } | undefined
    if (!row) return undefined
    return safeParseJsonColumn<TeamPreset>(row.preset_json, `team_presets[${id}]`)
  }

  saveTeamPreset(preset: TeamPreset): void {
    this.assertOpen()
    this.db
      .prepare(`
        INSERT INTO team_presets (id, preset_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          preset_json = excluded.preset_json,
          updated_at = excluded.updated_at
      `)
      .run(preset.id, JSON.stringify(preset), preset.updatedAt)
  }

  deleteTeamPreset(id: string): boolean {
    this.assertOpen()
    const result = this.db.prepare('DELETE FROM team_presets WHERE id = ?').run(id)
    return Number(result.changes) > 0
  }

  // ── Session Engine Configs (Schema v2) ─────────────────────────────────────

  getSessionConfig(sessionId: string): SessionEngineConfig | null {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT config_json FROM session_configs WHERE session_id = ?')
      .get(sessionId) as { config_json: string } | undefined
    if (!row) return null
    return safeParseJsonColumn<SessionEngineConfig>(row.config_json, `session_configs[${sessionId}]`) ?? null
  }

  saveSessionConfig(sessionId: string, config: SessionEngineConfig): void {
    this.assertOpen()
    const updatedAt = config.updatedAt ?? Date.now()
    const payload: SessionEngineConfig = { ...config, updatedAt }
    this.db
      .prepare(`
        INSERT INTO session_configs (session_id, config_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          config_json = excluded.config_json,
          updated_at = excluded.updated_at
      `)
      .run(sessionId, JSON.stringify(payload), updatedAt)
  }

  deleteSessionConfig(sessionId: string): boolean {
    this.assertOpen()
    const result = this.db.prepare('DELETE FROM session_configs WHERE session_id = ?').run(sessionId)
    return Number(result.changes) > 0
  }

  // ── M3 Swarm / Worker / Board Helpers ──────────────────────────────────────

  saveSwarm(swarm: SwarmRecord): void {
    this.assertOpen()
    this.db
      .prepare(`
        INSERT INTO swarms (id, session_id, title, goal, status, config_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          session_id = excluded.session_id,
          title = excluded.title,
          goal = excluded.goal,
          status = excluded.status,
          config_json = excluded.config_json,
          updated_at = excluded.updated_at
      `)
      .run(
        swarm.id,
        swarm.sessionId ?? null,
        swarm.title,
        swarm.goal,
        swarm.status,
        JSON.stringify(swarm.config),
        swarm.createdAt,
        swarm.updatedAt,
      )
  }

  getSwarm(id: string): SwarmRecord | undefined {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT * FROM swarms WHERE id = ?')
      .get(id) as
      | {
          id: string
          session_id: string | null
          title: string
          goal: string
          status: string
          config_json: string
          created_at: string
          updated_at: string
        }
      | undefined
    if (!row) return undefined
    return {
      id: row.id,
      ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
      title: row.title,
      goal: row.goal,
      status: row.status,
      config: parseJsonColumn<Record<string, unknown>>(row.config_json, `swarms[${row.id}]`),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  listSwarms(): SwarmRecord[] {
    this.assertOpen()
    const rows = this.db
      .prepare('SELECT * FROM swarms ORDER BY updated_at DESC, id ASC')
      .all() as Array<{
      id: string
      session_id: string | null
      title: string
      goal: string
      status: string
      config_json: string
      created_at: string
      updated_at: string
    }>
    const out: SwarmRecord[] = []
    for (const row of rows) {
      const config = safeParseJsonColumn<Record<string, unknown>>(row.config_json, `swarms[${row.id}]`)
      if (config === undefined) continue
      out.push({
        id: row.id,
        ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
        title: row.title,
        goal: row.goal,
        status: row.status,
        config,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })
    }
    return out
  }

  saveWorker(worker: SwarmWorkerRecord): void {
    this.assertOpen()
    this.db
      .prepare(`
        INSERT INTO swarm_workers (
          id, swarm_id, harness_id, external_session_id, role, state, worktree_path, meta_json, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          swarm_id = excluded.swarm_id,
          harness_id = excluded.harness_id,
          external_session_id = excluded.external_session_id,
          role = excluded.role,
          state = excluded.state,
          worktree_path = excluded.worktree_path,
          meta_json = excluded.meta_json,
          updated_at = excluded.updated_at
      `)
      .run(
        worker.id,
        worker.swarmId,
        worker.harnessId,
        worker.externalSessionId ?? null,
        worker.role,
        worker.state,
        worker.worktreePath ?? null,
        JSON.stringify(worker.meta),
        worker.updatedAt,
      )
  }

  listWorkers(swarmId: string): SwarmWorkerRecord[] {
    this.assertOpen()
    const rows = this.db
      .prepare('SELECT * FROM swarm_workers WHERE swarm_id = ? ORDER BY id ASC')
      .all(swarmId) as Array<{
      id: string
      swarm_id: string
      harness_id: string
      external_session_id: string | null
      role: string
      state: string
      worktree_path: string | null
      meta_json: string
      updated_at: string
    }>
    const out: SwarmWorkerRecord[] = []
    for (const row of rows) {
      const meta = safeParseJsonColumn<Record<string, unknown>>(row.meta_json, `swarm_workers[${row.id}]`)
      if (meta === undefined) continue
      out.push({
        id: row.id,
        swarmId: row.swarm_id,
        harnessId: row.harness_id,
        ...(row.external_session_id !== null ? { externalSessionId: row.external_session_id } : {}),
        role: row.role,
        state: row.state,
        ...(row.worktree_path !== null ? { worktreePath: row.worktree_path } : {}),
        meta,
        updatedAt: row.updated_at,
      })
    }
    return out
  }

  appendBoardMessage(input: AppendBoardMessageInput): BoardMessageRecord {
    this.assertOpen()
    const createdAt = input.createdAt ?? new Date().toISOString()
    const result = this.db
      .prepare(`
        INSERT INTO board_messages (swarm_id, sender, mentions_json, text, artifacts_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.swarmId,
        input.sender,
        JSON.stringify(input.mentions),
        input.text,
        JSON.stringify(input.artifacts),
        createdAt,
      )
    return {
      seq: Number(result.lastInsertRowid),
      swarmId: input.swarmId,
      sender: input.sender,
      mentions: [...input.mentions],
      text: input.text,
      artifacts: [...input.artifacts],
      createdAt,
    }
  }

  /** Return the highest board sequence number persisted for a Swarm (`0` if empty). */
  getMaxBoardSeq(swarmId: string): number {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM board_messages WHERE swarm_id = ?')
      .get(swarmId) as { max_seq?: number } | undefined
    return typeof row?.max_seq === 'number' ? row.max_seq : 0
  }

  /** Return the newest `limit` board messages for a Swarm in ascending `seq` order. */
  listLatestBoardMessages(swarmId: string, limit = 500): BoardMessageRecord[] {
    this.assertOpen()
    const rows = this.db
      .prepare(`
        SELECT seq, swarm_id, sender, mentions_json, text, artifacts_json, created_at
        FROM (
          SELECT seq, swarm_id, sender, mentions_json, text, artifacts_json, created_at
          FROM board_messages
          WHERE swarm_id = ?
          ORDER BY seq DESC
          LIMIT ?
        )
        ORDER BY seq ASC
      `)
      .all(swarmId, limit) as Array<{
      seq: number
      swarm_id: string
      sender: string
      mentions_json: string
      text: string
      artifacts_json: string
      created_at: string
    }>
    const out: BoardMessageRecord[] = []
    for (const row of rows) {
      const mentions = safeParseJsonColumn<string[]>(row.mentions_json, `board_messages[${row.seq}].mentions`)
      const artifacts = safeParseJsonColumn<Record<string, unknown>[]>(
        row.artifacts_json,
        `board_messages[${row.seq}].artifacts`,
      )
      if (mentions === undefined || artifacts === undefined) continue
      out.push({
        seq: Number(row.seq),
        swarmId: row.swarm_id,
        sender: row.sender,
        mentions,
        text: row.text,
        artifacts,
        createdAt: row.created_at,
      })
    }
    return out
  }

  listBoardMessages(swarmId: string, sinceSeq = 0, limit = 100): BoardMessageRecord[] {
    this.assertOpen()
    const rows = this.db
      .prepare(`
        SELECT seq, swarm_id, sender, mentions_json, text, artifacts_json, created_at
        FROM board_messages
        WHERE swarm_id = ? AND seq > ?
        ORDER BY seq ASC
        LIMIT ?
      `)
      .all(swarmId, sinceSeq, limit) as Array<{
      seq: number
      swarm_id: string
      sender: string
      mentions_json: string
      text: string
      artifacts_json: string
      created_at: string
    }>
    const out: BoardMessageRecord[] = []
    for (const row of rows) {
      const mentions = safeParseJsonColumn<string[]>(row.mentions_json, `board_messages[${row.seq}].mentions`)
      const artifacts = safeParseJsonColumn<Record<string, unknown>[]>(
        row.artifacts_json,
        `board_messages[${row.seq}].artifacts`,
      )
      if (mentions === undefined || artifacts === undefined) continue
      out.push({
        seq: Number(row.seq),
        swarmId: row.swarm_id,
        sender: row.sender,
        mentions,
        text: row.text,
        artifacts,
        createdAt: row.created_at,
      })
    }
    return out
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
