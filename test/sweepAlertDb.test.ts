// The sweep-alert history query against a REAL Postgres. Runs only when TEST_DATABASE_URL is set (the
// repo's suite has no database otherwise). Everything happens inside a throwaway schema that the test
// creates (applying migrations 0013–0015 there) and drops.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import { loadSweepHistory } from "../src/financialSweep/alertSql";
import { decideSweepAlert } from "../src/financialSweep/alert";

const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : "TEST_DATABASE_URL not set";
const SCHEMA = "sweep_alert_test";
const mig = (f: string) => readFileSync(join(__dirname, "..", "migrations", f), "utf8");

let pool: Pool;

before(async () => {
  if (!url) return;
  pool = new Pool({ connectionString: url, max: 1, options: `-c search_path=${SCHEMA}` });
  await pool.query(`drop schema if exists ${SCHEMA} cascade`);
  await pool.query(`create schema ${SCHEMA}`);
  for (const f of ["0013_financial_transactions.sql", "0014_financial_tombstones.sql", "0015_financial_sweeps_windows_empty_null.sql"]) {
    await pool.query(mig(f));
  }
});
after(async () => {
  if (!pool) return;
  await pool.query(`drop schema if exists ${SCHEMA} cascade`);
  await pool.end();
});
beforeEach(async () => {
  if (url) await pool.query("truncate financial_sweeps restart identity");
});

async function insert(
  status: string,
  o: { candidates?: number; breakerLimit?: number; windowsFailed?: number; mode?: string } = {}
) {
  const r = await pool.query(
    `insert into financial_sweeps (mode, status, candidates, breaker_limit, windows_failed, abort_reason)
     values ($6, $1, $2, $3, $4, $5) returning id`,
    [status, o.candidates ?? 0, o.breakerLimit ?? null, o.windowsFailed ?? 0, status === "complete" ? null : "x", o.mode ?? "apply"]
  );
  return Number(r.rows[0].id);
}

test("history = this run back to (not including) the previous complete run, newest first", { skip }, async () => {
  await insert("aborted");
  await insert("complete");
  const a = await insert("aborted", { candidates: 2665, breakerLimit: 1050 });
  const b = await insert("failed");
  const c = await insert("aborted", { windowsFailed: 1 });
  const h = await loadSweepHistory(pool, c);
  assert.deepEqual(h.map((x) => x.id), [c, b, a]);
  assert.equal(h[2].candidates, 2665);
  assert.equal(h[2].breakerLimit, 1050);
  assert.equal(h[0].windowsFailed, 1);
  assert.ok(h[0].startedAt instanceof Date);
  assert.equal(decideSweepAlert(h, 3).kind, "alert");
});

test("derived from recorded runs (survives a restart): silent at 4 and 5, repeats at 6", { skip }, async () => {
  await insert("complete");
  for (let i = 0; i < 3; i++) await insert("aborted");
  const kinds: string[] = [];
  for (let i = 4; i <= 6; i++) {
    const id = await insert(i === 4 ? "running" : "aborted"); // a restart mid-read in the streak
    kinds.push(decideSweepAlert(await loadSweepHistory(pool, id), 3).kind);
  }
  assert.deepEqual(kinds, ["none", "none", "alert"]);
});

test("a complete run after the streak sees the streak it ended (recovery)", { skip }, async () => {
  await insert("complete");
  await insert("aborted");
  await insert("running"); // interrupted run (worker restarted mid-read)
  await insert("aborted");
  await insert("failed");
  const ok = await insert("complete");
  const h = await loadSweepHistory(pool, ok);
  assert.equal(h.length, 5);
  const d = decideSweepAlert(h, 3);
  assert.equal(d.kind, "recovery");
  if (d.kind === "recovery") assert.equal(d.previousStreak, 4);
});

test("runs recorded after the given id are ignored; no complete run ever → whole history", { skip }, async () => {
  const a = await insert("aborted");
  const b = await insert("aborted");
  await insert("aborted");
  const h = await loadSweepHistory(pool, b);
  assert.deepEqual(h.map((x) => x.id), [b, a]);
});

test("dry_run rows: a complete dry_run does not end the apply streak; dry_run rows are left out", { skip }, async () => {
  await insert("complete");
  const a = await insert("aborted");
  await insert("complete", { mode: "dry_run" });
  const b = await insert("aborted");
  await insert("aborted", { mode: "dry_run" });
  const c = await insert("aborted");
  const h = await loadSweepHistory(pool, c);
  assert.deepEqual(h.map((x) => x.id), [c, b, a]);
  assert.equal(decideSweepAlert(h, 3).kind, "alert");
});

test("dry_run row as the run just finished: returned first, and the decision is none", { skip }, async () => {
  await insert("complete");
  for (let i = 0; i < 3; i++) await insert("aborted");
  const d = await insert("complete", { mode: "dry_run" });
  const h = await loadSweepHistory(pool, d);
  assert.equal(h[0].id, d);
  assert.equal(h[0].mode, "dry_run");
  assert.ok(h.slice(1).every((x) => x.mode === "apply"));
  assert.equal(decideSweepAlert(h, 3).kind, "none");
});
