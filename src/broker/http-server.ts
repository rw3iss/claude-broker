import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import { z } from 'zod';
import type { Clock } from '../ports/clock.js';
import type { Logger } from '../ports/logger.js';
import type { JobService } from './job-service.js';
import type { SessionRegistry } from './session-registry.js';
import type { SseBus } from './sse-bus.js';
import type { Authenticator } from './auth.js';
import { DomainError, NotFoundError, UnauthorizedError } from '../lib/errors.js';
import { toIso, toIsoOrNull } from '../lib/time.js';
import { packageVersion } from '../lib/version.js';
import type { FleetManager } from '../fleet/fleet-manager.js';
import type { AuthManager } from '../fleet/auth.js';
import { poolOfLabel } from '../fleet/routing.js';
import { isHealthyTuiState } from '../fleet/tui-state.js';
import { claudeVersion } from '../fleet/launch.js';
import {
  AuthCodeBodySchema,
  FleetLabelParamSchema,
  CommentBodySchema,
  ListJobsQuerySchema,
  ListSessionsQuerySchema,
  PruneJobsQuerySchema,
  SubmitJobBodySchema,
  UsageBodySchema,
  WaitQuerySchema,
} from './schemas.js';
import { TERMINAL_STATUSES, type Job, type JobStatus } from '../ports/types.js';

const PACKAGE_VERSION = packageVersion();

export interface SpawnSessionFn {
  (input: { label: string; cwd?: string; env?: Record<string, string> }): Promise<{
    sessionId: string;
  }>;
}

export interface HttpServerOptions {
  service: JobService;
  sessions: SessionRegistry;
  bus: SseBus;
  clock: Clock;
  logger: Logger;
  auth: Authenticator;
  longPollMaxSec: number;
  /** Optional spawn helper. Wired in T14. */
  spawnSession?: SpawnSessionFn;
  /** Optional shim-side comment relay; bridge to SocketServer.commentJob. */
  notifyComment?: (sessionId: string, jobId: string, note: string) => void;
  /** Optional shim-side cancel relay; bridge to SocketServer.cancelJob. */
  notifyCancel?: (sessionId: string, jobId: string) => void;
  /** Managed sessions (0.6). Absent → /fleet answers 404. */
  fleet?: FleetManager | null;
  /** Claude sign-in (0.6). Absent → /auth answers 404. */
  authManager?: AuthManager | null;
  /** `claude` binary resolver for /auth status. */
  claudeBin?: () => string | null;
}

export const CAPABILITIES = ['pools', 'fleet', 'auth', 'tui', 'usage', 'retention'] as const;

export interface BuiltHttpServer {
  fastify: FastifyInstance;
  listen(host: string, port: number): Promise<{ address: string }>;
  close(): Promise<void>;
}

export function buildHttpServer(opts: HttpServerOptions): BuiltHttpServer {
  const fastify = Fastify({ logger: false, disableRequestLogging: true });

  const requireAuth = async (req: FastifyRequest): Promise<void> => {
    const header = req.headers['authorization'];
    if (!opts.auth.check(typeof header === 'string' ? header : undefined)) {
      throw new UnauthorizedError();
    }
  };

  fastify.setErrorHandler((error: unknown, _req, reply) => {
    if (error instanceof DomainError) {
      void reply.status(error.status).send({
        error: { code: error.code, message: error.message, details: error.details },
      });
      return;
    }
    if (error instanceof z.ZodError) {
      void reply.status(400).send({
        error: {
          code: 'validation_error',
          message: 'invalid request',
          details: error.issues,
        },
      });
      return;
    }
    const err = error as Error;
    opts.logger.error(
      { err: err.message, stack: err.stack },
      'unhandled http error',
    );
    void reply.status(500).send({
      error: { code: 'internal', message: err.message },
    });
  });

  // Health & discovery -----------------------------------------------------
  fastify.get('/healthz', async () => ({
    ok: true,
    version: PACKAGE_VERSION,
    uptimeSec: Math.floor(process.uptime()),
    sessionCount: opts.sessions.list({ status: 'attached' }).length,
    capabilities: [...CAPABILITIES],
  }));

  fastify.get('/metrics', async (_req, reply) => {
    const attached = opts.sessions.list({ status: 'attached' }).length;
    const inflight = await opts.service.list({
      status: ['dispatched', 'in_progress'],
    });
    const lines = [
      '# HELP claude_channel_sessions_attached Number of attached shim sessions',
      '# TYPE claude_channel_sessions_attached gauge',
      `claude_channel_sessions_attached ${attached}`,
      '# HELP claude_channel_jobs_in_flight Jobs in dispatched or in_progress',
      '# TYPE claude_channel_jobs_in_flight gauge',
      `claude_channel_jobs_in_flight ${inflight.total}`,
    ];
    void reply.type('text/plain; version=0.0.4').send(lines.join('\n') + '\n');
  });

  // Sessions ---------------------------------------------------------------
  fastify.get('/sessions', async (req) => {
    await requireAuth(req);
    const q = ListSessionsQuerySchema.parse(req.query ?? {});
    const list = opts.sessions.list(q);
    const busy = await opts.service.busyCounts(list.map((s) => s.id));
    return {
      items: list.map((s) => serializeSession(s, busy.get(s.id) ?? 0)),
    };
  });

  fastify.get<{ Params: { id: string } }>(
    '/sessions/:id',
    async (req, reply) => {
      await requireAuth(req);
      const session = opts.sessions.get(req.params.id);
      if (!session) {
        void reply.status(404).send({
          error: { code: 'not_found', message: `session not found: ${req.params.id}` },
        });
        return;
      }
      const recent = await opts.service.list({
        session_id: req.params.id,
        limit: 20,
      });
      const busy = await opts.service.busyCounts([session.id]);
      return {
        ...serializeSession(session, busy.get(session.id) ?? 0),
        recent_jobs: recent.items.map((j) => serializeJob(j)),
      };
    },
  );

  fastify.delete<{ Params: { id: string } }>(
    '/sessions/:id',
    async (req, reply) => {
      await requireAuth(req);
      const ok = opts.sessions.detach(req.params.id, 'http_delete');
      if (!ok) {
        void reply.status(404).send({
          error: { code: 'not_found', message: 'session not attached' },
        });
        return;
      }
      return { ok: true };
    },
  );

  fastify.post('/sessions/spawn', async (req, reply) => {
    await requireAuth(req);
    if (!opts.spawnSession) {
      void reply.status(501).send({
        error: {
          code: 'not_implemented',
          message: 'spawn helper not configured',
        },
      });
      return;
    }
    const body = req.body as
      | { label?: string; cwd?: string; env?: Record<string, string> }
      | undefined;
    if (!body?.label) {
      void reply.status(400).send({
        error: { code: 'validation_error', message: 'label is required' },
      });
      return;
    }
    const { sessionId } = await opts.spawnSession({
      label: body.label,
      cwd: body.cwd,
      env: body.env,
    });
    return { session_id: sessionId };
  });

  fastify.get('/sessions/events', async (req, reply) => {
    await requireAuth(req);
    const off = opts.bus.subscribe('session.', (msg) => {
      writeSse(reply, msg.topic, msg.data);
    });
    sseHeaders(reply);
    const hb = setInterval(() => writeSse(reply, 'heartbeat', { at: opts.clock.now() }), 15_000);
    req.raw.on('close', () => {
      clearInterval(hb);
      off();
    });
    // Don't return — keep the connection open.
    return reply;
  });

  // Pools ------------------------------------------------------------------
  // A pool is a label family: `<pool>` and `<pool>-<n>`. Derived from the
  // attached sessions, plus the fleet's pools (which may have 0 members).
  fastify.get('/pools', async (req) => {
    await requireAuth(req);
    const attached = opts.sessions.list({ status: 'attached' }).filter((s) => s.label);
    const busy = await opts.service.busyCounts(attached.map((s) => s.id));
    const names = new Set<string>(attached.map((s) => poolOfLabel(s.label as string)));
    for (const p of opts.fleet?.getSpec().pools ?? []) names.add(p.name);
    const items = [...names].sort().map((name) => {
      const members = attached
        .filter((s) => s.label && poolOfLabel(s.label) === name)
        .map((s) => ({
          id: s.id,
          label: s.label,
          status: s.status,
          busy: busy.get(s.id) ?? 0,
          tui_state: s.tuiState ?? 'unknown',
          managed: Boolean(s.managed),
        }));
      return {
        name,
        attached: members.length,
        healthy: members.filter((m) => isHealthyTuiState(m.tui_state)).length,
        busy: members.reduce((t, m) => t + m.busy, 0),
        members,
      };
    });
    return { items };
  });

  // Fleet (managed sessions) ------------------------------------------------
  const fleet = (): FleetManager => {
    if (!opts.fleet) throw new NotFoundError('fleet (disabled in config)');
    return opts.fleet;
  };
  fastify.get('/fleet', async (req) => {
    await requireAuth(req);
    return fleet().status();
  });
  fastify.put('/fleet', async (req) => {
    await requireAuth(req);
    return { spec: fleet().setSpec(req.body ?? {}) };
  });
  fastify.post('/fleet/apply', async (req) => {
    await requireAuth(req);
    return fleet().apply();
  });
  fastify.post('/fleet/stop', async (req) => {
    await requireAuth(req);
    return fleet().stop();
  });
  fastify.post<{ Params: { label: string } }>('/fleet/sessions/:label/restart', async (req) => {
    await requireAuth(req);
    const { label } = FleetLabelParamSchema.parse(req.params);
    return fleet().restart(label);
  });

  // Claude sign-in (long-lived setup-token for managed sessions) -------------
  const auth = (): AuthManager => {
    if (!opts.authManager) throw new NotFoundError('auth (fleet disabled in config)');
    return opts.authManager;
  };
  fastify.get('/auth', async (req) => {
    await requireAuth(req);
    const bin = opts.claudeBin?.() ?? null;
    return {
      claude: { installed: Boolean(bin), path: bin, version: claudeVersion(bin) },
      token: auth().token(),
      login: auth().login(),
    };
  });
  fastify.post('/auth/login', async (req) => {
    await requireAuth(req);
    return auth().start();
  });
  fastify.post('/auth/login/code', async (req) => {
    await requireAuth(req);
    const body = AuthCodeBodySchema.parse(req.body ?? {});
    return auth().submitCode(body.code);
  });
  fastify.delete('/auth/login', async (req) => {
    await requireAuth(req);
    auth().cancel();
    return { ok: true };
  });
  fastify.delete('/auth/token', async (req) => {
    await requireAuth(req);
    auth().removeToken();
    return { ok: true };
  });

  // Jobs -------------------------------------------------------------------
  fastify.post('/jobs', async (req, reply) => {
    await requireAuth(req);
    const body = SubmitJobBodySchema.parse(req.body ?? {});
    const job = await opts.service.submit(body);
    void reply.status(202);
    return {
      job_id: job.id,
      status: job.status,
      job: serializeJob(job),
    };
  });

  fastify.get('/jobs', async (req) => {
    await requireAuth(req);
    const q = ListJobsQuerySchema.parse(req.query ?? {});
    if (q.ids) {
      // Batch lookup for reconcilers: status/timestamps/meta/usage, and NOT the
      // (potentially megabyte-sized) content + result unless asked for.
      const body = q.include_content ?? false;
      const jobs = await opts.service.getMany(q.ids, { includeContent: body });
      const found = new Set(jobs.map((j) => j.id));
      return {
        items: jobs.map((j) => serializeJob(j, { body })),
        total: jobs.length,
        missing: q.ids.filter((id) => !found.has(id)),
      };
    }
    const status = q.status
      ? (q.status.split(',').filter(Boolean) as JobStatus[])
      : undefined;
    const result = await opts.service.list({
      status: status && status.length === 1 ? status[0] : status,
      session_id: q.session_id,
      since: q.since,
      limit: q.limit,
      offset: q.offset,
    });
    const body = q.include_content ?? true;
    return {
      items: result.items.map((j) => serializeJob(j, { body })),
      total: result.total,
    };
  });

  // Retention: delete TERMINAL jobs created before `before`, oldest first,
  // at most `limit` per call (one transaction). Pending / dispatched /
  // in_progress jobs are never touched. Call repeatedly until remaining_older = 0.
  fastify.delete('/jobs', async (req) => {
    await requireAuth(req);
    const q = PruneJobsQuerySchema.parse(req.query ?? {});
    const out = await opts.service.pruneTerminal(q.before, q.limit);
    opts.logger.info(
      { before: toIso(q.before), limit: q.limit, ...out },
      'pruned terminal jobs (http)',
    );
    return out;
  });

  // Maintenance: checkpoint the WAL and VACUUM the job DB. Blocks the daemon
  // (every endpoint + the shim socket) for the duration — minutes on a
  // multi-GB file — and needs free disk about the size of the DB.
  fastify.post('/admin/vacuum', async (req, reply) => {
    await requireAuth(req);
    const out = await opts.service.vacuum();
    if (!out) {
      void reply.status(501).send({
        error: { code: 'not_implemented', message: 'job store does not support vacuum' },
      });
      return;
    }
    // The event loop was blocked, so heartbeats queued meanwhile have not been
    // read yet and the sweeper's timer fires before socket I/O. Credit every
    // attached session so it is not evicted for the time WE were stalled.
    for (const sess of opts.sessions.list({ status: 'attached' })) {
      opts.sessions.heartbeat(sess.id);
    }
    opts.logger.info(out, 'vacuumed job store');
    return out;
  });

  fastify.get<{ Params: { id: string } }>('/jobs/:id', async (req) => {
    await requireAuth(req);
    const job = await opts.service.get(req.params.id);
    return serializeJob(job);
  });

  fastify.get<{ Params: { id: string }; Querystring: unknown }>(
    '/jobs/:id/wait',
    async (req, reply) => {
      await requireAuth(req);
      const q = WaitQuerySchema.parse(req.query ?? {});
      const timeoutSec = Math.min(q.timeout, opts.longPollMaxSec);
      const job = await opts.service.get(req.params.id);
      if (TERMINAL_STATUSES.has(job.status)) {
        return { ...serializeJob(job), timed_out: false };
      }
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutSec * 1000);
      try {
        await opts.bus.waitFor<{ jobId: string; status: JobStatus }>(
          'job.',
          (data) =>
            data.jobId === req.params.id && TERMINAL_STATUSES.has(data.status),
          { signal: ac.signal },
        );
      } catch {
        // Either aborted (timeout) or no terminal event.
      } finally {
        clearTimeout(timer);
      }
      const finalJob = await opts.service.get(req.params.id);
      return {
        ...serializeJob(finalJob),
        timed_out: !TERMINAL_STATUSES.has(finalJob.status),
      };
    },
  );

  fastify.get<{ Params: { id: string } }>(
    '/jobs/:id/stream',
    async (req, reply) => {
      await requireAuth(req);
      const jobId = req.params.id;
      // Bail early if the job doesn't exist.
      await opts.service.get(jobId);

      sseHeaders(reply);
      const off = opts.bus.subscribe<{ jobId: string }>('job.', (msg) => {
        if (msg.data.jobId === jobId) writeSse(reply, msg.topic, msg.data);
      });
      const hb = setInterval(
        () => writeSse(reply, 'heartbeat', { at: opts.clock.now() }),
        15_000,
      );
      req.raw.on('close', () => {
        clearInterval(hb);
        off();
      });
      return reply;
    },
  );

  fastify.delete<{ Params: { id: string } }>(
    '/jobs/:id',
    async (req) => {
      await requireAuth(req);
      const cancelled = await opts.service.cancel(req.params.id);
      if (opts.notifyCancel) {
        opts.notifyCancel(cancelled.session_id, cancelled.id);
      }
      return serializeJob(cancelled);
    },
  );

  // Token usage for a job (any status). Exact overwrites estimate, never the
  // reverse; `applied: false` means the write was refused for that reason.
  fastify.post<{ Params: { id: string } }>('/jobs/:id/usage', async (req) => {
    await requireAuth(req);
    const body = UsageBodySchema.parse(req.body ?? {});
    const { job, applied } = await opts.service.setUsage(req.params.id, body);
    return { applied, usage: serializeUsage(job), job: serializeJob(job, { body: false }) };
  });

  fastify.post<{ Params: { id: string } }>(
    '/jobs/:id/comment',
    async (req) => {
      await requireAuth(req);
      const body = CommentBodySchema.parse(req.body ?? {});
      const updated = await opts.service.addComment(req.params.id, body.note);
      if (opts.notifyComment) {
        opts.notifyComment(updated.session_id, updated.id, body.note);
      }
      return serializeJob(updated);
    },
  );

  return {
    fastify,
    async listen(host, port) {
      const address = await fastify.listen({ host, port });
      return { address };
    },
    async close() {
      await fastify.close();
    },
  };
}

function serializeUsage(job: Job): Record<string, unknown> | null {
  const u = job.usage;
  if (!u) return null;
  return {
    input_tokens: u.input_tokens,
    cache_read_input_tokens: u.cache_read_input_tokens,
    cache_creation_input_tokens: u.cache_creation_input_tokens,
    output_tokens: u.output_tokens,
    source: u.source,
    at: toIso(u.at),
  };
}

/** `body: false` omits content + result (the large fields). */
function serializeJob(job: Job, opts: { body?: boolean } = {}): Record<string, unknown> {
  const body = opts.body !== false;
  return {
    id: job.id,
    session_id: job.session_id,
    status: job.status,
    ...(body ? { content: job.content } : {}),
    meta: job.meta,
    priority: job.priority,
    mode: job.mode,
    ttl_sec: job.ttl_sec,
    client_ref: job.client_ref,
    ...(body ? { result: job.result } : {}),
    usage: serializeUsage(job),
    error: job.error,
    progress_notes: job.progress_notes,
    history: job.history,
    created_at: toIso(job.created_at),
    dispatched_at: toIsoOrNull(job.dispatched_at),
    completed_at: toIsoOrNull(job.completed_at),
    expires_at: toIso(job.expires_at),
  };
}

function serializeSession(
  s: {
    id: string;
    label: string | null;
    status: string;
    pid: number | null;
    registeredAt: number;
    lastHeartbeatAt: number;
    metadata: Record<string, string>;
    tuiState?: string;
    tuiDetail?: string | null;
    tuiCheckedAt?: number | null;
    managed?: boolean;
  },
  busy = 0,
): Record<string, unknown> {
  return {
    id: s.id,
    label: s.label,
    status: s.status,
    pid: s.pid,
    metadata: s.metadata,
    registered_at: toIso(s.registeredAt),
    last_heartbeat_at: toIso(s.lastHeartbeatAt),
    // 0.6: what the session's terminal shows + load.
    tui_state: s.tuiState ?? 'unknown',
    tui_detail: s.tuiDetail ?? null,
    tui_checked_at: s.tuiCheckedAt ? toIso(s.tuiCheckedAt) : null,
    busy,
    managed: Boolean(s.managed),
  };
}

function sseHeaders(reply: FastifyReply): void {
  void reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
}

function writeSse(reply: FastifyReply, event: string, data: unknown): void {
  reply.raw.write(`event: ${event}\n`);
  reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
}
