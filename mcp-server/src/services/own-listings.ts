/**
 * Full enumeration of the seller's OWN active listings, via the Trading API.
 *
 * Why not Buy Browse: `item_summary/search` is a buyer-side, relevance-ranked
 * search endpoint. Three things make it wrong for own-inventory enumeration:
 *
 *   1. It does not return watch counts at all. Any watch figure derived from it
 *      is fabricated.
 *   2. Its sort is unstable, so consecutive offset windows overlap and, far
 *      enough in, wrap back to the top. Full enumeration is impossible.
 *   3. Its `total` is a search-result estimate, not an inventory count.
 *
 * Why GetSellerList rather than GetMyeBaySelling. Both were probed against this
 * seller's live store. GetMyeBaySelling/ActiveList returns a thin item:
 *
 *     BuyItNowPrice, ItemID, ListingDetails, ListingDuration, ListingType,
 *     Quantity, SellingStatus, ShippingDetails, TimeLeft, Title,
 *     QuantityAvailable, PictureDetails, ClassifiedAdPayPerLeadFee,
 *     SellerProfiles
 *
 * No PrimaryCategory at all — which silently emptied every category filter.
 * GetSellerList returns PrimaryCategory, SecondaryCategory, ConditionDisplayName
 * and an explicit WatchCount, and reported the same 376 total. So GetSellerList
 * is primary and GetMyeBaySelling is the fallback.
 *
 * The window: GetSellerList caps every time range at 120 days, and these are GTC
 * listings started well over 120 days ago, so a StartTime filter finds nothing.
 * They auto-renew monthly, so their END times land in the near future and an
 * EndTime window catches them. That window is the one real fragility here — a
 * listing ending beyond it would be missed, and GetSellerList's own total would
 * agree with itself and hide the gap. So the count is cross-checked against
 * GetMyeBaySelling's unwindowed active total, which cannot miss for that reason.
 *
 * On watch counts: GetSellerList sends WatchCount explicitly, including 0.
 * GetMyeBaySelling omits the field entirely for zero-watcher items. So "absent"
 * is ambiguous on the fallback path, and it is resolved at the result-set level:
 * if at least one item carries WatchCount, the response has watch data and
 * absent means zero; if none do, every count is null.
 *
 * null is load-bearing. Defaulting an unknown watch count to 0 is what made the
 * previous implementation look like it was reporting real data while reporting
 * nothing at all.
 */

import { tradingCall } from "./trading.js";

/* ------------------------------------------------------------------ */
/* XML shape helpers                                                   */
/* ------------------------------------------------------------------ */

/** fast-xml-parser collapses a single repeated element to a bare object. */
function asArray<T>(v: T | T[] | undefined | null): T[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

/** A tag carrying attributes parses to { "#text": value, "@_attr": ... }. */
function text(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "object") {
    const t = (v as Record<string, unknown>)["#text"];
    return t === undefined || t === null ? "" : String(t);
  }
  return String(v);
}

function numberOf(v: unknown): number {
  const n = Number(text(v));
  return Number.isFinite(n) ? n : 0;
}

function attr(v: unknown, name: string): string {
  if (v && typeof v === "object") {
    const a = (v as Record<string, unknown>)[`@_${name}`];
    if (a !== undefined && a !== null) return String(a);
  }
  return "";
}

function isoDay(v: unknown): string {
  const s = text(v);
  if (!s) return "";
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ */
/* Public shape                                                        */
/* ------------------------------------------------------------------ */

export interface OwnListing {
  item_id: string;
  title: string;
  price: number;
  currency: string;
  /** Total quantity on the listing. */
  quantity: number;
  /** Remaining quantity. Multi-quantity listings make these differ. */
  quantity_available: number;
  quantity_sold: number;
  /** null means "eBay did not supply watch data", NEVER "zero watchers". */
  watch_count: number | null;
  condition: string;
  listed_date: string;
  end_date: string;
  days_listed: number;
  category_id: string;
  category: string;
  category_secondary: string;
  listing_type: string;
  url: string;
}

export interface OwnListingsResult {
  listings: OwnListing[];
  /** What eBay says the total is (PaginationResult.TotalNumberOfEntries). */
  total_reported: number;
  /** Distinct ItemIDs we actually assembled. */
  distinct_returned: number;
  /** False when any count disagrees — the caller must not present a partial list as whole. */
  complete: boolean;
  source: "GetSellerList" | "GetMyeBaySelling";
  watch_counts_available: boolean;
  category_data_available: boolean;
  warnings: string[];
}

/* ------------------------------------------------------------------ */
/* Item mapping                                                        */
/* ------------------------------------------------------------------ */

const WATCH_ABSENT = Symbol("watch-absent");

interface RawMapped extends Omit<OwnListing, "watch_count"> {
  _watch: number | typeof WATCH_ABSENT;
}

function mapItem(raw: Record<string, unknown>): RawMapped {
  const selling = (raw.SellingStatus ?? {}) as Record<string, unknown>;
  const details = (raw.ListingDetails ?? {}) as Record<string, unknown>;
  const cat = (raw.PrimaryCategory ?? {}) as Record<string, unknown>;
  const cat2 = (raw.SecondaryCategory ?? {}) as Record<string, unknown>;

  const priceNode = selling.CurrentPrice ?? raw.StartPrice ?? raw.BuyItNowPrice;

  const start = isoDay(details.StartTime);
  const days = start
    ? Math.max(0, Math.floor((Date.now() - new Date(start).getTime()) / 86_400_000))
    : 0;

  // WatchCount can sit on the item or, in some responses, on SellingStatus.
  const rawWatch = raw.WatchCount ?? selling.WatchCount;

  const qty = numberOf(raw.Quantity);
  const avail =
    raw.QuantityAvailable !== undefined
      ? numberOf(raw.QuantityAvailable)
      : Math.max(0, qty - numberOf(selling.QuantitySold));

  return {
    item_id: text(raw.ItemID),
    title: text(raw.Title),
    price: numberOf(priceNode),
    currency: attr(priceNode, "currencyID") || "USD",
    quantity: qty,
    quantity_available: avail,
    quantity_sold: numberOf(selling.QuantitySold),
    condition: text(raw.ConditionDisplayName),
    listed_date: start,
    end_date: isoDay(details.EndTime),
    days_listed: days,
    category_id: text(cat.CategoryID),
    category: text(cat.CategoryName),
    category_secondary: text(cat2.CategoryName),
    listing_type: text(raw.ListingType),
    url: text(details.ViewItemURL),
    _watch: rawWatch === undefined || rawWatch === null ? WATCH_ABSENT : numberOf(rawWatch),
  };
}

/**
 * Resolve the set-level watch ambiguity described in the module header, then
 * drop the sentinel.
 */
function settleWatchCounts(rows: RawMapped[]): {
  listings: OwnListing[];
  available: boolean;
} {
  const available = rows.some((r) => r._watch !== WATCH_ABSENT);
  const listings = rows.map(({ _watch, ...rest }) => ({
    ...rest,
    watch_count: available ? (_watch === WATCH_ABSENT ? 0 : _watch) : null,
  }));
  return { listings, available };
}

/* ------------------------------------------------------------------ */
/* Paging                                                              */
/* ------------------------------------------------------------------ */

const ENTRIES_PER_PAGE = 200;
/** Refuse to spin forever if eBay's page math disagrees with itself. */
const MAX_PAGES = 60;
/** GetSellerList caps a time range at 120 days; stay clear of the boundary. */
const END_WINDOW_DAYS = 118;

interface PageHarvest {
  rows: RawMapped[];
  totalEntries: number;
  totalPages: number;
}

function readPagination(node: Record<string, unknown> | undefined): {
  totalEntries: number;
  totalPages: number;
} {
  const p = (node?.PaginationResult ?? {}) as Record<string, unknown>;
  return {
    totalEntries: numberOf(p.TotalNumberOfEntries),
    totalPages: numberOf(p.TotalNumberOfPages),
  };
}

const stamp = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, ".000Z");

/**
 * @param detail "fine" uses GranularityLevel=Fine, which omits the per-item
 *               Description — 376 descriptions is a large, slow payload we do
 *               not use. "all" falls back to DetailLevel=ReturnAll if Fine
 *               turns out not to carry the category fields.
 */
async function harvestSellerList(page: number, detail: "fine" | "all"): Promise<PageHarvest> {
  const from = new Date();
  const to = new Date(Date.now() + END_WINDOW_DAYS * 86_400_000);

  const xml =
    `<EndTimeFrom>${stamp(from)}</EndTimeFrom>\n` +
    `<EndTimeTo>${stamp(to)}</EndTimeTo>\n` +
    `<IncludeWatchCount>true</IncludeWatchCount>\n` +
    (detail === "fine"
      ? `<GranularityLevel>Fine</GranularityLevel>\n`
      : `<DetailLevel>ReturnAll</DetailLevel>\n`) +
    `<Pagination>\n` +
    `  <EntriesPerPage>${ENTRIES_PER_PAGE}</EntriesPerPage>\n` +
    `  <PageNumber>${page}</PageNumber>\n` +
    `</Pagination>`;

  const res = await tradingCall<Record<string, unknown>>("GetSellerList", xml);
  const itemArray = (res.ItemArray ?? {}) as Record<string, unknown>;
  const rows = asArray(itemArray.Item as Record<string, unknown> | Record<string, unknown>[])
    .map(mapItem);

  return { rows, ...readPagination(res) };
}

async function harvestMyeBaySelling(page: number): Promise<PageHarvest> {
  const xml =
    `<ActiveList>\n` +
    `  <Include>true</Include>\n` +
    `  <Pagination>\n` +
    `    <EntriesPerPage>${ENTRIES_PER_PAGE}</EntriesPerPage>\n` +
    `    <PageNumber>${page}</PageNumber>\n` +
    `  </Pagination>\n` +
    `</ActiveList>\n` +
    `<SoldList><Include>false</Include></SoldList>\n` +
    `<UnsoldList><Include>false</Include></UnsoldList>\n` +
    `<ScheduledList><Include>false</Include></ScheduledList>\n` +
    `<DetailLevel>ReturnAll</DetailLevel>`;

  const res = await tradingCall<Record<string, unknown>>("GetMyeBaySelling", xml);
  const active = (res.ActiveList ?? {}) as Record<string, unknown>;
  const itemArray = (active.ItemArray ?? {}) as Record<string, unknown>;
  const rows = asArray(itemArray.Item as Record<string, unknown> | Record<string, unknown>[])
    .map(mapItem);

  return { rows, ...readPagination(active) };
}

/**
 * The unwindowed count of active listings. GetMyeBaySelling/ActiveList has no
 * date filter, so this is the number GetSellerList's windowed total must match.
 * One cheap call; returns null rather than throwing, since it is a cross-check
 * and must never be the reason the enumeration fails.
 */
async function activeTotalUnwindowed(): Promise<number | null> {
  try {
    const res = await tradingCall<Record<string, unknown>>(
      "GetMyeBaySelling",
      `<ActiveList><Include>true</Include>` +
        `<Pagination><EntriesPerPage>1</EntriesPerPage><PageNumber>1</PageNumber></Pagination>` +
        `</ActiveList>` +
        `<SoldList><Include>false</Include></SoldList>` +
        `<UnsoldList><Include>false</Include></UnsoldList>` +
        `<ScheduledList><Include>false</Include></ScheduledList>`
    );
    const active = (res.ActiveList ?? {}) as Record<string, unknown>;
    const n = readPagination(active).totalEntries;
    return n > 0 ? n : null;
  } catch {
    return null;
  }
}

async function enumerate(
  harvest: (page: number) => Promise<PageHarvest>,
  source: OwnListingsResult["source"]
): Promise<OwnListingsResult> {
  const warnings: string[] = [];
  const byId = new Map<string, RawMapped>();
  let totalReported = 0;
  let duplicates = 0;

  let page = 1;
  let totalPages = 1;

  while (page <= totalPages && page <= MAX_PAGES) {
    const { rows, totalEntries, totalPages: tp } = await harvest(page);

    if (page === 1) {
      totalReported = totalEntries;
      totalPages = tp > 0 ? tp : rows.length === ENTRIES_PER_PAGE ? MAX_PAGES : 1;
    }

    for (const row of rows) {
      if (!row.item_id) continue;
      if (byId.has(row.item_id)) duplicates++;
      else byId.set(row.item_id, row);
    }

    // eBay reported a page count but handed back nothing — stop rather than loop.
    if (rows.length === 0) break;
    page++;
  }

  if (page > MAX_PAGES) {
    warnings.push(`Stopped at the ${MAX_PAGES}-page safety limit. The enumeration is incomplete.`);
  }
  if (duplicates > 0) {
    warnings.push(`${duplicates} duplicate ItemID(s) across pages were collapsed.`);
  }

  const { listings, available } = settleWatchCounts([...byId.values()]);
  listings.sort((a, b) => a.item_id.localeCompare(b.item_id));

  const complete = totalReported > 0 && listings.length === totalReported;
  if (totalReported > 0 && !complete) {
    warnings.push(
      `eBay reports ${totalReported} listings but ${listings.length} distinct items were assembled. ` +
        `This enumeration is INCOMPLETE — do not treat counts derived from it as the whole store.`
    );
  }
  if (!available) {
    warnings.push(
      `${source} returned no WatchCount on any item, so watch counts are reported as null (unknown) rather than 0.`
    );
  }

  return {
    listings,
    total_reported: totalReported || listings.length,
    distinct_returned: listings.length,
    complete,
    source,
    watch_counts_available: available,
    category_data_available: listings.some((l) => l.category_id !== ""),
    warnings,
  };
}

/** GetSellerList at Fine granularity, retried at ReturnAll if categories are missing. */
async function enumerateSellerList(): Promise<OwnListingsResult> {
  const fine = await enumerate((p) => harvestSellerList(p, "fine"), "GetSellerList");
  if (fine.distinct_returned === 0 || fine.category_data_available) return fine;

  const all = await enumerate((p) => harvestSellerList(p, "all"), "GetSellerList");
  all.warnings.unshift(
    "GranularityLevel=Fine carried no category data; re-fetched with DetailLevel=ReturnAll."
  );
  return all;
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

let cache: { at: number; value: OwnListingsResult } | null = null;
const CACHE_TTL_MS = 120_000;

export async function fetchAllOwnListings(
  opts: { force?: boolean } = {}
): Promise<OwnListingsResult> {
  if (!opts.force && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;

  let result: OwnListingsResult;

  try {
    result = await enumerateSellerList();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    result = await enumerate(harvestMyeBaySelling, "GetMyeBaySelling");
    result.warnings.unshift(`GetSellerList failed (${msg}); used GetMyeBaySelling instead.`);
  }

  if (result.distinct_returned === 0 && result.source === "GetSellerList") {
    try {
      const alt = await enumerate(harvestMyeBaySelling, "GetMyeBaySelling");
      if (alt.distinct_returned > 0) {
        alt.warnings.unshift("GetSellerList returned no items; used GetMyeBaySelling instead.");
        result = alt;
      }
    } catch {
      /* keep the empty GetSellerList result and its warnings */
    }
  }

  // The EndTime window is the one way this enumeration can miss listings while
  // looking self-consistent. Check it against a total that has no window.
  if (result.source === "GetSellerList" && result.distinct_returned > 0) {
    const unwindowed = await activeTotalUnwindowed();
    if (unwindowed !== null && unwindowed !== result.distinct_returned) {
      result.complete = false;
      result.warnings.push(
        `Cross-check mismatch: eBay reports ${unwindowed} active listings overall, but the ` +
          `${END_WINDOW_DAYS}-day end-time window assembled ${result.distinct_returned}. ` +
          `${unwindowed - result.distinct_returned} listing(s) end outside the window and are missing.`
      );
    }
  }

  cache = { at: Date.now(), value: result };
  return result;
}

/** Drop the cache — used by tools that just changed listings. */
export function invalidateOwnListingsCache(): void {
  cache = null;
}

/**
 * Internals exposed for tests only. The XML shape handling is the part most
 * likely to break silently against a real eBay response, so it is testable
 * without credentials.
 */
export const __test = { asArray, text, numberOf, attr, mapItem, settleWatchCounts, WATCH_ABSENT };
