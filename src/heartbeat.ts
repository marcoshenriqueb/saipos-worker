/**
 * Heartbeat of the Saipos API polling loops (table `worker_heartbeats`, migration 0016).
 *
 * One row per loop: 'sales' (src/worker.ts) and 'financial' (src/financialWorker.ts). A loop
 * configured idle writes nothing. The Mise app health route expects BOTH loops.
 *
 * Writing the heartbeat must NEVER break or slow polling: every write is bounded on the server
 * (lock_timeout + statement_timeout, src/heartbeatSql.ts) and on the client (a race against
 * HEARTBEAT_WRITE_TIMEOUT_MS), and any failure is logged and swallowed. The pure part (this file)
 * takes the writer as a dependency so it is testable without a DB.
 *
 * KNOWN LIMITS (what the heartbeat cannot see):
 *   • the sales loop counts an HTTP 200 with a non-array body as an empty success (the sales
 *     fetchers' lenient pagination, src/saipos/dataApi.ts), so a Saipos response of that shape
 *     still reads as a successful poll;
 *   • the normalizers (orders_raw → orders, financial_transactions_raw → financial_transactions)
 *     are not watched: a stuck normalizer with a healthy poll reads as healthy.
 *   • the INGESTION pool (src/db.ts, unchanged from main) has the same exposure the heartbeat
 *     writer now guards against: a socket error on a checked-out ingestion client has no 'error'
 *     listener and can crash the process — out of scope here.
 */

export type HeartbeatLoop = "sales" | "financial";

export type HeartbeatOutcome = { ok: true } | { ok: false; error: string };

export type HeartbeatWriter = (loop: HeartbeatLoop, outcome: HeartbeatOutcome) => Promise<void>;

/** Client-side upper bound for one heartbeat write. Polling waits at most this long. */
export const HEARTBEAT_WRITE_TIMEOUT_MS = 5000;

/** Max length of the stored error message. */
export const HEARTBEAT_ERROR_MAX = 300;

/**
 * TOTAL: never throws, whatever was thrown (it runs inside catch blocks — a throw here would escape
 * the polling loop). Anything that cannot be turned into text (null-prototype object, a `message`
 * getter or `toString` that throws) becomes "unknown error".
 */
export function shortError(e: unknown): string {
  let s: string;
  try {
    const raw = (e as any)?.message ?? e;
    s = String(raw ?? "unknown error").replace(/\s+/g, " ").trim() || "unknown error";
  } catch {
    s = "unknown error";
  }
  return s.length > HEARTBEAT_ERROR_MAX ? s.slice(0, HEARTBEAT_ERROR_MAX - 1) + "…" : s;
}

/** Calls a logging callback; a callback that throws is ignored (logging must never break polling). */
function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // ignore
  }
}

/** The outcome of one cycle from the errors it collected: none → ok. */
export function cycleOutcome(errors: string[]): HeartbeatOutcome {
  return errors.length === 0 ? { ok: true } : { ok: false, error: shortError(errors.join("; ")) };
}

/**
 * Sales: the cycle is ok when its body completes — whatever the number of rows (zero rows on a
 * quiet window is a successful poll); a thrown error is a failed cycle (and is reported).
 */
export async function observeCycle(body: () => Promise<void>, onError: (e: any) => void): Promise<HeartbeatOutcome> {
  try {
    await body();
    return { ok: true };
  } catch (e) {
    safely(() => onError(e));
    return cycleOutcome([shortError(e)]);
  }
}

/**
 * Financial: each pass is isolated (one failing does not stop the other), but the cycle counts as
 * ok only when EVERY pass succeeded.
 */
export async function runPasses(
  passes: Array<{ col: string; run: () => Promise<void> }>,
  onError: (col: string, e: any) => void
): Promise<HeartbeatOutcome> {
  const errors: string[] = [];
  for (const pass of passes) {
    try {
      await pass.run();
    } catch (e) {
      safely(() => onError(pass.col, e));
      errors.push(`${pass.col}: ${shortError(e)}`);
    }
  }
  return cycleOutcome(errors);
}

/**
 * Logs a heartbeat failure once per distinct message (per loop), so a missing table does not print
 * a line every cycle until the migration runs. A successful write forgets the message: the same
 * failure coming back later is logged again.
 */
export function makeFailureLogger(log: (msg: string) => void = (m) => console.error(m)) {
  const last = new Map<string, string>();
  return {
    failure(loop: HeartbeatLoop, message: string) {
      if (last.get(loop) === message) return;
      last.set(loop, message);
      log(`⚠️ Heartbeat ${loop} not recorded (polling continues): ${message}`);
    },
    success(loop: HeartbeatLoop) {
      last.delete(loop);
    },
  };
}

/**
 * Records one heartbeat. Never throws; resolves within `timeoutMs` even when the writer hangs
 * (the server-side timeouts in heartbeatSql.ts make sure the write itself ends and releases its
 * connection soon after).
 */
export async function recordHeartbeat(
  deps: {
    write: HeartbeatWriter;
    onFailure: (loop: HeartbeatLoop, message: string) => void;
    onSuccess?: (loop: HeartbeatLoop) => void;
    timeoutMs?: number;
  },
  loop: HeartbeatLoop,
  outcome: HeartbeatOutcome
): Promise<void> {
  const timeoutMs = deps.timeoutMs ?? HEARTBEAT_WRITE_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  try {
    const write = Promise.resolve().then(() => deps.write(loop, outcome));
    // Keep a late rejection of a timed-out write from becoming unhandled.
    write.catch(() => undefined);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`heartbeat write timed out after ${timeoutMs} ms`)), timeoutMs);
    });
    await Promise.race([write, timeout]);
  } catch (e) {
    try {
      deps.onFailure(loop, shortError(e));
    } catch {
      // logging must not break polling either
    }
    return;
  } finally {
    if (timer) clearTimeout(timer);
  }
  try {
    deps.onSuccess?.(loop);
  } catch {
    // never break polling
  }
}
