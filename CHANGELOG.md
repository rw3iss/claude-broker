# Changelog

## Unreleased

- **Token usage per job**: `POST /jobs/:id/usage` (exact overwrites estimate, never the reverse); every job
  object carries `usage` (null or `{ input_tokens, cache_read_input_tokens, cache_creation_input_tokens,
  output_tokens, source, at }`). Migration `003` adds the nullable columns + a `(status, created_at)` index.
- **Batch lookup**: `GET /jobs?ids=a,b,c` (max 200) → `{ items, total, missing }`, without content/result
  unless `include_content=1`. `include_content=0` also works on plain listings.
- **Retention**: `DELETE /jobs?before=&limit=` deletes terminal jobs only; `broker.defaults.job_retention_days`
  (+ `job_retention_batch`) lets the sweeper do it per tick. Off by default.
- `POST /admin/vacuum` (checkpoint + VACUUM, blocks the daemon while it runs).
- `/healthz` capabilities gain `usage` and `retention`.

## 0.6.0 — 2026-11-05

Robustness release, from running long-lived worker pools (CivicGate) in production.

- **Pools + health-aware routing**: `POST /jobs` accepts `pool` (members `<pool>` / `<pool>-<n>`); label and pool
  routing pick the least-busy HEALTHY attached session (was: the first attached session for a label). `GET /pools`.
- **TUI watcher**: each attached session's pane is classified (`ready`, `working`, `prompt`, `starting`,
  `usage_limited`, `login_required`, `context_wedged`, `channels_unavailable`, `exited`, `unknown`);
  `GET /sessions` items carry `tui_state`, `tui_detail`, `tui_checked_at`, `busy`, `managed`.
- **Nudge**: an idle session whose job sits `dispatched` > 20 s is nudged (managed sessions by default).
- **Fleet (managed sessions)**: `GET/PUT /fleet`, `POST /fleet/apply|stop`, `POST /fleet/sessions/:label/restart`;
  private tmux server, per-session MCP config + settings, pre-trusted neutral cwd, `ENABLE_TOOL_SEARCH=false`,
  dialogs auto-answered, respawn with backoff, wedge → /clear → respawn, autostart.
- **Claude sign-in**: `GET /auth`, `POST /auth/login`, `POST /auth/login/code`, `DELETE /auth/login|token` —
  `claude setup-token` driven in a tmux window; long-lived token in a 0600 env file sourced by every managed window.
- `/healthz` → `capabilities`. CLI: `fleet`, `auth`, `pools`, `jobs submit --pool`.
- Backward compatible: every 0.5 endpoint, field and CLI command is unchanged.
