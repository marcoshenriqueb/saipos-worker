/**
 * Strict offset pagination helpers (pure: no config/DB/axios imports, so
 * they can be unit tested).
 *
 * The old financial pagination had two silent failure modes:
 *  - a response that is not an array (nor {data: []} / {items: []}) was
 *    treated as an empty page, i.e. "no rows";
 *  - hitting maxPages stopped the loop silently, so a truncated read looked
 *    exactly like a complete one.
 * Both are now explicit errors.
 */

export class IncompleteReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteReadError";
  }
}

/**
 * The Saipos Data API answers `null` (not `[]`) for a window with no rows.
 * Distinct from other non-array values so callers can decide what it means.
 */
export class NullResponseError extends IncompleteReadError {
  constructor() {
    super("unexpected non-array response: null");
    this.name = "NullResponseError";
  }
}

/** Accepts an array or an {data|items: array} envelope; anything else throws. */
export function extractRowsStrict(raw: any): any[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    if (Array.isArray(raw.data)) return raw.data;
    if (Array.isArray(raw.items)) return raw.items;
  }
  if (raw === null) throw new NullResponseError();
  let preview: string;
  try {
    preview = JSON.stringify(raw)?.slice(0, 200) ?? String(raw);
  } catch {
    preview = String(raw);
  }
  throw new IncompleteReadError(`unexpected non-array response: ${preview}`);
}

/**
 * Fetches pages until a short/empty page. Throws if every one of maxPages
 * pages came back full (the read may be truncated).
 */
export async function paginateStrict(
  fetchPage: (offset: number, limit: number) => Promise<any>,
  opts: {
    limit: number;
    maxPages: number;
    /**
     * Regular ingest passes: the API answers `null` for an EMPTY page, so a `null` page ends the read
     * successfully — on the first page (no rows) AND after one or more full pages (the window held an
     * exact multiple of `limit`, e.g. 300 rows → page 1 is `null`; before this, that whole pass failed
     * for as long as the count stayed there). Any other non-array still throws.
     *
     * The deletion sweep must NOT set this (it passes `nullAsEmpty: false` → undefined here): a
     * truncated read there can tombstone rows, so for it `null` on ANY page still throws and the
     * sweep decides itself (readWindow) whether a null window is really empty.
     */
    nullPageAsEnd?: boolean;
  }
): Promise<{ rows: any[]; pages: number }> {
  const { limit, maxPages } = opts;
  if (!(limit > 0) || !(maxPages > 0)) throw new Error("paginateStrict: limit and maxPages must be > 0");

  const out: any[] = [];
  for (let page = 0; page < maxPages; page++) {
    const raw = await fetchPage(page * limit, limit);
    // Only reachable on page 0 or after FULL pages (a short page has already ended the read).
    if (raw === null && opts.nullPageAsEnd) return { rows: out, pages: page + 1 };
    const rows = extractRowsStrict(raw);
    out.push(...rows);
    if (rows.length < limit) return { rows: out, pages: page + 1 };
  }

  throw new IncompleteReadError(
    `page limit hit: ${maxPages} full pages of ${limit} rows; read may be truncated`
  );
}
