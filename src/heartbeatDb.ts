import { pool } from "./db";
import { HeartbeatLoop, HeartbeatOutcome, makeFailureLogger, recordHeartbeat } from "./heartbeat";
import { makeHeartbeatWriter } from "./heartbeatSql";

const write = makeHeartbeatWriter(pool);
const logger = makeFailureLogger();

/** Records the outcome of one polling cycle. Never throws. */
export function heartbeat(loop: HeartbeatLoop, outcome: HeartbeatOutcome): Promise<void> {
  return recordHeartbeat({ write, onFailure: logger.failure, onSuccess: logger.success }, loop, outcome);
}
