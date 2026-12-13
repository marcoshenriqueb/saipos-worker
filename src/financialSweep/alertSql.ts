import type { SweepRunRecord } from "./alert";

/** Anything with pg's `query` (Pool, PoolClient, Client). */
export type Queryable = { query: (text: string, values?: any[]) => Promise<{ rows: any[] }> };

/** Safety cap on the rows read; a streak longer than this still reads as "longer than N". */
export const SWEEP_HISTORY_CAP = 1000;

/**
 * Runs from `financial_sweeps` (migration 0014), newest first: the run `sweepId` (whatever its mode) plus
 * every earlier APPLY run back to — not including — the previous complete apply run. dry_run rows are left
 * out: they never count (decideSweepAlert). That is exactly what decideSweepAlert needs: the current
 * streak, or, when `sweepId` completed, the streak it ended.
 */
export async function loadSweepHistory(q: Queryable, sweepId: number): Promise<SweepRunRecord[]> {
  const r = await q.query(
    `
    select id, status, mode, started_at, abort_reason, candidates, breaker_limit, windows_total, windows_failed
    from financial_sweeps
    where id <= $1
      and (mode = 'apply' or id = $1)
      and id > coalesce(
        (select max(id) from financial_sweeps where status = 'complete' and mode = 'apply' and id < $1), 0)
    order by id desc
    limit $2
    `,
    [sweepId, SWEEP_HISTORY_CAP]
  );
  return r.rows.map((x: any) => ({
    id: Number(x.id),
    status: String(x.status),
    mode: String(x.mode),
    startedAt: new Date(x.started_at),
    abortReason: x.abort_reason ?? null,
    candidates: Number(x.candidates ?? 0),
    breakerLimit: x.breaker_limit == null ? null : Number(x.breaker_limit),
    windowsTotal: Number(x.windows_total ?? 0),
    windowsFailed: Number(x.windows_failed ?? 0),
  }));
}
