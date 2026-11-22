import { pool } from "./db";
import {
  HeartbeatLoop,
  HeartbeatOutcome,
  makeFailureLogger,
  recordHeartbeat,
} from "./heartbeat";

/** Times come from the DB clock (now()), the same clock the Mise app compares against. */
async function writeHeartbeat(loop: HeartbeatLoop, outcome: HeartbeatOutcome): Promise<void> {
  if (outcome.ok) {
    await pool.query(
      `
      insert into worker_heartbeats (loop, last_attempt_at, last_success_at)
      values ($1, now(), now())
      on conflict (loop) do update set
        last_attempt_at = excluded.last_attempt_at,
        last_success_at = excluded.last_success_at
      `,
      [loop]
    );
    return;
  }
  await pool.query(
    `
    insert into worker_heartbeats (loop, last_attempt_at, last_error, last_error_at)
    values ($1, now(), $2, now())
    on conflict (loop) do update set
      last_attempt_at = excluded.last_attempt_at,
      last_error = excluded.last_error,
      last_error_at = excluded.last_error_at
    `,
    [loop, outcome.error]
  );
}

async function deleteHeartbeat(loop: HeartbeatLoop): Promise<void> {
  await pool.query(`delete from worker_heartbeats where loop = $1`, [loop]);
}

const onFailure = makeFailureLogger();

/** Records the outcome of one polling cycle. Never throws. */
export function heartbeat(loop: HeartbeatLoop, outcome: HeartbeatOutcome): Promise<void> {
  return recordHeartbeat({ write: writeHeartbeat, onFailure }, loop, outcome);
}

/** A loop configured idle is not watched: drop its row so it cannot read as stale. Never throws. */
export function clearHeartbeat(loop: HeartbeatLoop): Promise<void> {
  return recordHeartbeat({ write: (l) => deleteHeartbeat(l), onFailure }, loop, { ok: true });
}
