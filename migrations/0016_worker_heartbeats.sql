-- Heartbeat of the Saipos API polling loops (additive only).
--
-- One row per polling loop ('sales' = src/worker.ts, 'financial' =
-- src/financialWorker.ts). Each loop UPSERTs its own row once per cycle, so the
-- table never grows beyond a handful of rows and reading it is O(1) -- unlike
-- max(received_at) over the *_raw tables, which bloat heavily.
--
-- A loop that is configured idle (WORKER_MODE / FINANCIAL_WORKER_MODE != ingest)
-- deletes its row on start: a disabled loop is not watched.
--
-- CONTRACT: the Mise app health route (`GET /api/health`, check `espelho`) reads
-- loop, last_success_at and last_attempt_at through SAIPOS_DATABASE_URL (role
-- `mise`). Do not rename.

create table if not exists worker_heartbeats (
  loop text primary key,                  -- 'sales' | 'financial'
  last_attempt_at timestamptz not null,   -- end of the latest cycle (ok or failed)
  last_success_at timestamptz,            -- end of the latest fully successful cycle
  last_error text,                        -- short message of the latest failure (kept after recovery)
  last_error_at timestamptz
);

-- The Mise app reads this table as role `mise`. Grant it here when that role
-- exists on the cluster (both production hosts); skip silently elsewhere (dev,
-- CI). The creator of the table owns it, so it can always grant.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'mise') then
    execute 'grant select on table worker_heartbeats to mise';
  else
    raise notice 'role mise not found: worker_heartbeats not granted (expected outside production)';
  end if;
end $$;
