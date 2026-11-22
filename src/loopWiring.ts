import { HeartbeatOutcome, observeCycle, runPasses, shortError } from "./heartbeat";
import { ERROR_SLEEP_MS, PollLoopOptions } from "./pollLoop";

/**
 * The per-loop wiring of runPollLoop — the exact options each loop passes (src/worker.ts,
 * src/financialWorker.ts). No config import, so the tests drive this REAL wiring with injected
 * bodies, heartbeat and sleep. The waits reproduce main exactly:
 *   • sales:     poll interval after a successful cycle; 3 s after a failed one (main's catch);
 *   • financial: poll interval after every completed cycle, even when a pass failed (main isolated
 *                each pass and always slept the poll interval); 3 s only when the cycle itself
 *                throws (main's outer catch).
 * Heartbeat: financial is ok only when BOTH passes succeeded (runPasses).
 */
type Common = {
  isIngest: () => boolean;
  record: (outcome: HeartbeatOutcome) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  pollMs: number;
  log?: (...args: unknown[]) => void;
};

const logWith = (d: Common) => d.log ?? ((...a: unknown[]) => console.error(...a));

export function salesLoopOptions(d: Common & { body: () => Promise<void> }): PollLoopOptions {
  const log = logWith(d);
  return {
    isIngest: d.isIngest,
    cycle: () => observeCycle(d.body, (e) => log("❌ Worker error:", shortError(e))),
    record: d.record,
    sleep: d.sleep,
    pollMs: d.pollMs,
    waitAfter: (outcome) => (outcome.ok ? d.pollMs : ERROR_SLEEP_MS),
    errorPrefix: "❌ Worker error:",
    log: d.log,
  };
}

export function financialLoopOptions(
  d: Common & { passes: () => Array<{ col: string; run: () => Promise<void> }> }
): PollLoopOptions {
  const log = logWith(d);
  return {
    isIngest: d.isIngest,
    cycle: () =>
      runPasses(d.passes(), (col, e) => log(`❌ Financial worker pass ${col} error:`, shortError(e))),
    record: d.record,
    sleep: d.sleep,
    pollMs: d.pollMs,
    waitAfter: () => d.pollMs,
    errorPrefix: "❌ Financial worker error:",
    log: d.log,
  };
}
