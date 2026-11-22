import { test } from "node:test";
import assert from "node:assert/strict";
import { runPollLoop } from "../src/pollLoop";
import type { HeartbeatOutcome } from "../src/heartbeat";

function harness(cycles: Array<() => Promise<HeartbeatOutcome>>, opts: { ingest?: boolean } = {}) {
  const sleeps: number[] = [];
  const recorded: HeartbeatOutcome[] = [];
  const logs: unknown[][] = [];
  let i = 0;
  const run = runPollLoop({
    isIngest: () => opts.ingest ?? true,
    cycle: () => cycles[i++](),
    record: async (o) => void recorded.push(o),
    sleep: async (ms) => void sleeps.push(ms),
    pollMs: 60000,
    waitAfter: (o) => (o.ok ? 60000 : 3000),
    errorPrefix: "❌ Worker error:",
    log: (...a) => void logs.push(a),
    keepGoing: () => i < cycles.length,
  });
  return { run, sleeps, recorded, logs, ran: () => i };
}

test("a poisoned cycle (throws Object.create(null)) does not end the loop: logged, 3 s, next cycle runs", async () => {
  const h = harness([
    async () => { throw Object.create(null); },
    async () => ({ ok: true }),
  ]);
  await h.run; // resolves: the loop ended because keepGoing said so, not because it crashed
  assert.equal(h.ran(), 2);
  assert.deepEqual(h.sleeps, [3000, 60000]);
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0][0], "❌ Worker error:");
  // the poisoned cycle is still recorded as a failure, the good one as ok
  assert.deepEqual(h.recorded, [{ ok: false, error: "unknown error" }, { ok: true }]);
});

test("an error whose message getter throws does not end the loop", async () => {
  const poisoned = Object.defineProperty({}, "message", { get() { throw new Error("getter boom"); } });
  const h = harness([async () => { throw poisoned; }, async () => ({ ok: true })]);
  await h.run;
  assert.equal(h.ran(), 2);
  assert.deepEqual(h.sleeps, [3000, 60000]);
});

test("a throwing record or sleep does not end the loop", async () => {
  const sleeps: number[] = [];
  let i = 0;
  let sleepCalls = 0;
  await runPollLoop({
    isIngest: () => true,
    cycle: async () => { i++; return { ok: true }; },
    record: async () => { throw new Error("record down"); },
    sleep: async (ms) => { sleepCalls++; sleeps.push(ms); if (sleepCalls === 1) throw new Error("sleep down"); },
    pollMs: 60000,
    waitAfter: () => 60000,
    errorPrefix: "x",
    log: () => { throw new Error("log down too"); },
    keepGoing: () => i < 2,
  });
  assert.equal(i, 2);
});

test("waitAfter decides the wait after a completed cycle (generic loop)", async () => {
  const h = harness([async () => ({ ok: false, error: "date: 504" }), async () => ({ ok: true })]);
  await h.run;
  assert.deepEqual(h.recorded, [{ ok: false, error: "date: 504" }, { ok: true }]);
  assert.deepEqual(h.sleeps, [3000, 60000]);
  assert.equal(h.logs.length, 0);
});

test("idle mode: no cycle, no heartbeat, sleeps the poll interval", async () => {
  let checks = 0;
  const recorded: unknown[] = [];
  const sleeps: number[] = [];
  await runPollLoop({
    isIngest: () => false,
    cycle: async () => { throw new Error("must not run"); },
    record: async (o) => void recorded.push(o),
    sleep: async (ms) => void sleeps.push(ms),
    pollMs: 60000,
    waitAfter: () => 60000,
    errorPrefix: "x",
    keepGoing: () => checks++ < 2,
  });
  assert.deepEqual(recorded, []);
  assert.deepEqual(sleeps, [60000, 60000]);
});
