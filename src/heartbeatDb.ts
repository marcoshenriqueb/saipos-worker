import { config } from "./config";
import { HeartbeatLoop, HeartbeatOutcome, makeFailureLogger, recordHeartbeat } from "./heartbeat";
import { makeHeartbeatPool, makeHeartbeatWriter } from "./heartbeatSql";

// Its OWN pool — never the ingestion pool of src/db.ts (see heartbeatSql.ts).
const write = makeHeartbeatWriter(makeHeartbeatPool(config.databaseUrl));
const logger = makeFailureLogger();

/** Records the outcome of one polling cycle. Never throws. */
export function heartbeat(loop: HeartbeatLoop, outcome: HeartbeatOutcome): Promise<void> {
  return recordHeartbeat({ write, onFailure: logger.failure, onSuccess: logger.success }, loop, outcome);
}
