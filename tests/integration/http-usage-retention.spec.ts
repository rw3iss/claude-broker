import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildHttpServer } from '../../src/broker/http-server.js';
import { JobService } from '../../src/broker/job-service.js';
import { SessionRegistry } from '../../src/broker/session-registry.js';
import { SseBus } from '../../src/broker/sse-bus.js';
import { StaticBearerAuthenticator } from '../../src/broker/auth.js';
import { Sweeper } from '../../src/broker/sweeper.js';
import { SqliteJobStore } from '../../src/adapters/job-store/sqlite.js';
import { realClock } from '../../src/adapters/clock/real.js';
import { silentLogger } from '../../src/adapters/logger/pino.js';
import type { JobDispatcher } from '../../src/ports/job-dispatcher.js';
import type { JobStatus } from '../../src/ports/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, '..', '..', 'migrations');
const TOKEN = 'test-token';
const DAY = 24 * 60 * 60 * 1000;

const noopDispatcher = (): JobDispatcher => ({
  async notifyPending() {},
  async notifyDone() {},
  async notifySessionAttached() {},
  async start() {},
  async stop() {},
});

describe('usage, ids lookup, retention, vacuum', () => {
  let tmp: string;
  let store: SqliteJobStore;
  let sessions: SessionRegistry;
  let service: JobService;
  let http: ReturnType<typeof buildHttpServer>;
  let seq = 0;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-usage-'));
    store = new SqliteJobStore({
      path: path.join(tmp, 'jobs.sqlite'),
      clock: realClock,
      migrationsDir,
    });
    sessions = new SessionRegistry(realClock);
    service = new JobService({
      store,
      dispatcher: noopDispatcher(),
      sessions,
      bus: new SseBus(),
      clock: realClock,
      logger: silentLogger(),
      defaults: { job_ttl_sec: 300, client_ref_window_sec: 86400 },
    });
    http = buildHttpServer({
      service,
      sessions,
      bus: new SseBus(),
      clock: realClock,
      logger: silentLogger(),
      auth: new StaticBearerAuthenticator(TOKEN),
      longPollMaxSec: 60,
    });
    await http.fastify.ready();
    sessions.register({ id: 'sess-1', label: 'w' });
  });

  afterEach(async () => {
    await http.close();
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const inject = (method: 'GET' | 'POST' | 'DELETE', url: string, body?: unknown, auth = true) =>
    http.fastify.inject({
      method,
      url,
      headers: auth ? { authorization: `Bearer ${TOKEN}` } : {},
      payload: body as object | undefined,
    });

  /** Insert a job at `createdAt`, optionally moved to `status`. */
  async function seed(createdAt: number, status: JobStatus = 'pending', content = 'x'): Promise<string> {
    const id = `job_${++seq}`;
    await store.insert({
      id,
      session_id: 'sess-1',
      content,
      ttl_sec: 300,
      created_at: createdAt,
      expires_at: createdAt + 300_000,
    });
    if (status === 'pending') return id;
    if (status === 'dispatched' || status === 'in_progress') {
      await store.transitionStatus(id, 'pending', 'dispatched', {}, createdAt);
      if (status === 'in_progress') await store.transitionStatus(id, 'dispatched', 'in_progress', {}, createdAt);
      return id;
    }
    await store.transitionStatus(id, 'pending', status, status === 'completed' ? { result: 'R'.repeat(50) } : {}, createdAt);
    return id;
  }

  const usage = (source: 'exact' | 'estimate', n = 100) => ({
    input_tokens: n,
    cache_read_input_tokens: n * 2,
    cache_creation_input_tokens: n * 3,
    output_tokens: n * 4,
    source,
  });

  describe('POST /jobs/:id/usage', () => {
    it('requires auth and 404s an unknown job', async () => {
      expect((await inject('POST', '/jobs/nope/usage', usage('exact'), false)).statusCode).toBe(401);
      expect((await inject('POST', '/jobs/nope/usage', usage('exact'))).statusCode).toBe(404);
    });

    it('validates the body', async () => {
      const id = await seed(Date.now());
      expect((await inject('POST', `/jobs/${id}/usage`, { ...usage('exact'), input_tokens: -1 })).statusCode).toBe(400);
      expect((await inject('POST', `/jobs/${id}/usage`, { ...usage('exact'), source: 'guess' })).statusCode).toBe(400);
      expect((await inject('POST', `/jobs/${id}/usage`, { ...usage('exact'), output_tokens: 1.5 })).statusCode).toBe(400);
    });

    it('writes usage and surfaces it on every job read', async () => {
      const id = await seed(Date.now(), 'completed');
      const before = (await inject('GET', `/jobs/${id}`)).json();
      expect(before.usage).toBeNull();

      const r = await inject('POST', `/jobs/${id}/usage`, usage('estimate'));
      expect(r.statusCode).toBe(200);
      expect(r.json().applied).toBe(true);
      expect(r.json().usage).toMatchObject({ ...usage('estimate') });

      const got = (await inject('GET', `/jobs/${id}`)).json();
      expect(got.usage).toMatchObject({
        input_tokens: 100,
        cache_read_input_tokens: 200,
        cache_creation_input_tokens: 300,
        output_tokens: 400,
        source: 'estimate',
      });
      expect(typeof got.usage.at).toBe('string');
      const listed = (await inject('GET', '/jobs')).json();
      expect(listed.items.find((j: { id: string }) => j.id === id).usage.source).toBe('estimate');
    });

    it('exact overwrites estimate; estimate never overwrites exact; repeat is idempotent', async () => {
      const id = await seed(Date.now(), 'completed');
      await inject('POST', `/jobs/${id}/usage`, usage('estimate', 10));

      const up = (await inject('POST', `/jobs/${id}/usage`, usage('exact', 20))).json();
      expect(up.applied).toBe(true);
      expect(up.usage).toMatchObject({ source: 'exact', input_tokens: 20 });

      const down = (await inject('POST', `/jobs/${id}/usage`, usage('estimate', 99))).json();
      expect(down.applied).toBe(false);
      expect(down.usage).toMatchObject({ source: 'exact', input_tokens: 20 });

      const again = (await inject('POST', `/jobs/${id}/usage`, usage('exact', 20))).json();
      expect(again.applied).toBe(true);
      expect(again.usage).toMatchObject({ source: 'exact', input_tokens: 20, output_tokens: 80 });

      // estimate over estimate is allowed (a newer estimate)
      const id2 = await seed(Date.now(), 'completed');
      await inject('POST', `/jobs/${id2}/usage`, usage('estimate', 1));
      const e2 = (await inject('POST', `/jobs/${id2}/usage`, usage('estimate', 2))).json();
      expect(e2.applied).toBe(true);
      expect(e2.usage.input_tokens).toBe(2);
    });

    it('cache fields default to 0', async () => {
      const id = await seed(Date.now());
      const r = await inject('POST', `/jobs/${id}/usage`, { input_tokens: 5, output_tokens: 6, source: 'exact' });
      expect(r.json().usage).toMatchObject({ cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    });
  });

  describe('GET /jobs?ids=', () => {
    it('returns the named jobs without content/result by default, in order, with missing ids', async () => {
      const big = 'C'.repeat(10_000);
      const a = await seed(Date.now(), 'completed', big);
      const b = await seed(Date.now(), 'pending', big);
      await inject('POST', `/jobs/${a}/usage`, usage('exact'));

      const r = await inject('GET', `/jobs?ids=${b},nope,${a}`);
      expect(r.statusCode).toBe(200);
      const body = r.json();
      expect(body.items.map((j: { id: string }) => j.id)).toEqual([b, a]);
      expect(body.missing).toEqual(['nope']);
      expect(body.total).toBe(2);
      for (const j of body.items) {
        expect(j).not.toHaveProperty('content');
        expect(j).not.toHaveProperty('result');
        expect(j).toHaveProperty('meta');
        expect(j).toHaveProperty('created_at');
      }
      expect(body.items[1].status).toBe('completed');
      expect(body.items[1].usage.source).toBe('exact');
      expect(body.items[0].usage).toBeNull();
      expect(r.body.length).toBeLessThan(5_000);
    });

    it('include_content=1 returns content and result', async () => {
      const a = await seed(Date.now(), 'completed', 'hello');
      const j = (await inject('GET', `/jobs?ids=${a}&include_content=1`)).json().items[0];
      expect(j.content).toBe('hello');
      expect(j.result).toBe('R'.repeat(50));
    });

    it('rejects more than 200 ids', async () => {
      const ids = Array.from({ length: 201 }, (_, i) => `j${i}`).join(',');
      expect((await inject('GET', `/jobs?ids=${ids}`)).statusCode).toBe(400);
    });

    it('plain listing keeps content unless include_content=0', async () => {
      await seed(Date.now(), 'pending', 'body');
      expect((await inject('GET', '/jobs')).json().items[0].content).toBe('body');
      expect((await inject('GET', '/jobs?include_content=0')).json().items[0]).not.toHaveProperty('content');
    });
  });

  describe('DELETE /jobs?before=', () => {
    it('deletes only terminal jobs older than the cutoff, oldest first, respecting limit', async () => {
      const now = Date.now();
      const oldTerminal: string[] = [];
      for (const [i, st] of (['completed', 'failed', 'cancelled', 'expired', 'orphaned'] as JobStatus[]).entries()) {
        oldTerminal.push(await seed(now - 60 * DAY + i * 1000, st));
      }
      const oldPending = await seed(now - 60 * DAY, 'pending');
      const oldDispatched = await seed(now - 60 * DAY, 'dispatched');
      const oldInProgress = await seed(now - 60 * DAY, 'in_progress');
      const recentDone = await seed(now - 1 * DAY, 'completed');

      const before = new Date(now - 30 * DAY).toISOString();
      const r1 = await inject('DELETE', `/jobs?before=${encodeURIComponent(before)}&limit=2`);
      expect(r1.statusCode).toBe(200);
      expect(r1.json()).toEqual({ deleted: 2, remaining_older: 3 });
      // oldest two went first
      expect(await store.get(oldTerminal[0])).toBeNull();
      expect(await store.get(oldTerminal[1])).toBeNull();
      expect(await store.get(oldTerminal[2])).not.toBeNull();

      // epoch-ms form
      const r2 = await inject('DELETE', `/jobs?before=${now - 30 * DAY}`);
      expect(r2.json()).toEqual({ deleted: 3, remaining_older: 0 });

      for (const id of [oldPending, oldDispatched, oldInProgress, recentDone]) {
        expect(await store.get(id)).not.toBeNull();
      }
      const r3 = await inject('DELETE', `/jobs?before=${now - 30 * DAY}`);
      expect(r3.json()).toEqual({ deleted: 0, remaining_older: 0 });
    });

    it('validates before/limit and requires auth', async () => {
      expect((await inject('DELETE', '/jobs?before=2026-01-01', undefined, false)).statusCode).toBe(401);
      expect((await inject('DELETE', '/jobs')).statusCode).toBe(400);
      expect((await inject('DELETE', '/jobs?before=garbage')).statusCode).toBe(400);
      expect((await inject('DELETE', '/jobs?before=2026-01-01&limit=20001')).statusCode).toBe(400);
    });

    it('does not shadow DELETE /jobs/:id (cancel)', async () => {
      const id = await seed(Date.now());
      const r = await inject('DELETE', `/jobs/${id}`);
      expect(r.statusCode).toBe(200);
      expect(r.json().status).toBe('cancelled');
    });
  });

  describe('sweeper job retention', () => {
    it('prunes one batch of old terminal jobs per tick, only when configured', async () => {
      const now = Date.now();
      const old = [];
      for (let i = 0; i < 5; i++) old.push(await seed(now - 40 * DAY + i, 'completed'));
      // Long TTL so the sweeper's own expiry pass leaves it pending.
      const oldPending = 'job_long_ttl';
      await store.insert({
        id: oldPending,
        session_id: 'sess-1',
        content: 'x',
        ttl_sec: 100 * 86400,
        created_at: now - 40 * DAY,
        expires_at: now + 60 * DAY,
      });
      const fresh = await seed(now - DAY, 'completed');

      const mk = (jobRetention?: { retainDays: number; batchSize: number }) =>
        new Sweeper({
          store,
          service,
          sessions,
          clock: realClock,
          logger: silentLogger(),
          intervalMs: 30_000,
          heartbeatTimeoutMs: 10 * 60_000,
          orphanGraceMs: 10 * 60_000,
          jobRetention,
        });

      await mk().tick();
      expect((await store.list({ limit: 100 })).total).toBe(7);

      const sw = mk({ retainDays: 30, batchSize: 3 });
      await sw.tick();
      expect((await store.list({ limit: 100 })).total).toBe(4);
      await sw.tick();
      expect((await store.list({ limit: 100 })).total).toBe(2);
      expect(await store.get(oldPending)).not.toBeNull();
      expect(await store.get(fresh)).not.toBeNull();
      expect(await store.get(old[4])).toBeNull();
    });
  });

  it('POST /admin/vacuum checkpoints + vacuums and reports sizes', async () => {
    for (let i = 0; i < 50; i++) await seed(Date.now() - 60 * DAY, 'completed', 'Z'.repeat(20_000));
    await inject('DELETE', `/jobs?before=${Date.now()}&limit=20000`);
    expect((await inject('POST', '/admin/vacuum', undefined, false)).statusCode).toBe(401);
    const r = await inject('POST', '/admin/vacuum');
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.after.wal_bytes).toBe(0);
    expect(body.after.db_bytes).toBeGreaterThan(0);
    expect(body.after.db_bytes).toBeLessThan(body.before.db_bytes + body.before.wal_bytes);
    expect(typeof body.duration_ms).toBe('number');
    expect(store.busyTimeoutMs()).toBe(5000);
  });
});
