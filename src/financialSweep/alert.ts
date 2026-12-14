/**
 * Alert when the financial deletion sweep stops completing — and keep alerting while it stays broken.
 *
 * A sweep that does not complete (circuit breaker, a window that failed after its retries, an exception,
 * or a run left with no recorded result — status still 'running') propagates no deletion at all. When
 * that happens N runs in a row (FINANCIAL_SWEEP_ALERT_AFTER, default 3) a message goes to the Discord
 * webhook in HEALTH_CHECK_WEBHOOK_URL (the "Dev ops" channel the host health check already uses), and it
 * REPEATS at every multiple of N while the streak lasts (3, 6, 9… — about every 1.5 days with two runs a
 * day). When an apply run completes after a streak of N or more, one recovery message.
 *
 * No state of its own: the streak is derived from `financial_sweeps` (every run, scheduled or CLI, is
 * recorded there), so it survives a container restart. Only `apply` runs count (scheduled or manual):
 * a `dry_run` propagates nothing whatever its outcome, so it is neither a failure nor a recovery.
 * Why repeat instead of "alert once": not every run reaches the check (a restart mid-read leaves a
 * 'running' row that is counted but never evaluated) and a post can be lost (Discord error, DB blip,
 * container stopped mid-post; posts are not retried). Firing on every multiple of N means a skipped or
 * lost alert is caught at the next multiple, without persisting delivery state (migrations are a manual
 * deploy step in this repo).
 *
 * Everything here is total: the webhook URL is never printed, and nothing throws into the sweep.
 */

export const DEFAULT_SWEEP_ALERT_AFTER = 3;
const REASON_MAX = 300;
const POST_TIMEOUT_MS = 10_000;

export type SweepRunRecord = {
  id: number;
  /** running | complete | aborted | failed */
  status: string;
  /** dry_run | apply. Only apply runs count (see decideSweepAlert). */
  mode: string;
  startedAt: Date;
  abortReason: string | null;
  candidates: number;
  breakerLimit: number | null;
  windowsTotal: number;
  windowsFailed: number;
};

export type SweepAlertConfig = {
  /** Alert when this many runs in a row did not complete. */
  alertAfter: number;
  /** Discord webhook; null = not configured (alerts are logged, not sent). Never log it. */
  webhookUrl: string | null;
  /** Server/tenant name shown in the message (DOMAIN_BASE's first label, as the host health check). */
  server: string;
};

export type Log = {
  log: (...a: any[]) => void;
  warn: (...a: any[]) => void;
  error: (...a: any[]) => void;
};

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function unquote(v: string): string {
  const s = v.trim();
  if (s.length >= 2 && ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function parseSweepAlertConfig(env: Record<string, string | undefined>, hostname: string): SweepAlertConfig {
  const rawN = (env.FINANCIAL_SWEEP_ALERT_AFTER ?? "").trim();
  let alertAfter = DEFAULT_SWEEP_ALERT_AFTER;
  if (rawN !== "") {
    const n = Number(rawN);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(`Invalid FINANCIAL_SWEEP_ALERT_AFTER=${rawN} (expected an integer >= 1)`);
    }
    alertAfter = n;
  }
  const webhook = unquote(env.HEALTH_CHECK_WEBHOOK_URL ?? "");
  const domainLabel = unquote(env.DOMAIN_BASE ?? "").split(".")[0].trim();
  return {
    alertAfter,
    webhookUrl: webhook || null,
    server: domainLabel || hostname || "desconhecido",
  };
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

export type SweepAlertDecision =
  | { kind: "none"; streak: number }
  | { kind: "alert"; streak: number; last: SweepRunRecord }
  | { kind: "recovery"; previousStreak: number; last: SweepRunRecord };

const completed = (r: SweepRunRecord) => r.status === "complete";

function leadingNotCompleted(rows: SweepRunRecord[]): number {
  let n = 0;
  while (n < rows.length && !completed(rows[n])) n++;
  return n;
}

const isApply = (r: SweepRunRecord) => r.mode === "apply";

/**
 * `history` is newest first and starts with the run that just finished. It must reach back at least to
 * the previous complete apply run (or hold N+1 apply rows) for the counts to be exact.
 *
 * dry_run rows are ignored entirely: a dry_run that just finished decides nothing, and dry_runs inside
 * the history neither extend nor end a streak.
 */
export function decideSweepAlert(rawHistory: SweepRunRecord[], alertAfter: number): SweepAlertDecision {
  if (rawHistory.length === 0 || !isApply(rawHistory[0])) return { kind: "none", streak: 0 };
  const history = rawHistory.filter(isApply);
  const last = history[0];
  if (completed(last)) {
    const previousStreak = leadingNotCompleted(history.slice(1));
    return previousStreak >= alertAfter ? { kind: "recovery", previousStreak, last } : { kind: "none", streak: 0 };
  }
  const streak = leadingNotCompleted(history);
  return streak >= alertAfter && streak % alertAfter === 0 ? { kind: "alert", streak, last } : { kind: "none", streak };
}

// ---------------------------------------------------------------------------
// Messages (Portuguese: they go to the owner's channel)
// ---------------------------------------------------------------------------

const nf = new Intl.NumberFormat("pt-BR");

function when(d: Date, timeZone: string): string {
  const p = new Intl.DateTimeFormat("pt-BR", {
    timeZone,
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${g("day")}/${g("month")} ${g("hour")}:${g("minute")}`;
}

function clip(s: string, max = REASON_MAX): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

export function isBreakerAbort(r: SweepRunRecord): boolean {
  return r.status === "aborted" && r.windowsFailed === 0 && r.breakerLimit != null && r.candidates > r.breakerLimit;
}

function describeReason(r: SweepRunRecord): string {
  if (isBreakerAbort(r)) {
    return `disjuntor — ${nf.format(r.candidates)} candidatas > limite ${nf.format(r.breakerLimit!)}`;
  }
  if (r.status === "aborted" && r.windowsFailed > 0) return `janela com erro — ${clip(r.abortReason ?? "sem detalhe")}`;
  if (r.status === "aborted") return `abortada — ${clip(r.abortReason ?? "sem detalhe")}`;
  if (r.status === "failed") return `erro — ${clip(r.abortReason ?? "sem detalhe")}`;
  // 'running' = no result was ever recorded: the worker stopped mid-read, or recording the result failed.
  if (r.status === "running") return "rodada sem resultado registrado";
  return clip(`${r.status}${r.abortReason ? ` — ${r.abortReason}` : ""}`);
}

export function formatSweepAlert(a: {
  server: string;
  streak: number;
  alertAfter: number;
  last: SweepRunRecord;
  timeZone: string;
}): string {
  const headline =
    a.streak > a.alertAfter
      ? `continua sem completar: ${a.streak} rodadas seguidas (aviso repetido a cada ${a.alertAfter})`
      : `não completou ${a.streak} rodadas seguidas`;
  const lines = [
    `⚠️ **[${a.server}] saipos-worker: leitura de exclusões da Saipos ${headline}**`,
    `Última (#${a.last.id}, ${when(a.last.startedAt, a.timeZone)}): ${describeReason(a.last)}.`,
    "Enquanto não completar, lançamentos apagados na Saipos continuam no Mise.",
  ];
  if (isBreakerAbort(a.last)) {
    lines.push(
      "O disjuntor não libera sozinho: revisar a lista (`--mode=dry_run`) e rodar à mão com `--force` (FINANCIAL_INGEST.md)."
    );
  }
  return lines.join("\n");
}

export function formatSweepRecovery(a: {
  server: string;
  previousStreak: number;
  last: SweepRunRecord;
  timeZone: string;
}): string {
  return (
    `✅ **[${a.server}] saipos-worker: leitura de exclusões da Saipos voltou a completar** ` +
    `(#${a.last.id}, ${when(a.last.startedAt, a.timeZone)}), depois de ${a.previousStreak} rodadas sem completar.`
  );
}

// ---------------------------------------------------------------------------
// Discord
// ---------------------------------------------------------------------------

type FetchLike = (
  url: string,
  init: any
) => Promise<{ ok: boolean; status: number; body?: { cancel?: () => Promise<void> } | null }>;

function redact(text: string, url: string | null): string {
  let s = text;
  if (url) s = s.split(url).join("<webhook>");
  return s.replace(/https?:\/\/\S*\/api\/webhooks\/\S*/gi, "<webhook>");
}

/** Posts `content` to the webhook. Never throws; returns whether Discord accepted it. */
export async function postDiscord(
  url: string | null,
  content: string,
  deps: { fetch?: FetchLike; log: Log; timeoutMs?: number }
): Promise<boolean> {
  if (!url) {
    try {
      deps.log.warn(`🧹 Sweep alert NOT sent: HEALTH_CHECK_WEBHOOK_URL is not set. Message:\n${content}`);
    } catch {
      // logging must never break the sweep
    }
    return false;
  }
  try {
    const f: FetchLike = deps.fetch ?? (globalThis.fetch as any);
    const res = await f(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? POST_TIMEOUT_MS),
    });
    // The body is never read: release it so the connection is not held open.
    try {
      await res.body?.cancel?.();
    } catch {
      // ignore
    }
    if (!res.ok) {
      deps.log.error(`🧹 Sweep alert: Discord answered HTTP ${res.status}; message not delivered.`);
      return false;
    }
    return true;
  } catch (e: any) {
    try {
      deps.log.error(`🧹 Sweep alert: Discord post failed: ${redact(String(e?.message ?? e), url)}`);
    } catch {
      // ignore
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// Glue called by the sweep after it records its outcome
// ---------------------------------------------------------------------------

export async function notifySweepOutcome(args: {
  sweepId: number;
  cfg: SweepAlertConfig;
  timeZone: string;
  loadHistory: (sweepId: number) => Promise<SweepRunRecord[]>;
  post: (url: string | null, content: string) => Promise<boolean>;
  log: Log;
}): Promise<"none" | "alert" | "recovery" | "error"> {
  try {
    const history = await args.loadHistory(args.sweepId);
    const d = decideSweepAlert(history, args.cfg.alertAfter);
    if (d.kind === "alert") {
      await args.post(
        args.cfg.webhookUrl,
        formatSweepAlert({
          server: args.cfg.server,
          streak: d.streak,
          alertAfter: args.cfg.alertAfter,
          last: d.last,
          timeZone: args.timeZone,
        })
      );
    } else if (d.kind === "recovery") {
      await args.post(
        args.cfg.webhookUrl,
        formatSweepRecovery({
          server: args.cfg.server,
          previousStreak: d.previousStreak,
          last: d.last,
          timeZone: args.timeZone,
        })
      );
    } else if (d.streak > 0) {
      args.log.warn(
        `🧹 Sweep #${args.sweepId}: ${d.streak} run(s) in a row did not complete (alert at every ${args.cfg.alertAfter}).`
      );
    }
    return d.kind;
  } catch (e: any) {
    try {
      args.log.error(`🧹 Sweep alert check failed: ${redact(String(e?.message ?? e), args.cfg.webhookUrl)}`);
    } catch {
      // ignore
    }
    return "error";
  }
}
