import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HEARTBEAT_ERROR_MAX,
  HeartbeatLoop,
  HeartbeatOutcome,
  makeFailureLogger,
  recordHeartbeat,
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
  log("sales", "missing table");
  log("sales", "missing table");
  log("financial", "missing table");
  log("sales", "timeout");
  log("sales", "timeout");
  assert.equal(lines.length, 3);
});
