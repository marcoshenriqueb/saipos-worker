// makeHeartbeatWriter with a FAKE pool/client (no database): a socket error while the client is
// checked out must not crash the process. pg-pool drops its own 'error' listener from a checked-out
// client; an 'error' event with no listener is an uncaught exception → the worker exits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { makeHeartbeatWriter } from "../src/heartbeatSql";

class FakeClient extends EventEmitter {
  released: Array<boolean | Error | undefined> = [];
  queries: string[] = [];
  constructor(private onQuery: (sql: string, self: FakeClient) => Promise<unknown>) {
    super();
  }
  query(sql: string) {
    this.queries.push(sql.trim().split(/\s+/)[0]);
    return this.onQuery(sql, this);
  }
  release(arg?: boolean | Error) {
    this.released.push(arg);
  }
}

function fakePool(clients: FakeClient[]) {
  let i = 0;
  return { connect: async () => clients[i++] } as any;
}

const ok = async () => ({ rows: [] });

test("socket error mid-write (query rejects too): no crash, write fails, client destroyed, listener removed", async () => {
  const bad = new FakeClient(async (sql, self) => {
    if (/insert/i.test(sql)) {
      const e = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      // as from a socket handler: outside the query's own promise chain — with no listener this is
      // an uncaught exception
      await new Promise<void>((r) => setImmediate(() => { self.emit("error", e); r(); }));
      throw e;
    }
    return { rows: [] };
  });
  const good = new FakeClient(ok);
  const write = makeHeartbeatWriter(fakePool([bad, good]));
  await assert.rejects(write("sales", { ok: true }), /ECONNRESET/);
  assert.deepEqual(bad.released, [true]); // destroyed, not returned to the pool
  assert.equal(bad.listenerCount("error"), 0);
  // the next write gets a fresh client and works
  await write("sales", { ok: true });
  assert.deepEqual(good.released, [undefined]);
  assert.equal(good.listenerCount("error"), 0);
  assert.deepEqual(good.queries, ["begin", "set", "set", "insert", "commit"]);
});

test("socket error while the query HANGS: the write still fails promptly and the client is destroyed", async () => {
  const bad = new FakeClient(async (sql, self) => {
    if (/insert/i.test(sql)) {
      setTimeout(() => self.emit("error", new Error("Connection terminated unexpectedly")), 10);
      return new Promise(() => undefined); // never settles
    }
    return { rows: [] };
  });
  const write = makeHeartbeatWriter(fakePool([bad]));
  const t0 = Date.now();
  await assert.rejects(write("financial", { ok: false, error: "x" }), /terminated unexpectedly/);
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(bad.released, [true]);
  assert.equal(bad.listenerCount("error"), 0);
});

test("an 'error' emitted after a successful write is not ours: listener already removed, client returned", async () => {
  const c = new FakeClient(ok);
  const write = makeHeartbeatWriter(fakePool([c]));
  await write("sales", { ok: true });
  assert.deepEqual(c.released, [undefined]);
  assert.equal(c.listenerCount("error"), 0);
});
