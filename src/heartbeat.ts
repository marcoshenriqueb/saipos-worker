/**
 * Heartbeat of the polling loops (table `worker_heartbeats`, migration 0016).
 *
 * Writing the heartbeat must NEVER break or slow polling: every write is
 * bounded by a timeout and any failure is logged and swallowed. The pure part
 * (this file) takes the writer as a dependency so it is testable without a DB.
 */

export type HeartbeatLoop = "sales" | "financial";

export type HeartbeatOutcome = { ok: true } | { ok: false; error: string };

export type HeartbeatWriter = (loop: HeartbeatLoop, outcome: HeartbeatOutcome) => Promise<void>;

/** Upper bound for one heartbeat write. Polling waits at most this long. */
export const HEARTBEAT_WRITE_TIMEOUT_MS = 5000;

/** Max length of the stored error message. */
export const HEARTBEAT_ERROR_MAX = 300;

export function shortError(e: unknown): string {
  const raw = (e as any)?.message ?? e;
  const s = String(raw ?? "unknown error").replace(/\s+/g, " ").trim() || "unknown error";
  return s.length > HEARTBEAT_ERROR_MAX ? s.slice(0, HEARTBEAT_ERROR_MAX - 1) + "…" : s;
}

/**
 * Logs a heartbeat failure once per distinct message (per loop), so a missing
 * table does not print a line every cycle until the migration runs.
 */
export function makeFailureLogger(log: (msg: string) => void = (m) => console.error(m)) {
  const last = new Map<string, string>();
  return (loop: HeartbeatLoop, message: string) => {
    if (last.get(loop) === message) return;
    last.set(loop, message);
    log(`⚠️ Heartbeat ${loop} not recorded (polling continues): ${message}`);
  };
}

/**
 * Records one heartbeat. Never throws; resolves within `timeoutMs` even when
 * the writer hangs (the write itself may still finish in the background).
 */
export async function recordHeartbeat(
  deps: { write: HeartbeatWriter; onFailure: (loop: HeartbeatLoop, message: string) => void; timeoutMs?: number },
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
  } finally {
    if (timer) clearTimeout(timer);
  }
}
