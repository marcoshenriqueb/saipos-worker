import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HEARTBEAT_ERROR_MAX,
  HeartbeatLoop,
  HeartbeatOutcome,
  cycleOutcome,
  makeFailureLogger,
  observeCycle,
  recordHeartbeat,
  runPasses,
  shortError,
} from "../src/heartbeat";

function collector() {
  const failures: Array<[HeartbeatLoop, string]> = [];
  return { failures, onFailure: (l: HeartbeatLoop, m: string) => failures.push([l, m]) };
}

test("recordHeartbeat passes loop and outcome to the writer", async () => {
  const calls: Array<[HeartbeatLoop, HeartbeatOutcome]> = [];
  const c = collector();
  await recordHeartbeat({ write: async (l, o) => void calls.push([l, o]), onFailure: c.onFailure }, "sales", { ok: true });
  assert.deepEqual(calls, [["sales", { ok: true }]]);
  assert.deepEqual(c.failures, []);
});

test("a writer that rejects is swallowed and reported", async () => {
  const c = collector();
  await recordHeartbeat(
    { write: async () => { throw new Error('relation "worker_heartbeats" does not exist'); }, onFailure: c.onFailure },
    "financial",
    { ok: false, error: "x" }
  );
  assert.deepEqual(c.failures, [["financial", 'relation "worker_heartbeats" does not exist']]);
});

test("a writer that throws synchronously is swallowed too", async () => {
  const c = collector();
  const write = (() => { throw new Error("boom"); }) as any;
  await recordHeartbeat({ write, onFailure: c.onFailure }, "sales", { ok: true });
  assert.deepEqual(c.failures, [["sales", "boom"]]);
});

test("a hung writer does not hold polling past the timeout", async () => {
  const c = collector();
  const t0 = Date.now();
  await recordHeartbeat(
    { write: () => new Promise<void>(() => undefined), onFailure: c.onFailure, timeoutMs: 30 },
    "sales",
    { ok: true }
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, `took ${elapsed} ms`);
  assert.equal(c.failures.length, 1);
  assert.match(c.failures[0][1], /timed out after 30 ms/);
});

test("a write that rejects after the timeout does not become an unhandled rejection", async () => {
  const c = collector();
  let unhandled = false;
  const onUnhandled = () => { unhandled = true; };
  process.on("unhandledRejection", onUnhandled);
  try {
    await recordHeartbeat(
      {
        write: () => new Promise<void>((_, reject) => setTimeout(() => reject(new Error("late")), 40)),
        onFailure: c.onFailure,
        timeoutMs: 10,
      },
      "sales",
      { ok: true }
    );
    await new Promise((r) => setTimeout(r, 80));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.equal(unhandled, false);
});

test("a failing logger does not escape", async () => {
  await recordHeartbeat(
    { write: async () => { throw new Error("db down"); }, onFailure: () => { throw new Error("log down"); } },
    "sales",
    { ok: true }
  );
});

test("shortError collapses whitespace and truncates", () => {
  assert.equal(shortError(new Error("  DATA API\n HTTP 504 ")), "DATA API HTTP 504");
  assert.equal(shortError("plain"), "plain");
  assert.equal(shortError(undefined), "unknown error");
  const long = shortError("x".repeat(1000));
  assert.equal(long.length, HEARTBEAT_ERROR_MAX);
  assert.ok(long.endsWith("…"));
});

test("failure logger prints once per distinct message per loop", () => {
  const lines: string[] = [];
  const log = makeFailureLogger((m) => lines.push(m));
  log.failure("sales", "missing table");
  log.failure("sales", "missing table");
  log.failure("financial", "missing table");
  log.failure("sales", "timeout");
  log.failure("sales", "timeout");
  assert.equal(lines.length, 3);
});

test("failure logger: after a successful write the same failure is logged again", () => {
  const lines: string[] = [];
  const log = makeFailureLogger((m) => lines.push(m));
  log.failure("sales", "lock timeout");
  log.failure("sales", "lock timeout");
  log.success("sales");
  log.failure("sales", "lock timeout");
  log.success("financial"); // other loop does not reset sales
  log.failure("sales", "lock timeout");
  assert.equal(lines.length, 2);
});

test("recordHeartbeat reports a successful write (so the logger can reset)", async () => {
  const ok: HeartbeatLoop[] = [];
  const c = collector();
  await recordHeartbeat({ write: async () => undefined, onFailure: c.onFailure, onSuccess: (l) => ok.push(l) }, "sales", { ok: true });
  await recordHeartbeat(
    { write: async () => { throw new Error("x"); }, onFailure: c.onFailure, onSuccess: (l) => ok.push(l) },
    "sales",
    { ok: true }
  );
  assert.deepEqual(ok, ["sales"]);
});

test("cycleOutcome: no error → ok; any error → not ok, joined and short", () => {
  assert.deepEqual(cycleOutcome([]), { ok: true });
  assert.deepEqual(cycleOutcome(["date: DATA API HTTP 504"]), { ok: false, error: "date: DATA API HTTP 504" });
  assert.deepEqual(cycleOutcome(["date: a", "updated_at: b"]), { ok: false, error: "date: a; updated_at: b" });
  const long = cycleOutcome(["x".repeat(1000)]);
  assert.equal(long.ok, false);
  assert.equal((long as any).error.length, HEARTBEAT_ERROR_MAX);
});

test("sales: observeCycle — thrown error → not ok (and reported); a cycle with zero rows → ok", async () => {
  const seen: unknown[] = [];
  const failed = await observeCycle(async () => { throw new Error("DATA API HTTP 500"); }, (e) => seen.push(e));
  assert.deepEqual(failed, { ok: false, error: "DATA API HTTP 500" });
  assert.equal(seen.length, 1);
  let upserts = 0;
  const empty = await observeCycle(async () => {
    const sales: unknown[] = [];
    for (const _ of sales) upserts++;
  }, (e) => seen.push(e));
  assert.deepEqual(empty, { ok: true });
  assert.equal(upserts, 0);
  assert.equal(seen.length, 1);
});

test("financial: runPasses — both passes ok → ok; one failing → not ok, the other still runs", async () => {
  const ran: string[] = [];
  const pass = (col: string, fail?: string) => ({
    col,
    run: async () => {
      ran.push(col);
      if (fail) throw new Error(fail);
    },
  });
  const quiet = () => undefined;
  assert.deepEqual(await runPasses([pass("date"), pass("updated_at")], quiet), { ok: true });
  ran.length = 0;
  const one = await runPasses([pass("date", "DATA API HTTP 504"), pass("updated_at")], quiet);
  assert.deepEqual(one, { ok: false, error: "date: DATA API HTTP 504" });
  assert.deepEqual(ran, ["date", "updated_at"]);
  const both = await runPasses([pass("date", "a"), pass("updated_at", "b")], quiet);
  assert.deepEqual(both, { ok: false, error: "date: a; updated_at: b" });
});

// ── Round 2: shortError must be total (it runs inside catch blocks) ────────────────────────────
const nullProto = () => Object.create(null);
const throwingMessage = () =>
  Object.defineProperty({}, "message", {
    get() {
      throw new Error("getter boom");
    },
  });

test("shortError never throws: null-prototype object, throwing message getter, throwing toString", () => {
  assert.equal(shortError(nullProto()), "unknown error");
  assert.equal(shortError(throwingMessage()), "unknown error");
  const badToString = { message: { toString() { throw new Error("x"); } } };
  assert.equal(shortError(badToString), "unknown error");
  assert.equal(shortError(Symbol("s")), "Symbol(s)");
});

test("observeCycle with a thrown Object.create(null) → not ok, does not throw", async () => {
  const seen: unknown[] = [];
  const o = await observeCycle(async () => { throw nullProto(); }, (e) => seen.push(e));
  assert.deepEqual(o, { ok: false, error: "unknown error" });
  assert.equal(seen.length, 1);
});

test("observeCycle with an error whose message getter throws → not ok, does not throw", async () => {
  const o = await observeCycle(async () => { throw throwingMessage(); }, () => undefined);
  assert.deepEqual(o, { ok: false, error: "unknown error" });
});

test("observeCycle: a throwing onError does not escape", async () => {
  const o = await observeCycle(async () => { throw new Error("a"); }, () => { throw new Error("log down"); });
  assert.deepEqual(o, { ok: false, error: "a" });
});

test("runPasses with poisoned errors and a throwing onError → not ok, both passes ran", async () => {
  const ran: string[] = [];
  const o = await runPasses(
    [
      { col: "date", run: async () => { ran.push("date"); throw nullProto(); } },
      { col: "updated_at", run: async () => { ran.push("updated_at"); throw throwingMessage(); } },
    ],
    () => { throw new Error("log down"); }
  );
  assert.deepEqual(o, { ok: false, error: "date: unknown error; updated_at: unknown error" });
  assert.deepEqual(ran, ["date", "updated_at"]);
});
