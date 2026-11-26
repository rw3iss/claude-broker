-- Per-job token usage (POST /jobs/:id/usage). All nullable: a job with no
-- reported usage keeps NULLs. tokens_source is 'exact' (from the session's own
-- transcript) or 'estimate'; an exact write may replace an estimate, never the
-- reverse.
ALTER TABLE jobs ADD COLUMN tokens_in          INTEGER;
ALTER TABLE jobs ADD COLUMN tokens_cache_read  INTEGER;
ALTER TABLE jobs ADD COLUMN tokens_cache_write INTEGER;
ALTER TABLE jobs ADD COLUMN tokens_out         INTEGER;
ALTER TABLE jobs ADD COLUMN tokens_source      TEXT;
ALTER TABLE jobs ADD COLUMN usage_at           INTEGER;

-- Retention (DELETE /jobs?before=, sweeper job_retention_days): select terminal
-- jobs oldest-first and count the remainder from the index alone.
CREATE INDEX IF NOT EXISTS jobs_status_created_idx ON jobs (status, created_at);
