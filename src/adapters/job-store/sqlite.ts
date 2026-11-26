import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { Clock } from '../../ports/clock.js';
import type { JobStore } from '../../ports/job-store.js';
import type {
  Job,
  JobFilter,
  JobHistoryEntry,
  JobMode,
  JobPriority,
  JobProgressNote,
  JobStatus,
  JobUsage,
  NewJob,
  PruneResult,
  UsageSource,
  VacuumResult,
} from '../../ports/types.js';
import { TERMINAL_STATUSES } from '../../ports/types.js';
import {
  appliedMigrations,
  loadMigrationsFromDir,
  runMigrations,
  type MigrationFile,
} from '../../lib/migrate.js';
import { toIso } from '../../lib/time.js';

export interface SqliteJobStoreOptions {
  path: string;
  clock: Clock;
  /** Either pass an explicit migrations dir, or inline migration files. */
  migrationsDir?: string;
  migrations?: MigrationFile[];
  /** Open in WAL mode (default true). */
  wal?: boolean;
}

interface Row {
  id: string;
  session_id: string;
  client_ref: string | null;
  status: string;
  priority: string;
  mode: string;
  content: string;
  meta_json: string;
  result_json: string | null;
  error: string | null;
  progress_json: string;
  history_json: string;
  ttl_sec: number;
  created_at: number;
  dispatched_at: number | null;
  completed_at: number | null;
  expires_at: number;
  tokens_in?: number | null;
  tokens_cache_read?: number | null;
  tokens_cache_write?: number | null;
  tokens_out?: number | null;
  tokens_source?: string | null;
  usage_at?: number | null;
}

/** Every column except the two potentially-large text bodies (content, result_json). */
const LIGHT_COLUMNS = [
  'id', 'session_id', 'client_ref', 'status', 'priority', 'mode',
  'meta_json', 'error', 'progress_json', 'history_json', 'ttl_sec',
  'created_at', 'dispatched_at', 'completed_at', 'expires_at',
  'tokens_in', 'tokens_cache_read', 'tokens_cache_write', 'tokens_out',
  'tokens_source', 'usage_at',
].join(', ');

const TERMINAL_LIST = [...TERMINAL_STATUSES].map((s) => `'${s}'`).join(', ');

export class SqliteJobStore implements JobStore {
  private readonly db: Database.Database;
  private readonly clock: Clock;
  private readonly path: string;

  constructor(opts: SqliteJobStoreOptions) {
    this.path = opts.path;
    this.clock = opts.clock;
    const dir = path.dirname(opts.path);
    if (opts.path !== ':memory:' && !fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new Database(opts.path);
    if (opts.wal !== false && opts.path !== ':memory:') {
      this.db.pragma('journal_mode = WAL');
    }
    this.db.pragma('foreign_keys = ON');

    const migrations =
      opts.migrations ??
      (opts.migrationsDir ? loadMigrationsFromDir(opts.migrationsDir) : []);
    if (migrations.length > 0) {
      runMigrations(this.db, migrations);
    }
  }

  appliedMigrations(): string[] {
    return appliedMigrations(this.db);
  }

  /** busy_timeout in ms (better-sqlite3 sets 5000 unless `timeout` is passed). */
  busyTimeoutMs(): number {
    return this.db.pragma('busy_timeout', { simple: true }) as number;
  }

  async setUsage(
    jobId: string,
    usage: JobUsage,
  ): Promise<{ job: Job; applied: boolean } | null> {
    const tx = this.db.transaction(() => {
      // An exact write always lands; an estimate lands only over nothing or
      // over another estimate.
      const res = this.db
        .prepare(
          `UPDATE jobs SET
             tokens_in = @input_tokens,
             tokens_cache_read = @cache_read_input_tokens,
             tokens_cache_write = @cache_creation_input_tokens,
             tokens_out = @output_tokens,
             tokens_source = @source,
             usage_at = @at
           WHERE id = @id
             AND (@source = 'exact' OR tokens_source IS NULL OR tokens_source = 'estimate')`,
        )
        .run({ ...usage, id: jobId });
      const row = this.db
        .prepare<[string]>(`SELECT * FROM jobs WHERE id = ?`)
        .get(jobId) as Row | undefined;
      return row ? { row, applied: res.changes === 1 } : null;
    });
    const out = tx();
    return out ? { job: rowToJob(out.row), applied: out.applied } : null;
  }

  async getMany(
    ids: string[],
    opts: { includeContent?: boolean } = {},
  ): Promise<Job[]> {
    if (ids.length === 0) return [];
    const cols = opts.includeContent === false ? LIGHT_COLUMNS : '*';
    const rows = this.db
      .prepare(
        `SELECT ${cols} FROM jobs WHERE id IN (${ids.map(() => '?').join(', ')})`,
      )
      .all(...ids) as Row[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    // Preserve the caller's order; drop unknown ids.
    return ids
      .map((id) => byId.get(id))
      .filter((r): r is Row => Boolean(r))
      .map(rowToJob);
  }

  async deleteTerminalBefore(before: number, limit: number): Promise<PruneResult> {
    const tx = this.db.transaction(() => {
      const res = this.db
        .prepare<[number, number]>(
          `DELETE FROM jobs WHERE id IN (
             SELECT id FROM jobs
             WHERE status IN (${TERMINAL_LIST}) AND created_at < ?
             ORDER BY created_at ASC
             LIMIT ?
           )`,
        )
        .run(before, limit);
      const remaining = (this.db
        .prepare<[number]>(
          `SELECT COUNT(*) AS c FROM jobs
           WHERE status IN (${TERMINAL_LIST}) AND created_at < ?`,
        )
        .get(before) as { c: number }).c;
      return { deleted: res.changes, remaining_older: remaining };
    });
    return tx();
  }

  /**
   * Checkpoint + VACUUM. SYNCHRONOUS: better-sqlite3 blocks the Node event
   * loop for the whole rebuild, so the daemon answers nothing until it ends.
   * VACUUM in WAL mode writes the rebuilt pages into the WAL, so it is
   * checkpointed (TRUNCATE) again afterwards to give the space back.
   */
  async vacuum(): Promise<VacuumResult> {
    const before = this.fileSizes();
    const t0 = Date.now();
    this.db.pragma('wal_checkpoint(TRUNCATE)');
    this.db.exec('VACUUM');
    this.db.pragma('wal_checkpoint(TRUNCATE)');
    return { before, after: this.fileSizes(), duration_ms: Date.now() - t0 };
  }

  private fileSizes(): { db_bytes: number; wal_bytes: number } {
    const size = (p: string): number => {
      try {
        return fs.statSync(p).size;
      } catch {
        return 0;
      }
    };
    if (this.path === ':memory:') return { db_bytes: 0, wal_bytes: 0 };
    return { db_bytes: size(this.path), wal_bytes: size(`${this.path}-wal`) };
  }

  async insert(job: NewJob): Promise<Job> {
    const history: JobHistoryEntry[] = [
      { at: toIso(job.created_at), from: null, to: 'pending' },
    ];
    const row: Row = {
      id: job.id,
      session_id: job.session_id,
      client_ref: job.client_ref ?? null,
      status: 'pending',
      priority: job.priority ?? 'normal',
      mode: job.mode ?? 'serial',
      content: job.content,
      meta_json: JSON.stringify(job.meta ?? {}),
      result_json: null,
      error: null,
      progress_json: '[]',
      history_json: JSON.stringify(history),
      ttl_sec: job.ttl_sec,
      created_at: job.created_at,
      dispatched_at: null,
      completed_at: null,
      expires_at: job.expires_at,
    };

    this.db
      .prepare(
        `INSERT INTO jobs (
          id, session_id, client_ref, status, priority, mode, content,
          meta_json, result_json, error, progress_json, history_json,
          ttl_sec, created_at, dispatched_at, completed_at, expires_at
        ) VALUES (
          @id, @session_id, @client_ref, @status, @priority, @mode, @content,
          @meta_json, @result_json, @error, @progress_json, @history_json,
          @ttl_sec, @created_at, @dispatched_at, @completed_at, @expires_at
        )`,
      )
      .run(row);
    return rowToJob(row);
  }

  async transitionStatus(
    jobId: string,
    expectedFrom: JobStatus,
    to: JobStatus,
    patch: Partial<Job> = {},
    now?: number,
  ): Promise<Job | null> {
    const at = now ?? this.clock.now();

    const tx = this.db.transaction(() => {
      const existing = this.db
        .prepare<[string]>(`SELECT * FROM jobs WHERE id = ?`)
        .get(jobId) as Row | undefined;
      if (!existing || existing.status !== expectedFrom) return null;

      const history = JSON.parse(existing.history_json) as JobHistoryEntry[];
      history.push({
        at: toIso(at),
        from: existing.status as JobStatus,
        to,
      });

      const updates: Record<string, unknown> = {
        status: to,
        history_json: JSON.stringify(history),
      };
      if (patch.priority) updates.priority = patch.priority;
      if (patch.mode) updates.mode = patch.mode;
      if (patch.content !== undefined) updates.content = patch.content;
      if (patch.meta) updates.meta_json = JSON.stringify(patch.meta);
      if (patch.result !== undefined)
        updates.result_json = patch.result === null ? null : JSON.stringify(patch.result);
      if (patch.error !== undefined) updates.error = patch.error;
      if (patch.progress_notes)
        updates.progress_json = JSON.stringify(patch.progress_notes);
      if (patch.ttl_sec !== undefined) updates.ttl_sec = patch.ttl_sec;
      if (patch.dispatched_at !== undefined)
        updates.dispatched_at = patch.dispatched_at;
      if (patch.completed_at !== undefined)
        updates.completed_at = patch.completed_at;
      if (patch.expires_at !== undefined) updates.expires_at = patch.expires_at;

      if (to === 'dispatched' && updates.dispatched_at === undefined) {
        updates.dispatched_at = at;
      }
      if (
        (to === 'completed' || to === 'failed' || to === 'cancelled' ||
          to === 'expired' || to === 'orphaned') &&
        updates.completed_at === undefined
      ) {
        updates.completed_at = at;
      }

      const setExpr = Object.keys(updates)
        .map((k) => `${k} = @${k}`)
        .join(', ');
      const stmt = this.db.prepare(
        `UPDATE jobs SET ${setExpr} WHERE id = @id AND status = @expectedFrom`,
      );
      const result = stmt.run({
        ...updates,
        id: jobId,
        expectedFrom,
      });
      if (result.changes !== 1) return null;

      const after = this.db
        .prepare<[string]>(`SELECT * FROM jobs WHERE id = ?`)
        .get(jobId) as Row;
      return after;
    });

    const row = tx();
    return row ? rowToJob(row) : null;
  }

  async patch(jobId: string, patch: Partial<Job>): Promise<Job> {
    const existing = this.db
      .prepare<[string]>(`SELECT * FROM jobs WHERE id = ?`)
      .get(jobId) as Row | undefined;
    if (!existing) throw new Error(`Job not found: ${jobId}`);

    const updates: Record<string, unknown> = {};
    if (patch.priority) updates.priority = patch.priority;
    if (patch.mode) updates.mode = patch.mode;
    if (patch.content !== undefined) updates.content = patch.content;
    if (patch.meta) updates.meta_json = JSON.stringify(patch.meta);
    if (patch.result !== undefined)
      updates.result_json = patch.result === null ? null : JSON.stringify(patch.result);
    if (patch.error !== undefined) updates.error = patch.error;
    if (patch.progress_notes)
      updates.progress_json = JSON.stringify(patch.progress_notes);
    if (patch.ttl_sec !== undefined) updates.ttl_sec = patch.ttl_sec;
    if (patch.dispatched_at !== undefined)
      updates.dispatched_at = patch.dispatched_at;
    if (patch.completed_at !== undefined)
      updates.completed_at = patch.completed_at;
    if (patch.expires_at !== undefined) updates.expires_at = patch.expires_at;

    if (Object.keys(updates).length === 0) return rowToJob(existing);

    const setExpr = Object.keys(updates)
      .map((k) => `${k} = @${k}`)
      .join(', ');
    this.db
      .prepare(`UPDATE jobs SET ${setExpr} WHERE id = @id`)
      .run({ ...updates, id: jobId });

    const after = this.db
      .prepare<[string]>(`SELECT * FROM jobs WHERE id = ?`)
      .get(jobId) as Row;
    return rowToJob(after);
  }

  async get(jobId: string): Promise<Job | null> {
    const row = this.db
      .prepare<[string]>(`SELECT * FROM jobs WHERE id = ?`)
      .get(jobId) as Row | undefined;
    return row ? rowToJob(row) : null;
  }

  async findByClientRef(
    sessionId: string,
    clientRef: string,
    withinMs: number,
    now: number,
  ): Promise<Job | null> {
    const minCreated = now - withinMs;
    const row = this.db
      .prepare<[string, string, number]>(
        `SELECT * FROM jobs
         WHERE session_id = ? AND client_ref = ? AND created_at >= ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionId, clientRef, minCreated) as Row | undefined;
    return row ? rowToJob(row) : null;
  }

  async list(filter: JobFilter): Promise<{ items: Job[]; total: number }> {
    const where: string[] = [];
    const params: Record<string, unknown> = {};

    if (filter.status) {
      if (Array.isArray(filter.status)) {
        where.push(
          `status IN (${filter.status.map((_, i) => `@s${i}`).join(', ')})`,
        );
        filter.status.forEach((s, i) => {
          params[`s${i}`] = s;
        });
      } else {
        where.push(`status = @status`);
        params.status = filter.status;
      }
    }
    if (filter.session_id) {
      where.push(`session_id = @session_id`);
      params.session_id = filter.session_id;
    }
    if (filter.since !== undefined) {
      where.push(`created_at >= @since`);
      params.since = filter.since;
    }

    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.min(filter.limit ?? 50, 500);
    const offset = filter.offset ?? 0;

    const total = (this.db
      .prepare(`SELECT COUNT(*) as c FROM jobs ${whereClause}`)
      .get(params) as { c: number }).c;

    const rows = this.db
      .prepare(
        `SELECT * FROM jobs ${whereClause}
         ORDER BY created_at DESC LIMIT @limit OFFSET @offset`,
      )
      .all({ ...params, limit, offset }) as Row[];

    return { items: rows.map(rowToJob), total };
  }

  async findExpired(now: number, limit: number): Promise<Job[]> {
    const rows = this.db
      .prepare<[number, number]>(
        `SELECT * FROM jobs
         WHERE expires_at <= ?
           AND status IN ('pending','dispatched','in_progress')
         ORDER BY expires_at ASC LIMIT ?`,
      )
      .all(now, limit) as Row[];
    return rows.map(rowToJob);
  }

  async findPending(sessionId: string, limit: number): Promise<Job[]> {
    const rows = this.db
      .prepare<[string, number]>(
        `SELECT * FROM jobs
         WHERE session_id = ? AND status = 'pending'
         ORDER BY
           CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
           created_at ASC
         LIMIT ?`,
      )
      .all(sessionId, limit) as Row[];
    return rows.map(rowToJob);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

function rowToJob(row: Row): Job {
  return {
    id: row.id,
    session_id: row.session_id,
    status: row.status as JobStatus,
    priority: row.priority as JobPriority,
    mode: row.mode as JobMode,
    content: row.content ?? '',
    meta: JSON.parse(row.meta_json) as Record<string, string>,
    ttl_sec: row.ttl_sec,
    client_ref: row.client_ref,
    result: row.result_json ? JSON.parse(row.result_json) : null,
    error: row.error,
    progress_notes: JSON.parse(row.progress_json) as JobProgressNote[],
    history: JSON.parse(row.history_json) as JobHistoryEntry[],
    created_at: row.created_at,
    dispatched_at: row.dispatched_at,
    completed_at: row.completed_at,
    expires_at: row.expires_at,
    usage:
      row.tokens_source == null
        ? null
        : {
            input_tokens: row.tokens_in ?? 0,
            cache_read_input_tokens: row.tokens_cache_read ?? 0,
            cache_creation_input_tokens: row.tokens_cache_write ?? 0,
            output_tokens: row.tokens_out ?? 0,
            source: row.tokens_source as UsageSource,
            at: row.usage_at ?? 0,
          },
  };
}
