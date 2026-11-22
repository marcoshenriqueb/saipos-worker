// The REAL per-loop wiring (src/loopWiring.ts — the options object each loop passes to runPollLoop),
// driven with injected cycle bodies, heartbeat and sleep. Pins the wait after each cycle to main's
// behaviour, so the external API is never polled more often than before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runPollLoop } from "../src/pollLoop";
import { financialLoopOptions, salesLoopOptions } from "../src/loopWiring";
import type { HeartbeatOutcome } from "../src/heartbeat";

const POLL = 60000;

function rig(cycles: number) {
  const sleeps: number[] = [];
  const recorded: HeartbeatOutcome[] = [];
  let n = 0;
  return {
    sleeps,
    recorded,
    common: {
      record: async (o: HeartbeatOutcome) => void recorded.push(o),
      sleep: async (ms: number) => void sleeps.push(ms),
      pollMs: POLL,
      log: () => undefined,
      keepGoing: () => n++ < cycles,
    },
  };
}

test("(a) sales success → poll interval", async () => {
  const r = rig(2);
  await runPollLoop({ ...salesLoopOptions({ ...r.common, isIngest: () => true, body: async () => undefined }), log: () => undefined, keepGoing: r.common.keepGoing });
  assert.deepEqual(r.sleeps, [POLL, POLL]);
  assert.deepEqual(r.recorded, [{ ok: true }, { ok: true }]);
});

test("(b) sales cycle failure → 3 s (as on main), heartbeat not ok", async () => {
  const r = rig(2);
  let i = 0;
  await runPollLoop({
    ...salesLoopOptions({ ...r.common, isIngest: () => true, body: async () => { if (i++ === 0) throw new Error("HTTP 500"); } }),
    log: () => undefined,
    keepGoing: r.common.keepGoing,
  });
  assert.deepEqual(r.sleeps, [3000, POLL]);
  assert.deepEqual(r.recorded, [{ ok: false, error: "HTTP 500" }, { ok: true }]);
});

test("(c) financial both passes ok → poll interval, heartbeat ok", async () => {
  const r = rig(1);
  const ran: string[] = [];
  await runPollLoop({
    ...financialLoopOptions({
      ...r.common,
      isIngest: () => true,
      passes: () => [
        { col: "date", run: async () => void ran.push("date") },
        { col: "updated_at", run: async () => void ran.push("updated_at") },
      ],
    }),
    log: () => undefined,
    keepGoing: r.common.keepGoing,
  });
  assert.deepEqual(ran, ["date", "updated_at"]);
  assert.deepEqual(r.sleeps, [POLL]);
  assert.deepEqual(r.recorded, [{ ok: true }]);
});

test("(d) financial ONE pass failing → poll interval (NOT 3 s), heartbeat not ok", async () => {
  const r = rig(3);
  await runPollLoop({
    ...financialLoopOptions({
      ...r.common,
      isIngest: () => true,
      passes: () => [
        { col: "date", run: async () => { throw new Error("DATA API HTTP 504"); } },
        { col: "updated_at", run: async () => undefined },
      ],
    }),
    log: () => undefined,
    keepGoing: r.common.keepGoing,
  });
  assert.deepEqual(r.sleeps, [POLL, POLL, POLL]);
  assert.ok(r.recorded.every((o) => !o.ok));
  assert.deepEqual(r.recorded[0], { ok: false, error: "date: DATA API HTTP 504" });
});

for (const [name, failDate, failUpd, error] of [
  ["(d2) financial SECOND pass (updated_at) failing", false, true, "updated_at: boom"],
  ["(d3) financial BOTH passes failing", true, true, "date: boom; updated_at: boom"],
] as const) {
  test(`${name} → poll interval (NOT 3 s), heartbeat not ok`, async () => {
    const r = rig(2);
    const ran: string[] = [];
    await runPollLoop({
      ...financialLoopOptions({
        ...r.common,
        isIngest: () => true,
        passes: () => [
          { col: "date", run: async () => { ran.push("date"); if (failDate) throw new Error("boom"); } },
          { col: "updated_at", run: async () => { ran.push("updated_at"); if (failUpd) throw new Error("boom"); } },
        ],
      }),
      log: () => undefined,
      keepGoing: r.common.keepGoing,
    });
    assert.deepEqual(ran, ["date", "updated_at", "date", "updated_at"]);
    assert.deepEqual(r.sleeps, [POLL, POLL]);
    assert.deepEqual(r.recorded, [{ ok: false, error }, { ok: false, error }]);
  });
}

test("(e) financial cycle function itself throwing → 3 s (outer catch, as on main)", async () => {
  const r = rig(2);
  let i = 0;
  await runPollLoop({
    ...financialLoopOptions({
      ...r.common,
      isIngest: () => true,
      passes: () => {
        if (i++ === 0) throw new Error("window computation failed");
        return [];
      },
    }),
    log: () => undefined,
    keepGoing: r.common.keepGoing,
  });
  assert.deepEqual(r.sleeps, [3000, POLL]);
  assert.deepEqual(r.recorded[0], { ok: false, error: "window computation failed" });
});

test("(f) idle → poll interval, no cycle, no heartbeat (both loops)", async () => {
  for (const make of [
    (c: any) => salesLoopOptions({ ...c, body: async () => { throw new Error("must not run"); } }),
    (c: any) => financialLoopOptions({ ...c, passes: () => { throw new Error("must not run"); } }),
  ]) {
    const r = rig(2);
    await runPollLoop({ ...make({ ...r.common, isIngest: () => false }), log: () => undefined, keepGoing: r.common.keepGoing });
    assert.deepEqual(r.sleeps, [POLL, POLL]);
    assert.deepEqual(r.recorded, []);
  }
});
