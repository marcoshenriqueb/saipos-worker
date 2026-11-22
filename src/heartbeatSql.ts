import { Pool } from "pg";
import type { HeartbeatLoop, HeartbeatOutcome, HeartbeatWriter } from "./heartbeat";

/**
 * Server-side bounds of one heartbeat write. They make the connection come BACK to the pool even
 * when something holds a lock on worker_heartbeats — without them a write that the client gave up
 * on would keep its pooled connection waiting forever, and after a few cycles every ingestion query
 * would queue behind stranded connections. lock_timeout < statement_timeout < the client race (5 s).
 */
export const HEARTBEAT_LOCK_TIMEOUT_MS = 2000;
export const HEARTBEAT_STATEMENT_TIMEOUT_MS = 4000;

/**
 * The heartbeat has its OWN pool, separate from the ingestion pool (src/db.ts): a saturated or stuck
 * ingestion pool can never delay a heartbeat, and a stuck heartbeat can never take an ingestion
 * connection. One connection; waiting for it is bounded (connectionTimeoutMillis); every query is
 * bounded on the client too (query_timeout — covers BEGIN/SET, which the server timeouts set by
 * those very statements cannot); idle connections are closed so the pool does not pin one.
 */
export const HEARTBEAT_POOL_OPTIONS = {
  max: 1,
  connectionTimeoutMillis: 2000,
  query_timeout: HEARTBEAT_STATEMENT_TIMEOUT_MS + 500,
  idleTimeoutMillis: 30_000,
} as const;

export function makeHeartbeatPool(connectionString: string, onError: (e: Error) => void = (e) =>
  console.error("⚠️ Heartbeat pool idle-client error (polling continues):", e?.message || e)): Pool {
  const pool = new Pool({ connectionString, ...HEARTBEAT_POOL_OPTIONS });
  // Without a listener, an error on an idle client is an unhandled 'error' event → process exit.
  pool.on("error", onError);
  return pool;
}

/**
 * Success: sets last_attempt_at and last_success_at; last_error/last_error_at are KEPT as history
 * (deliberate: the last failure stays visible after recovery — compare last_error_at with
 * last_success_at to know whether it is current).
 * Failure: sets last_attempt_at, last_error, last_error_at; NEVER touches last_success_at.
 * Times come from the DB clock (now()), the same clock the Mise app compares against.
 */
const SUCCESS_SQL = `
  insert into worker_heartbeats (loop, last_attempt_at, last_success_at)
  values ($1, now(), now())
  on conflict (loop) do update set
    last_attempt_at = excluded.last_attempt_at,
    last_success_at = excluded.last_success_at`;

const FAILURE_SQL = `
  insert into worker_heartbeats (loop, last_attempt_at, last_error, last_error_at)
  values ($1, now(), $2, now())
  on conflict (loop) do update set
    last_attempt_at = excluded.last_attempt_at,
    last_error = excluded.last_error,
    last_error_at = excluded.last_error_at`;

/**
 * pg-pool removes its own 'error' listener from a client while it is checked out. A socket failure
 * in that window (e.g. ECONNRESET with no ErrorResponse) would emit 'error' with no listener → an
 * uncaught exception → the process exits, taking both polling loops. So the writer listens for
 * 'error' for exactly as long as it holds the client: the event fails the write at once (every query
 * races against it, so a hung query does not wait for the timeouts), the listener is removed before
 * release, and the client is destroyed (release(true)), never returned to the pool.
 */
export function makeHeartbeatWriter(pool: Pick<Pool, "connect">): HeartbeatWriter {
  return async (loop: HeartbeatLoop, outcome: HeartbeatOutcome) => {
    const client = await pool.connect();
    let failed = false;
    let fail!: (e: unknown) => void;
    const broken = new Promise<never>((_, reject) => (fail = reject));
    broken.catch(() => undefined); // never an unhandled rejection
    const onErr = (e: unknown) => {
      failed = true;
      fail(e);
    };
    client.on("error", onErr);
    const q = (text: string, values?: unknown[]) => Promise.race([client.query(text, values), broken]);
    try {
      await q("begin");
      await q(`set local lock_timeout = '${HEARTBEAT_LOCK_TIMEOUT_MS}ms'`);
      await q(`set local statement_timeout = '${HEARTBEAT_STATEMENT_TIMEOUT_MS}ms'`);
      if (outcome.ok) await q(SUCCESS_SQL, [loop]);
      else await q(FAILURE_SQL, [loop, outcome.error]);
      await q("commit");
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      client.removeListener("error", onErr);
      // On any error the connection is DESTROYED, not returned: no half-open transaction is reused.
      client.release(failed ? true : undefined);
    }
  };
}
