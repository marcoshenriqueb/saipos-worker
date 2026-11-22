import type { Pool } from "pg";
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

export function makeHeartbeatWriter(pool: Pool): HeartbeatWriter {
  return async (loop: HeartbeatLoop, outcome: HeartbeatOutcome) => {
    const client = await pool.connect();
    let failed = false;
    try {
      await client.query("begin");
      await client.query(`set local lock_timeout = '${HEARTBEAT_LOCK_TIMEOUT_MS}ms'`);
      await client.query(`set local statement_timeout = '${HEARTBEAT_STATEMENT_TIMEOUT_MS}ms'`);
      if (outcome.ok) await client.query(SUCCESS_SQL, [loop]);
      else await client.query(FAILURE_SQL, [loop, outcome.error]);
      await client.query("commit");
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      // On any error the connection is DESTROYED, not returned: no half-open transaction is reused.
      client.release(failed ? true : undefined);
    }
  };
}
