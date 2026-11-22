import { test } from "node:test";
import assert from "node:assert/strict";
import { NullResponseError, extractRowsStrict, IncompleteReadError, paginateStrict } from "../src/saipos/paginate";

const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: from + i }));

test("extractRowsStrict accepts array and {data}/{items} envelopes", () => {
  assert.deepEqual(extractRowsStrict([1, 2]), [1, 2]);
  assert.deepEqual(extractRowsStrict({ data: [1] }), [1]);
  assert.deepEqual(extractRowsStrict({ items: [] }), []);
});

test("extractRowsStrict: non-array response is an error, not an empty page", () => {
  for (const bad of [null, undefined, {}, { message: "oops" }, "text", 42, { data: "x" }]) {
    assert.throws(() => extractRowsStrict(bad), IncompleteReadError);
  }
});

test("paginateStrict stops on a short page", async () => {
  const pages = [rows(3), rows(3, 3), rows(1, 6)];
  const r = await paginateStrict(async (offset, limit) => pages[offset / limit], { limit: 3, maxPages: 10 });
  assert.equal(r.rows.length, 7);
  assert.equal(r.pages, 3);
});

test("paginateStrict stops on an empty page", async () => {
  const pages = [rows(3), []];
  const r = await paginateStrict(async (offset, limit) => pages[offset / limit], { limit: 3, maxPages: 10 });
  assert.equal(r.rows.length, 3);
});

test("paginateStrict: hitting maxPages with full pages is an error (no silent truncation)", async () => {
  await assert.rejects(
    paginateStrict(async () => rows(3), { limit: 3, maxPages: 2 }),
    (e: any) => e instanceof IncompleteReadError && /page limit hit/.test(e.message)
  );
});

test("paginateStrict: last allowed page short is complete", async () => {
  const pages = [rows(3), rows(2)];
  const r = await paginateStrict(async (offset, limit) => pages[offset / limit], { limit: 3, maxPages: 2 });
  assert.equal(r.rows.length, 5);
});

test("paginateStrict: non-array page mid-read fails the whole read", async () => {
  const pages: any[] = [rows(3), { error: "PGRST003" }];
  await assert.rejects(
    paginateStrict(async (offset, limit) => pages[offset / limit], { limit: 3, maxPages: 10 }),
    IncompleteReadError
  );
});

test("null is a NullResponseError (an IncompleteReadError); objects/strings are not", () => {
  assert.throws(() => extractRowsStrict(null), NullResponseError);
  assert.throws(() => extractRowsStrict({}), (e: any) => e instanceof IncompleteReadError && !(e instanceof NullResponseError));
  assert.throws(() => extractRowsStrict("x"), (e: any) => !(e instanceof NullResponseError));
});

test("paginateStrict nullPageAsEnd: null first page = empty; objects still fail; without the option null always throws", async () => {
  const r = await paginateStrict(async () => null, { limit: 3, maxPages: 5, nullPageAsEnd: true });
  assert.equal(r.rows.length, 0);
  await assert.rejects(paginateStrict(async () => null, { limit: 3, maxPages: 5 }), NullResponseError);
  await assert.rejects(paginateStrict(async () => ({}), { limit: 3, maxPages: 5, nullPageAsEnd: true }), IncompleteReadError);
});

// The exact-multiple boundary (live bug: a window with exactly 300 rows → page 1 answers null → the
// whole updated_at pass failed for hours). Page size 300 as in production.
const P = 300;
const fullThenNull = (fullPages: number, tail: unknown = null) => async (offset: number, limit: number) =>
  offset / limit < fullPages ? rows(limit, offset) : tail;

test("ingest passes: exactly 300 rows then null → 300 rows, success", async () => {
  const r = await paginateStrict(fullThenNull(1), { limit: P, maxPages: 100, nullPageAsEnd: true });
  assert.equal(r.rows.length, 300);
  assert.equal(r.pages, 2);
  assert.deepEqual(r.rows.map((x) => x.id), Array.from({ length: 300 }, (_, i) => i));
});

test("ingest passes: exactly 600 rows then null → 600 rows, success", async () => {
  const r = await paginateStrict(fullThenNull(2), { limit: P, maxPages: 100, nullPageAsEnd: true });
  assert.equal(r.rows.length, 600);
  assert.equal(new Set(r.rows.map((x) => x.id)).size, 600);
});

test("ingest passes: 300 rows then a non-null NON-ARRAY page → still throws", async () => {
  for (const bad of [{}, { message: "oops" }, "text", 42]) {
    await assert.rejects(
      paginateStrict(fullThenNull(1, bad), { limit: P, maxPages: 100, nullPageAsEnd: true }),
      (e: any) => e instanceof IncompleteReadError && !(e instanceof NullResponseError)
    );
  }
});

test("sweep mode (nullAsEmpty: false → no nullPageAsEnd): 300 rows then null → throws (unchanged)", async () => {
  await assert.rejects(paginateStrict(fullThenNull(1), { limit: P, maxPages: 100 }), NullResponseError);
  await assert.rejects(paginateStrict(fullThenNull(1), { limit: P, maxPages: 100, nullPageAsEnd: false }), NullResponseError);
});
