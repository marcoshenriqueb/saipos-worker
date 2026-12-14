import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decideSweepAlert,
  formatSweepAlert,
  formatSweepRecovery,
  notifySweepOutcome,
  parseSweepAlertConfig,
  postDiscord,
  SweepAlertConfig,
  SweepRunRecord,
} from "../src/financialSweep/alert";

const WEBHOOK = "https://discord.com/api/webhooks/123456/SECRET-TOKEN-xyz";

let nextId = 100;
function run(status: string, o: Partial<SweepRunRecord> = {}): SweepRunRecord {
  return {
    id: nextId++,
    status,
    mode: "apply",
    startedAt: new Date("2026-12-13T15:30:00Z"),
    abortReason: null,
    candidates: 0,
    breakerLimit: null,
    windowsTotal: 114,
    windowsFailed: 0,
    ...o,
  };
}
const breaker = (o: Partial<SweepRunRecord> = {}) =>
  run("aborted", {
    candidates: 2665,
    breakerLimit: 1050,
    abortReason: "circuit breaker: 2665 candidates > limit 1050 (max(50, 5% of 21000)); rerun manually with --force after review",
    ...o,
  });
const windowFail = (o: Partial<SweepRunRecord> = {}) =>
  run("aborted", {
    windowsFailed: 1,
    abortReason:
      "1/114 window(s) failed; first: 2030-01-01T00:00:00.000Z..2030-01-15T23:59:59.000Z: DATA API HTTP 504: PGRST003",
    ...o,
  });
const ok = () => run("complete");

// history is newest first: [this run, the one before, ...]

// --- decideSweepAlert -----------------------------------------------------

test("decide: alerts exactly when the streak reaches N", () => {
  assert.equal(decideSweepAlert([windowFail(), breaker(), ok()], 3).kind, "none"); // streak 2
  const d = decideSweepAlert([windowFail(), breaker(), breaker(), ok()], 3); // streak 3
  assert.equal(d.kind, "alert");
  if (d.kind === "alert") assert.equal(d.streak, 3);
  // no complete run ever recorded: a streak of exactly N still alerts
  assert.equal(decideSweepAlert([breaker(), breaker(), breaker()], 3).kind, "alert");
});

const fails = (n: number) => Array.from({ length: n }, () => breaker());

test("decide: repeats every N failures while the streak lasts (3, 6, 9…), silent in between", () => {
  const kinds: string[] = [];
  for (let streak = 1; streak <= 10; streak++) kinds.push(decideSweepAlert([...fails(streak), ok()], 3).kind);
  assert.deepEqual(kinds, ["none", "none", "alert", "none", "none", "alert", "none", "none", "alert", "none"]);
  const d = decideSweepAlert([...fails(6), ok()], 3);
  if (d.kind === "alert") assert.equal(d.streak, 6);
  else assert.fail("expected alert at 6");
});

test("decide: a restart that leaves 'running' skips past N → no alert at 4, alert at 6", () => {
  // newest first: aborted, running (restart: never evaluated), aborted, aborted → streak 4
  const four = [windowFail(), run("running"), breaker(), breaker(), ok()];
  assert.equal(decideSweepAlert(four, 3).kind, "none");
  assert.equal(decideSweepAlert([breaker(), ...four], 3).kind, "none"); // 5
  const six = decideSweepAlert([breaker(), breaker(), ...four], 3);
  assert.equal(six.kind, "alert");
  if (six.kind === "alert") assert.equal(six.streak, 6);
});

test("decide: recovery when a run completes after an alerted streak (≥ N)", () => {
  const d = decideSweepAlert([ok(), breaker(), breaker(), windowFail(), breaker(), ok()], 3);
  assert.equal(d.kind, "recovery");
  if (d.kind === "recovery") assert.equal(d.previousStreak, 4);
  // exactly N before → recovery too
  assert.equal(decideSweepAlert([ok(), breaker(), breaker(), breaker()], 3).kind, "recovery");
});

test("decide: recovery after any streak >= N, also one that never hit a multiple after a lost post", () => {
  for (const n of [3, 4, 5, 7]) {
    const d = decideSweepAlert([ok(), ...fails(n), ok()], 3);
    assert.equal(d.kind, "recovery", `streak ${n}`);
    if (d.kind === "recovery") assert.equal(d.previousStreak, n);
  }
});

test("decide: no recovery message when the streak never reached N", () => {
  assert.equal(decideSweepAlert([ok(), breaker(), breaker(), ok()], 3).kind, "none");
  assert.equal(decideSweepAlert([ok(), ok()], 3).kind, "none");
  assert.equal(decideSweepAlert([ok()], 3).kind, "none");
});

test("decide: failed and interrupted (still 'running') runs count as not completed", () => {
  assert.equal(decideSweepAlert([run("failed"), run("running"), breaker(), ok()], 3).kind, "alert");
});

test("decide: N = 1 alerts on every failure and recovers on the next complete", () => {
  assert.equal(decideSweepAlert([breaker(), ok()], 1).kind, "alert");
  assert.equal(decideSweepAlert([breaker(), breaker(), ok()], 1).kind, "alert");
  assert.equal(decideSweepAlert([ok(), breaker()], 1).kind, "recovery");
});

test("decide: empty history → none", () => {
  assert.equal(decideSweepAlert([], 3).kind, "none");
});

// dry_run runs never count: neither as failure nor as recovery (only apply runs, manual or scheduled)
const dry = (status: string) => run(status, { mode: "dry_run" });

test("decide: dry_run failures in the middle do not count toward the streak", () => {
  // apply streak is 2 (the dry_run abort is ignored) → no alert yet
  assert.equal(decideSweepAlert([windowFail(), dry("aborted"), breaker(), ok()], 3).kind, "none");
  // the 3rd APPLY failure alerts, whatever dry_runs sit in between
  const d = decideSweepAlert([windowFail(), dry("aborted"), breaker(), dry("failed"), breaker(), ok()], 3);
  assert.equal(d.kind, "alert");
  if (d.kind === "alert") assert.equal(d.streak, 3);
});

test("decide: a dry_run that completes neither resets the streak nor sends a recovery", () => {
  // it is the run just finished: nothing at all
  assert.equal(decideSweepAlert([dry("complete"), breaker(), breaker(), breaker(), ok()], 3).kind, "none");
  // it sits inside the streak: the streak goes on through it
  assert.equal(decideSweepAlert([breaker(), dry("complete"), breaker(), breaker(), ok()], 3).kind, "alert");
});

test("decide: a dry_run that fails as the 3rd run in a row does not alert", () => {
  assert.equal(decideSweepAlert([dry("aborted"), breaker(), breaker(), ok()], 3).kind, "none");
  // ... and does not re-trigger the alert of the apply streak it follows
  assert.equal(decideSweepAlert([dry("aborted"), breaker(), breaker(), breaker(), ok()], 3).kind, "none");
});

test("decide: only an APPLY run that completes sends the recovery", () => {
  const d = decideSweepAlert([ok(), dry("complete"), breaker(), breaker(), breaker(), ok()], 3);
  assert.equal(d.kind, "recovery");
  if (d.kind === "recovery") assert.equal(d.previousStreak, 3);
});

// --- messages -------------------------------------------------------------

const TZ = "America/Sao_Paulo";

test("alert message: breaker — server, streak, candidates vs limit, and the manual --force note", () => {
  const msg = formatSweepAlert({ server: "sheesh", streak: 3, alertAfter: 3, last: breaker({ id: 77 }), timeZone: TZ });
  assert.match(msg, /\[sheesh\]/);
  assert.match(msg, /3 rodadas seguidas/);
  assert.match(msg, /#77/);
  assert.match(msg, /13\/12 12:30/); // 15:30Z in São Paulo
  assert.match(msg, /disjuntor/);
  assert.match(msg, /2\.665 candidatas/);
  assert.match(msg, /limite 1\.050/);
  assert.match(msg, /--force/);
  assert.ok(msg.length < 2000);
});

test("alert message: a repeat (streak > N) reads as 'continua sem completar' with the count", () => {
  const first = formatSweepAlert({ server: "sheesh", streak: 3, alertAfter: 3, last: breaker(), timeZone: TZ });
  assert.doesNotMatch(first, /continua sem completar/);
  const again = formatSweepAlert({ server: "sheesh", streak: 6, alertAfter: 3, last: breaker(), timeZone: TZ });
  assert.match(again, /continua sem completar/);
  assert.match(again, /6 rodadas seguidas/);
  assert.match(again, /--force/);
});

test("alert message: window error — shows the window/error, no --force note", () => {
  const msg = formatSweepAlert({ server: "ilili", streak: 3, alertAfter: 3, last: windowFail(), timeZone: TZ });
  assert.match(msg, /\[ilili\]/);
  assert.match(msg, /janela/);
  assert.match(msg, /504/);
  assert.match(msg, /2030-01-01/);
  assert.doesNotMatch(msg, /--force/);
});

test("alert message: an exception / an interrupted run are described, long reasons truncated", () => {
  const failed = formatSweepAlert({
    server: "x",
    streak: 3,
    alertAfter: 3,
    last: run("failed", { abortReason: "connection terminated " + "y".repeat(2000) }),
    timeZone: TZ,
  });
  assert.match(failed, /erro/);
  assert.ok(failed.length < 1000);
  const running = formatSweepAlert({ server: "x", streak: 3, alertAfter: 3, last: run("running"), timeZone: TZ });
  assert.match(running, /rodada sem resultado registrado/);
  // the cause is unknown (restart mid-read OR recording the result failed): no guess in the text
  assert.doesNotMatch(running, /reinici/);
});

test("recovery message: server, run and how many runs had failed", () => {
  const msg = formatSweepRecovery({ server: "sheesh", previousStreak: 4, last: run("complete", { id: 90 }), timeZone: TZ });
  assert.match(msg, /\[sheesh\]/);
  assert.match(msg, /voltou a completar/);
  assert.match(msg, /#90/);
  assert.match(msg, /4 rodadas/);
});

// --- config ---------------------------------------------------------------

test("alert config: defaults (3 runs, server from DOMAIN_BASE's first label, webhook from env)", () => {
  const c = parseSweepAlertConfig({ DOMAIN_BASE: "sheesh.example.com.br", HEALTH_CHECK_WEBHOOK_URL: WEBHOOK }, "abc123");
  assert.equal(c.alertAfter, 3);
  assert.equal(c.server, "sheesh");
  assert.equal(c.webhookUrl, WEBHOOK);
});

test("alert config: server falls back to the hostname; webhook unset/blank → null", () => {
  const c = parseSweepAlertConfig({ HEALTH_CHECK_WEBHOOK_URL: "  " }, "abc123");
  assert.equal(c.server, "abc123");
  assert.equal(c.webhookUrl, null);
  assert.equal(parseSweepAlertConfig({ DOMAIN_BASE: '"ilili.x.com"' }, "h").server, "ilili");
});

test("alert config: FINANCIAL_SWEEP_ALERT_AFTER override and validation", () => {
  assert.equal(parseSweepAlertConfig({ FINANCIAL_SWEEP_ALERT_AFTER: "5" }, "h").alertAfter, 5);
  assert.equal(parseSweepAlertConfig({ FINANCIAL_SWEEP_ALERT_AFTER: "" }, "h").alertAfter, 3);
  for (const bad of ["0", "-1", "2.5", "x"]) {
    assert.throws(() => parseSweepAlertConfig({ FINANCIAL_SWEEP_ALERT_AFTER: bad }, "h"), /FINANCIAL_SWEEP_ALERT_AFTER/);
  }
});

// --- Discord post ---------------------------------------------------------

function capture() {
  const lines: string[] = [];
  const log = {
    log: (...a: any[]) => void lines.push(a.join(" ")),
    warn: (...a: any[]) => void lines.push(a.join(" ")),
    error: (...a: any[]) => void lines.push(a.join(" ")),
  };
  return { lines, log };
}

test("postDiscord: posts {content} as JSON to the webhook", async () => {
  const calls: any[] = [];
  const { log } = capture();
  const sent = await postDiscord(WEBHOOK, "olá", {
    fetch: (async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 204 };
    }) as any,
    log,
  });
  assert.equal(sent, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, WEBHOOK);
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { content: "olá" });
});

test("postDiscord: no webhook → warns and skips, never calls fetch", async () => {
  let called = false;
  const { lines, log } = capture();
  const sent = await postDiscord(null, "olá", {
    fetch: (async () => {
      called = true;
      return { ok: true, status: 204 };
    }) as any,
    log,
  });
  assert.equal(sent, false);
  assert.equal(called, false);
  assert.ok(lines.some((l) => /HEALTH_CHECK_WEBHOOK_URL/.test(l)));
});

test("postDiscord: a thrown error or HTTP error is swallowed, and the URL never reaches the logs", async () => {
  for (const f of [
    async () => {
      throw new Error(`fetch failed for ${WEBHOOK}: ECONNRESET`);
    },
    async () => ({ ok: false, status: 404 }),
  ]) {
    const { lines, log } = capture();
    const sent = await postDiscord(WEBHOOK, "olá", { fetch: f as any, log });
    assert.equal(sent, false);
    assert.ok(lines.length > 0, "the failure is logged");
    for (const l of lines) {
      assert.ok(!l.includes("SECRET-TOKEN"), `webhook leaked into log: ${l}`);
      assert.ok(!l.includes("/api/webhooks/"), `webhook leaked into log: ${l}`);
    }
  }
});

// --- notifySweepOutcome (the glue the sweep calls) ------------------------

const CFG: SweepAlertConfig = { alertAfter: 3, webhookUrl: WEBHOOK, server: "sheesh" };

test("notify: alert at 3, nothing at 4–5, repeat at 6 (catches a post lost at 3), recovery after", async () => {
  const posted: string[] = [];
  const post = async (_u: string | null, content: string) => {
    posted.push(content);
    return true;
  };
  const { log } = capture();
  const go = (history: SweepRunRecord[]) =>
    notifySweepOutcome({ sweepId: history[0]?.id ?? 1, cfg: CFG, timeZone: TZ, loadHistory: async () => history, post, log });

  assert.equal(await go([...fails(3), ok()]), "alert");
  assert.equal(await go([...fails(4), ok()]), "none");
  assert.equal(await go([...fails(5), ok()]), "none");
  assert.equal(await go([...fails(6), ok()]), "alert");
  assert.equal(await go([ok(), ...fails(6), ok()]), "recovery");
  assert.equal(posted.length, 3);
  assert.match(posted[0], /não completou 3 rodadas/);
  assert.match(posted[1], /continua sem completar/);
  assert.match(posted[1], /6 rodadas/);
  assert.match(posted[2], /voltou a completar/);
});

test("notify: a post lost at 3 (Discord down) is followed by the alert at 6", async () => {
  const { log } = capture();
  let up = false;
  const delivered: string[] = [];
  const post = async (_u: string | null, content: string) => {
    if (!up) return false; // Discord answered an error: lost, not retried
    delivered.push(content);
    return true;
  };
  const go = (history: SweepRunRecord[]) =>
    notifySweepOutcome({ sweepId: history[0].id, cfg: CFG, timeZone: TZ, loadHistory: async () => history, post, log });
  assert.equal(await go([...fails(3), ok()]), "alert");
  assert.equal(delivered.length, 0);
  up = true;
  assert.equal(await go([...fails(4), ok()]), "none");
  assert.equal(await go([...fails(5), ok()]), "none");
  assert.equal(await go([...fails(6), ok()]), "alert");
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /6 rodadas/);
});

test("notify: passes the configured webhook (null → postDiscord skips)", async () => {
  const urls: (string | null)[] = [];
  const { log } = capture();
  await notifySweepOutcome({
    sweepId: 1,
    cfg: { ...CFG, webhookUrl: null },
    timeZone: TZ,
    loadHistory: async () => [breaker(), breaker(), breaker()],
    post: async (u) => {
      urls.push(u);
      return false;
    },
    log,
  });
  assert.deepEqual(urls, [null]);
});

test("notify: never throws — history load failure or post failure is logged and swallowed", async () => {
  const { lines, log } = capture();
  const r1 = await notifySweepOutcome({
    sweepId: 1,
    cfg: CFG,
    timeZone: TZ,
    loadHistory: async () => {
      throw new Error("db down");
    },
    post: async () => true,
    log,
  });
  assert.equal(r1, "error");
  const r2 = await notifySweepOutcome({
    sweepId: 1,
    cfg: CFG,
    timeZone: TZ,
    loadHistory: async () => [breaker(), breaker(), breaker()],
    post: async () => {
      throw new Error(`boom ${WEBHOOK}`);
    },
    log,
  });
  assert.equal(r2, "error");
  for (const l of lines) assert.ok(!l.includes("SECRET-TOKEN"), `webhook leaked into log: ${l}`);
});

test("notify: a real postDiscord without webhook does not crash the alert path", async () => {
  const { lines, log } = capture();
  const r = await notifySweepOutcome({
    sweepId: 1,
    cfg: { ...CFG, webhookUrl: null },
    timeZone: TZ,
    loadHistory: async () => [breaker(), breaker(), breaker()],
    post: (u, c) => postDiscord(u, c, { log }),
    log,
  });
  assert.equal(r, "alert");
  assert.ok(lines.some((l) => /HEALTH_CHECK_WEBHOOK_URL/.test(l)));
});

test("postDiscord: the response body is released (cancelled) on success and on HTTP error", async () => {
  for (const okStatus of [true, false]) {
    let cancelled = 0;
    const { log } = capture();
    await postDiscord(WEBHOOK, "olá", {
      fetch: (async () => ({
        ok: okStatus,
        status: okStatus ? 204 : 500,
        body: {
          cancel: async () => {
            cancelled++;
          },
        },
      })) as any,
      log,
    });
    assert.equal(cancelled, 1, `body not released (ok=${okStatus})`);
  }
  // a body whose cancel throws does not change the outcome
  const { log } = capture();
  const sent = await postDiscord(WEBHOOK, "olá", {
    fetch: (async () => ({ ok: true, status: 204, body: { cancel: async () => { throw new Error("x"); } } })) as any,
    log,
  });
  assert.equal(sent, true);
});
