import type { Config } from '../../config/schema.js';
import { buildContainer, type Container } from '../lib/container.js';
import { buildHttpServer, type BuiltHttpServer } from './http-server.js';
import { SocketServer } from './socket-server.js';
import { StaticBearerAuthenticator } from './auth.js';
import { Sweeper } from './sweeper.js';
import { makeSpawnHelper } from './spawn.js';
import { SessionLogger } from './session-logger.js';
import { AutoClearManager } from './auto-clear.js';
import { resolveLogDir } from '../lib/log-paths.js';
import { TuiWatcher } from './tui-watcher.js';
import { FleetManager } from '../fleet/fleet-manager.js';
import { AuthManager } from '../fleet/auth.js';
import { Tmux, makeTmuxExec } from '../fleet/tmux.js';
import { findBinary } from '../fleet/launch.js';
import path from 'node:path';

export interface BrokerHandle {
  container: Container;
  http: BuiltHttpServer;
  socket: SocketServer;
  sweeper: Sweeper;
  sessionLogger: SessionLogger | null;
  autoClear: AutoClearManager | null;
  fleet: FleetManager | null;
  authManager: AuthManager | null;
  tuiWatcher: TuiWatcher | null;
  shutdown(reason?: string): Promise<void>;
  httpAddress: string;
}

export interface StartBrokerOptions {
  config: Config;
  /** Set to false to skip starting the HTTP listener (used by tests). */
  startHttp?: boolean;
  /** Set to false to skip starting the unix socket listener. */
  startSocket?: boolean;
}

export async function startBroker(opts: StartBrokerOptions): Promise<BrokerHandle> {
  const { config } = opts;
  const container = await buildContainer(config);
  const logger = container.logger.child({ comp: 'broker' });

  const socket = new SocketServer({
    service: container.service,
    sessions: container.sessions,
    clock: container.clock,
    logger: container.logger.child({ comp: 'socket' }),
    socketPath: config.broker.socket.path,
  });
  container.setDispatchSink(socket);

  const spawnSession = makeSpawnHelper({
    sessions: container.sessions,
    clock: container.clock,
    logger: container.logger.child({ comp: 'spawn' }),
  });

  // Fleet (managed sessions) + Claude sign-in — 0.6. Everything runs on the
  // broker's PRIVATE tmux server (tmux -L), never the operator's.
  const fc = config.fleet;
  let fleet: FleetManager | null = null;
  let authManager: AuthManager | null = null;
  const claudeBin = (): string | null => findBinary('claude', fc.claude_bin);
  if (fc.enabled) {
    const tmux = new Tmux(fc.tmux_socket, makeTmuxExec(fc.tmux_socket));
    const paths = {
      stateDir: fc.state_dir,
      oauthEnv: fc.oauth_env,
      workdir: path.join(fc.state_dir, 'workdir'),
    };
    authManager = new AuthManager({
      tmux,
      session: fc.tmux_session,
      oauthEnv: fc.oauth_env,
      workdir: paths.workdir,
      claudeBin,
      clock: container.clock,
      logger: container.logger.child({ comp: 'auth' }),
      onTokenSaved: () => fleet?.onTokenSaved(),
    });
    const am = authManager;
    fleet = new FleetManager({
      tmux,
      sessions: container.sessions,
      clock: container.clock,
      logger: container.logger.child({ comp: 'fleet' }),
      session: fc.tmux_session,
      specPath: fc.spec_path,
      paths,
      socketPath: config.broker.socket.path,
      brokerToken: config.broker.http.auth_token,
      claudeBin,
      shimOverride: fc.shim_command,
      checkIntervalMs: fc.check_interval_sec * 1000,
      tokenSavedAt: () => am.tokenSavedAt(),
    });
  }

  const http = buildHttpServer({
    fleet,
    authManager,
    claudeBin,
    service: container.service,
    sessions: container.sessions,
    bus: container.bus,
    clock: container.clock,
    logger: container.logger.child({ comp: 'http' }),
    auth: new StaticBearerAuthenticator(config.broker.http.auth_token),
    longPollMaxSec: config.broker.defaults.long_poll_max_sec,
    notifyCancel: (sessionId, jobId) => socket.cancelJob(sessionId, jobId),
    notifyComment: (sessionId, jobId, note) =>
      socket.commentJob(sessionId, jobId, note),
    spawnSession,
  });

  await container.dispatcher.start();

  const sessionLogging = config.logging.sessions;
  const logRoot = resolveLogDir(config);
  let sessionLogger: SessionLogger | null = null;
  if (sessionLogging.enabled) {
    sessionLogger = new SessionLogger({
      bus: container.bus,
      logger: container.logger.child({ comp: 'session-log' }),
      root: logRoot,
      maxBytes: sessionLogging.max_bytes,
    });
    sessionLogger.start();
  }

  const sweeper = new Sweeper({
    store: container.store,
    service: container.service,
    sessions: container.sessions,
    clock: container.clock,
    logger: container.logger.child({ comp: 'sweeper' }),
    intervalMs: config.broker.defaults.sweep_interval_sec * 1000,
    heartbeatTimeoutMs: config.broker.defaults.heartbeat_timeout_sec * 1000,
    orphanGraceMs: config.broker.defaults.orphan_grace_sec * 1000,
    // Auto-retention: prune log files older than retain_days, if configured.
    logRetention:
      sessionLogging.enabled && sessionLogging.retain_days
        ? { root: logRoot, retainDays: sessionLogging.retain_days }
        : undefined,
    // Job-row retention: off unless broker.defaults.job_retention_days is set.
    jobRetention: config.broker.defaults.job_retention_days
      ? {
          retainDays: config.broker.defaults.job_retention_days,
          batchSize: config.broker.defaults.job_retention_batch,
        }
      : undefined,
  });
  sweeper.start();

  // Auto-clear: reset an idle session's context after it finishes jobs (the
  // automated `/clear`). Off unless enabled in config. See auto-clear.ts for why
  // this drives the TUI externally rather than via the job channel.
  const ac = config.broker.auto_clear;
  let autoClear: AutoClearManager | null = null;
  if (ac.enabled) {
    autoClear = new AutoClearManager({
      bus: container.bus,
      store: container.store,
      sessions: container.sessions,
      clock: container.clock,
      logger: container.logger.child({ comp: 'auto-clear' }),
      enabled: true,
      idleMs: ac.idle_sec * 1000,
      minJobs: ac.min_jobs,
      cooldownMs: ac.cooldown_sec * 1000,
      checkIntervalMs: ac.check_interval_sec * 1000,
      keys: ac.keys,
      tmuxTarget: ac.tmux_target,
      command: ac.command,
    });
    autoClear.start();
  }

  // TUI watcher + nudge (0.6): what each attached session's terminal shows.
  let tuiWatcher: TuiWatcher | null = null;
  if (config.broker.tui.enabled) {
    const nc = config.broker.nudge;
    tuiWatcher = new TuiWatcher({
      sessions: container.sessions,
      store: container.store,
      clock: container.clock,
      logger: container.logger.child({ comp: 'tui' }),
      fleet,
      intervalMs: config.broker.tui.check_interval_sec * 1000,
      watchUnmanaged: config.broker.tui.watch_unmanaged,
      nudge: {
        enabled: nc.enabled,
        managed: nc.managed,
        afterSec: nc.after_sec,
        cooldownSec: nc.cooldown_sec,
        text: nc.text,
      },
    });
    tuiWatcher.start();
  }

  // Bind HTTP *before* the unix socket. If a second daemon starts while one is
  // already running, the HTTP port conflict (EADDRINUSE) fails it fast — before
  // it can touch the shared socket file. (SocketServer.listen also refuses to
  // unlink a socket that still has a live listener; this is the first guard.)
  let httpAddress = '';
  if (opts.startHttp !== false) {
    const result = await http.listen(
      config.broker.http.host,
      config.broker.http.port,
    );
    httpAddress = result.address;
  }
  if (opts.startSocket !== false) {
    await socket.listen();
  }
  // The fleet starts after the socket is listening, so its sessions' shims can attach.
  fleet?.start();

  logger.info(
    {
      http: httpAddress,
      socket: opts.startSocket === false ? null : config.broker.socket.path,
    },
    'broker started',
  );

  return {
    container,
    http,
    socket,
    sweeper,
    sessionLogger,
    autoClear,
    fleet,
    authManager,
    tuiWatcher,
    httpAddress,
    async shutdown(reason = 'shutdown') {
      logger.info({ reason }, 'broker shutting down');
      sweeper.stop();
      sessionLogger?.stop();
      autoClear?.stop();
      tuiWatcher?.stop();
      // Managed sessions keep running across a daemon restart (they re-attach).
      fleet?.stopTimer();
      await http.close();
      await socket.close();
      await container.dispose();
    },
  };
}
