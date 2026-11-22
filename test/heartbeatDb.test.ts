// The heartbeat SQL against a REAL Postgres. Runs only when TEST_DATABASE_URL is set (the repo's suite
// has no database otherwise); point it at a throwaway database — the test creates and drops
// worker_heartbeats there, applying migrations/0016 itself.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import {
  HEARTBEAT_LOCK_TIMEOUT_MS,
  HEARTBEAT_POOL_OPTIONS,
  makeHeartbeatPool,
  makeHeartbeatWriter,
} from "../src/heartbeatSql";
import { recordHeartbeat } from "../src/heartbeat";

const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : "TEST_DATABASE_URL not set";
const MIGRATION = readFileSync(join(__dirname, "..", "migrations", "0016_worker_heartbeats.sql"), "utf8");

let pool: Pool; // the heartbeat's OWN pool, built exactly as production builds it
let ingestion: Pool; // stands in for the ingestion pool (src/db.ts)
let admin: Pool;

before(async () => {
  if (!url) return;
  admin = new Pool({ connectionString: url, max: 2 });
  await admin.query("drop table if exists worker_heartbeats");
  await admin.query(MIGRATION);
  pool = makeHeartbeatPool(url);
  ingestion = new Pool({ connectionString: url, max: 2 });
});
after(async () => {
  await pool?.end();
  await ingestion?.end();
  if (admin) {
    await admin.query("drop table if exists worker_heartbeats");
    await admin.end();
  }
});
beforeEach(async () => {
  if (url) await admin.query("delete from worker_heartbeats");
});

const row = async (loop: string) =>
  (await admin.query("select * from worker_heartbeats where loop = $1", [loop])).rows[0];

test("success upsert sets last_success_at and last_attempt_at", { skip }, async () => {
  const write = makeHeartbeatWriter(pool);
  await write("sales", { ok: true });
  const r = await row("sales");
  assert.ok(r.last_success_at);
  assert.ok(r.last_attempt_at);
  assert.equal(r.last_error, null);
});

test("failure upsert never changes last_success_at", { skip }, async () => {
  const write = makeHeartbeatWriter(pool);
  await write("sales", { ok: true });
  await admin.query("update worker_heartbeats set last_success_at = now() - interval '2 hours', last_attempt_at = now() - interval '2 hours'");
  const before = (await row("sales")).last_success_at as Date;
  await write("sales", { ok: false, error: "DATA API HTTP 504" });
  const r = await row("sales");
  assert.equal(r.last_success_at.getTime(), before.getTime());
  assert.ok(r.last_attempt_at.getTime() > before.getTime());
  assert.equal(r.last_error, "DATA API HTTP 504");
  assert.ok(r.last_error_at);
});

test("failure on a loop that never succeeded: last_success_at stays null", { skip }, async () => {
  const write = makeHeartbeatWriter(pool);
  await write("financial", { ok: false, error: "boom" });
  const r = await row("financial");
  assert.equal(r.last_success_at, null);
  assert.equal(r.last_error, "boom");
});

test("success upsert keeps last_error/last_error_at as history (deliberate)", { skip }, async () => {
  const write = makeHeartbeatWriter(pool);
  await write("sales", { ok: false, error: "boom" });
  const errAt = (await row("sales")).last_error_at as Date;
  await write("sales", { ok: true });
  const r = await row("sales");
  assert.equal(r.last_error, "boom");
  assert.equal(r.last_error_at.getTime(), errAt.getTime());
  assert.ok(r.last_success_at.getTime() >= errAt.getTime());
});

test("the heartbeat pool is bounded: 1 connection, connect/query/idle timeouts", () => {
  assert.equal(HEARTBEAT_POOL_OPTIONS.max, 1);
  assert.equal(HEARTBEAT_POOL_OPTIONS.connectionTimeoutMillis, 2000);
  assert.ok(HEARTBEAT_POOL_OPTIONS.query_timeout > 0);
  assert.ok(HEARTBEAT_POOL_OPTIONS.idleTimeoutMillis > 0);
});

test("ingestion pool fully checked out → the heartbeat write still completes promptly", { skip }, async () => {
  const write = makeHeartbeatWriter(pool);
  const held = [await ingestion.connect(), await ingestion.connect()];
  try {
    assert.equal(ingestion.totalCount - ingestion.idleCount, 2);
    const t0 = Date.now();
    await write("sales", { ok: true });
    assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
    assert.ok((await row("sales")).last_success_at);
  } finally {
    for (const c of held) c.release();
  }
});

test("a lock on worker_heartbeats never strands pool connections", { skip }, async () => {
  const write = makeHeartbeatWriter(pool);
  const locker = await admin.connect();
  await locker.query("begin");
  await locker.query("lock table worker_heartbeats in access exclusive mode");
  const failures: string[] = [];
  try {
    // more writes than the heartbeat pool has connections (max 1)
    const N = 3;
    const t0 = Date.now();
    for (let i = 0; i < N; i++) {
      await recordHeartbeat({ write, onFailure: (_l, m) => failures.push(m), timeoutMs: 5000 }, "sales", { ok: true });
    }
    // each write gave up on the SERVER (lock_timeout), not only in the client race
    assert.equal(failures.length, N);
    assert.ok(failures.every((m) => /lock timeout/i.test(m)), failures.join(" | "));
    assert.ok(Date.now() - t0 < N * (HEARTBEAT_LOCK_TIMEOUT_MS + 1500));
    // every connection is back: nothing checked out, nobody waiting
    assert.equal(pool.waitingCount, 0);
    assert.equal(pool.totalCount - pool.idleCount, 0);
    // the heartbeat pool still hands out its connection promptly…
    const t1 = Date.now();
    const r = await pool.query("select 1 as one");
    assert.equal(r.rows[0].one, 1);
    assert.ok(Date.now() - t1 < 1000);
    // …and the ingestion pool was never touched
    assert.equal(ingestion.totalCount - ingestion.idleCount, 0);
    assert.equal(ingestion.waitingCount, 0);
  } finally {
    await locker.query("rollback");
    locker.release();
  }
  // once the lock is gone the write works again
  await write("sales", { ok: true });
  assert.ok((await row("sales")).last_success_at);
});
