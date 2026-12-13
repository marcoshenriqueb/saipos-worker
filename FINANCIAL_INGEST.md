# Financial ingest

## New envs

- `FINANCIAL_WORKER_MODE=idle|ingest`
- `FINANCIAL_INGEST_DAYS_BACK=7` — pass `updated_at`
- `FINANCIAL_INGEST_LOOKBACK_HOURS=26` — pass `updated_at`
- `FINANCIAL_INGEST_DATE_DAYS_BACK=8` — pass `date`
- `FINANCIAL_INGEST_DATE_DAYS_FORWARD=6` — pass `date`
- `FINANCIAL_NORMALIZER_BATCH_SIZE=100`
- `FINANCIAL_SWEEP_*` — deletion sweep, see below

## Ingest — dois passes por ciclo

O worker faz **dois fetches por ciclo**, ambos com upsert no mesmo raw (dedup pela unique key):

1. **Pass `date`** — janela `[hoje−dateDaysBack, hoje+dateDaysForward]`. Cobre passado recente + futuro próximo. Garante que boletos/impostos/recorrências que **vencem** na janela operacional estão sincronizados, mesmo que tenham sido criados meses atrás (`updated_at` antigo).
2. **Pass `updated_at`** — janela `[hoje−daysBack−lookback, hoje]`. Pega edições e lançamentos recém-criados, inclusive recorrências com `date` distante (fora da janela do pass 1).

Motivo: a Saipos gera lançamentos recorrentes/agendados com `date` futuro mas `updated_at` da data de criação. Filtrar só por `updated_at` perde esses lançamentos. Cada pass é isolado — falha em um (ex: 504) não impede o outro.

## Rollout

Default behavior remains unchanged for sales.

To enable the financial pipeline:

1. run migrations
2. set `FINANCIAL_WORKER_MODE=ingest`
3. restart the worker

## Backfill histórico

Script one-shot pra trazer dados antigos:

```bash
BACKFILL_FIN_START_DATE=2026-01-01 \
BACKFILL_FIN_END_DATE=2026-05-09 \
npm run backfill:financial-raw
```

Envs:
- `BACKFILL_FIN_START_DATE` (YYYY-MM-DD, inclusive) — default: `2026-01-01`
- `BACKFILL_FIN_END_DATE` (YYYY-MM-DD, exclusivo) — default: hoje
- `BACKFILL_FIN_WINDOW_DAYS` — default 15, **máx 15** (limite da Saipos)
- `BACKFILL_FIN_DATE_COLUMN_FILTER` — default `date` (competência)
- `BACKFILL_FIN_SLEEP_MS` — default 400 (entre janelas)
- `BACKFILL_FIN_MAX_RETRIES` / `BACKFILL_FIN_RETRY_SLEEP_MS` — retry em 5xx/timeout
- `BACKFILL_FIN_ONLY_STORE_IDS` — csv pra filtrar lojas específicas

O backfill grava em `financial_transactions_raw` via upsert. O normalizer cuida do resto **se `FINANCIAL_WORKER_MODE=ingest`**.

## Deletion sweep (propagação de deleção)

Design: `docs/2026-10-16-deletion-propagation-design.md`. Migration: `0014_financial_tombstones.sql`.

Null windows: the Data API returns `null` (not `[]`) for a window with no rows. Regular passes treat a null first page as empty (they never tombstone). The sweep accepts a null window as complete-empty ONLY if `financial_transactions` has zero rows dated in it (counted in `financial_sweeps.windows_empty_null`, migration `0015`); otherwise it aborts. Objects/strings are failures everywhere.

The Saipos API has no "deleted" flag: a deleted financial transaction simply stops
being returned. Twice a day (04:30 and 12:30 São Paulo by default) the worker reads **every** `date` window from
`FINANCIAL_SWEEP_RANGE_START` to `max(financial_transactions.date, now) + FINANCIAL_SWEEP_FORWARD_DAYS`
(15-day windows, ~112 today) and compares the ids with the mirror.

Rules:
- **All-or-nothing.** A window counts only if it fully succeeds (5 attempts, backoff 15/30/45/60 s on top of the
  client's 5xx retry; response must be an array; page limit not hit; every row has ids). If any window fails,
  the sweep is recorded as `aborted` and nothing is marked, cleared or upserted.
- **Two strikes.** A live row in the candidate range (one day inside each edge) not returned by a complete sweep
  gets `financial_transactions_raw.missing_since` (strike 1). Missing again in a later complete sweep, at least
  `FINANCIAL_SWEEP_MIN_STRIKE_GAP_HOURS` (default 6) after strike 1 → `deleted_at_source` on the raw row **and** on
  `financial_transactions.deleted_at_source` (same transaction). The Mise app reads that column. With the default
  schedule a deletion is confirmed by the next sweep: 04:30 → 12:30 (8 h) or 12:30 → 04:30 (16 h), so it reaches
  the Mise in at most ~24 h instead of ~48 h. The gap is not zero on purpose: a Saipos fault that lasts a while
  (API returning incomplete data without an error) must not be caught by two sweeps in a row.
- **The mirror mirrors.** A row returned again — by the sweep or by the regular 2-min passes / backfill — has
  `missing_since` and `deleted_at_source` cleared and, if it was tombstoned, is re-queued for normalization
  (the normalizer copies the raw `deleted_at_source`, i.e. NULL, into `financial_transactions`).
- **Circuit breaker.** If candidates > `max(FINANCIAL_SWEEP_BREAKER_MIN, FINANCIAL_SWEEP_BREAKER_PCT% of live rows in range)`
  the sweep marks nothing (status `aborted`) — rows seen alive are still upserted/cleared. Override only
  with a manual `--force` run after reviewing a dry run.
- Rows received by any pass after the sweep started are never marked.

**Schedule.** One sweep at each `FINANCIAL_SWEEP_AT` time (in `FINANCIAL_SWEEP_TZ`), at most once per slot.
Same semantics as the former single-time scheduler: **no catch-up** — a slot that passed while the worker was down
(or while an earlier sweep was still running) is skipped and the loop waits for the next slot. With two slots the
next read after a restart is at most 16 h away. A slot already fired is never fired again, even if the timer wakes a
hair early and the sweep returns at once (e.g. skipped on the lock).

**Alert when the sweep stops completing.** A run that does not complete — circuit breaker, a window that failed
after its retries, an exception, or a run with no recorded result (left `running`: the worker stopped mid-read, or recording the result failed) — propagates no
deletion. When `FINANCIAL_SWEEP_ALERT_AFTER` (default 3) runs in a row did not complete, a message goes to the
Discord webhook in `HEALTH_CHECK_WEBHOOK_URL` (the "Dev ops" channel of the host health check; the worker gets it
from the stack's `.env`). It names the server (first label of `DOMAIN_BASE`, as `health-check.sh`; hostname if
unset), the streak, the last reason (breaker with candidates vs limit, or the window/error) and, for the breaker,
that it needs a manual `--force` run after review. **It repeats at every multiple of N while the streak lasts**
(3, 6, 9… failed runs — about every 1.5 days with two runs a day; silent in between), and a repeat reads
"continua sem completar: 6 rodadas seguidas". Repeating is deliberate: not every run reaches the check (a restart
mid-read leaves a `running` row that is counted but never evaluated) and a post can be lost (Discord error, DB blip,
container stopped mid-post; posts are not retried), so a skipped or lost alert is caught at the next multiple —
without storing delivery state (migrations are a manual deploy step here). When an apply run completes after a
streak of N or more, one recovery message ("voltou a completar … depois de K rodadas sem completar"). Example:

```
⚠️ **[sheesh] saipos-worker: leitura de exclusões da Saipos não completou 3 rodadas seguidas**
Última (#64, 13/12 12:30): disjuntor — 2.665 candidatas > limite 1.050.
Enquanto não completar, lançamentos apagados na Saipos continuam no Mise.
O disjuntor não libera sozinho: revisar a lista (`--mode=dry_run`) e rodar à mão com `--force` (FINANCIAL_INGEST.md).
```

Repeat (6th failed run): first line becomes
`⚠️ **[sheesh] saipos-worker: leitura de exclusões da Saipos continua sem completar: 6 rodadas seguidas (aviso repetido a cada 3)**`.

The streak is **derived from `financial_sweeps`** (every run — scheduled or CLI — is recorded there; no extra
state), so it survives container restarts. **Only `apply` runs count**, scheduled or manual (a manual
`--mode=apply --force` run that completes sends the recovery). A `dry_run` propagates nothing whatever its outcome,
so it is ignored entirely: it neither extends nor ends a streak, and never sends an alert or a recovery. Consequence:
a host whose scheduled sweep runs in `dry_run` gets no alert at all. Webhook unset → warning in the log with the message text, nothing sent. A failed post is logged
(without the URL) and not retried; it never breaks or delays the sweep beyond a 10 s timeout. Not covered: a run
that cannot even be recorded (database down) is not counted.

Every run is recorded in `financial_sweeps` (mode, status, windows ok/failed, rows seen/new, rows in range,
candidates, marked_missing, tombstoned, cleared, breaker limit, abort reason, sample of up to 50 candidates).
In `dry_run`, `marked_missing` / `tombstoned` / `cleared` are what `apply` **would** do; nothing else is written.

Env vars:
- `FINANCIAL_SWEEP_MODE=off|dry_run|apply` — default **`dry_run`**
- `FINANCIAL_SWEEP_AT=04:30,12:30` — local times of the runs, comma-separated `HH:MM` (a single `HH:MM` still
  works; malformed entries and duplicates are rejected at startup)
- `FINANCIAL_SWEEP_TZ=America/Sao_Paulo`
- `FINANCIAL_SWEEP_RANGE_START=2025-09-01`
- `FINANCIAL_SWEEP_FORWARD_DAYS=31`
- `FINANCIAL_SWEEP_SLEEP_MS=400` — between windows
- `FINANCIAL_SWEEP_BREAKER_MIN=50`, `FINANCIAL_SWEEP_BREAKER_PCT=5`
- `FINANCIAL_SWEEP_MIN_STRIKE_GAP_HOURS=6` (was 20)
- `FINANCIAL_SWEEP_ALERT_AFTER=3` — runs in a row without completing before the Discord alert
- `HEALTH_CHECK_WEBHOOK_URL` — Discord webhook for the alert (optional; never logged); `DOMAIN_BASE` names the server

The defaults need no env/compose change on the hosts (neither sets `FINANCIAL_SWEEP_AT` nor the gap).

The scheduled sweep only runs when `FINANCIAL_WORKER_MODE=ingest` (the normalizer must be running for revivals)
and when migration 0014 is applied (otherwise it logs and skips; the 2-min ingest keeps working on the old schema).
Only one sweep runs at a time (Postgres advisory lock).

On demand:

```bash
npm run sweep:financial -- --mode=dry_run          # dev (ts-node)
node dist/sweepFinancial.js --mode=dry_run         # inside the container
node dist/sweepFinancial.js --mode=apply --force   # override the breaker (after review)
```

Exit code: 0 complete, 2 aborted/skipped, 1 failed. Inspect: `select * from financial_sweeps order by id desc limit 5;`

Initial load (hosts with a backlog, e.g. sheesh ~2.5k candidates): the breaker will trip. Run a dry run, review
`financial_sweeps.sample` / the log, then `--mode=apply --force` (strike 1); at least
`FINANCIAL_SWEEP_MIN_STRIKE_GAP_HOURS` later run `--mode=apply --force` again (strike 2). Note that `apply` also upserts rows that exist in the API but not in the
mirror (`rows_new`, e.g. 2025-09..12 never backfilled).

## Tests

`npm test` — `node:test` + ts-node (`test/`). Pure logic always; the Postgres tests (`heartbeatDb`, `sweepAlertDb`)
run only with `TEST_DATABASE_URL` pointing at a throwaway database (`sweepAlertDb` works inside its own schema,
`sweep_alert_test`, created and dropped by the test).

## Notes

- Saipos financial endpoint only supports windows up to 15 days
- `financialTransactionsAll` fails explicitly on a non-array response or when `maxPages` full pages are read (possible truncation) instead of silently returning a partial list
- raw payload é a única fonte de verdade em `financial_transactions_raw.payload`
- normalized data is split into `financial_transactions` and `financial_transaction_children`
- pai + filhos são gravados numa transação única (rollback em caso de erro)
- `paid`, `conciliated`, `recurring` são `boolean` (conversão Y/N -> true/false; valores desconhecidos viram null)
- datas são validadas no JS via `parseSourceDate` (formato não-ISO vira null em vez de quebrar a query)
- normalizer respeita `FINANCIAL_WORKER_MODE` — se `idle`, dorme sem consultar a tabela (seguro pra deploy antes da migration)
