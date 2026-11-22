import { HeartbeatOutcome, shortError } from "./heartbeat";

/**
 * The polling loop shared by the sales and financial workers. NOTHING inside the body — the cycle,
 * the heartbeat, the sleep, the logging — can end it: everything sits under an outer try/catch that
 * logs (same prefix as before) and sleeps 3 s, exactly as the loops on main did. A throw that
 * escaped here would reject runWorkerForever() → unhandled rejection → the whole process exits.
 *
 * `keepGoing` exists only for tests (production loops forever).
 */
export const ERROR_SLEEP_MS = 3000;

export async function runPollLoop(d: {
  isIngest: () => boolean;
  cycle: () => Promise<HeartbeatOutcome>;
  record: (outcome: HeartbeatOutcome) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  pollMs: number;
  errorPrefix: string;
  log?: (...args: unknown[]) => void;
  keepGoing?: () => boolean;
}): Promise<void> {
  const log = d.log ?? ((...a: unknown[]) => console.error(...a));
  while (d.keepGoing ? d.keepGoing() : true) {
    try {
      if (!d.isIngest()) {
        // modo seguro: não faz nada (e não grava heartbeat)
        await d.sleep(d.pollMs);
        continue;
      }
      const outcome = await d.cycle();
      await d.record(outcome);
      await d.sleep(outcome.ok ? d.pollMs : ERROR_SLEEP_MS);
    } catch (e: any) {
      try {
        log(d.errorPrefix, shortError(e));
      } catch {
        // logging must not end the loop
      }
      try {
        await d.record({ ok: false, error: shortError(e) });
      } catch {
        // neither must the heartbeat
      }
      try {
        await d.sleep(ERROR_SLEEP_MS);
      } catch {
        // nor the sleep
      }
    }
  }
}
