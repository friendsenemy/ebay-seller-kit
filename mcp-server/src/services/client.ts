/**
 * Single HTTP client for every eBay REST call. Centralizes host selection,
 * token type, marketplace headers, timeouts, and error translation.
 */

import { HOSTS, MARKETPLACE_ID, REQUEST_TIMEOUT_MS } from "../constants.js";
import { getAppToken, getUserToken, AuthError } from "./auth.js";
import type { EbayErrorEnvelope } from "../types.js";

export type TokenKind = "user" | "app";
export type HostKind = "api" | "apiz";

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  /** Query params. Arrays are joined with commas. Undefined/null values are dropped. */
  query?: Record<string, string | number | boolean | string[] | undefined | null>;
  /**
   * Filter criteria. Two different concatenation styles exist across eBay's APIs:
   *   "comma"  — one filter param, criteria joined by commas (Fulfillment, Browse, Analytics)
   *   "repeat" — filter param repeated once per criterion (Finances)
   */
  filters?: string[];
  filterStyle?: "comma" | "repeat";
  body?: unknown;
  token?: TokenKind;
  host?: HostKind;
  /** Some endpoints require X-EBAY-C-MARKETPLACE-ID; on others it is harmless. */
  marketplaceHeader?: boolean;
  /** Inventory API writes require Content-Language in addition to Content-Type. */
  contentLanguage?: boolean;
  extraHeaders?: Record<string, string>;
}

export class EbayApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly errors: EbayErrorEnvelope["errors"] = []
  ) {
    super(message);
    this.name = "EbayApiError";
  }
}

function buildUrl(host: HostKind, path: string, opts: RequestOptions): string {
  const url = new URL(path, HOSTS[host]);

  for (const [key, raw] of Object.entries(opts.query ?? {})) {
    if (raw === undefined || raw === null || raw === "") continue;
    url.searchParams.append(key, Array.isArray(raw) ? raw.join(",") : String(raw));
  }

  const filters = (opts.filters ?? []).filter(Boolean);
  if (filters.length > 0) {
    if (opts.filterStyle === "repeat") {
      for (const f of filters) url.searchParams.append("filter", f);
    } else {
      url.searchParams.append("filter", filters.join(","));
    }
  }

  return url.toString();
}

/** Turn eBay's error envelope into a message an agent can act on. */
function describeErrors(status: number, envelope: EbayErrorEnvelope, path: string): string {
  const parts = (envelope.errors ?? []).map((e) => {
    const bits = [e.message ?? "Unspecified error"];
    if (e.longMessage && e.longMessage !== e.message) bits.push(e.longMessage);
    if (e.errorId) bits.push(`(errorId ${e.errorId}${e.domain ? `, ${e.domain}` : ""})`);
    return bits.join(" ");
  });

  const detail = parts.length > 0 ? parts.join(" | ") : `HTTP ${status}`;

  switch (status) {
    case 400:
      return `Bad request to ${path}: ${detail}. Check the filter syntax — eBay is strict about bracket/brace forms and date formats.`;
    case 401:
      return `Not authorized for ${path}: ${detail}. The access token was rejected. If this persists, the refresh token may have expired — re-run \`npm run setup\`.`;
    case 403:
      return (
        `Forbidden at ${path}: ${detail}. This usually means your token is missing the required OAuth scope, ` +
        `or the API is a Limited Release your keyset is not approved for. Buy Marketplace Insights (sold data) ` +
        `is limited-release and is not available to individual sellers.`
      );
    case 404:
      return `Not found at ${path}: ${detail}. Verify the ID exists and belongs to your account.`;
    case 409:
      return `Conflict at ${path}: ${detail}. The resource changed since you read it — re-read and retry.`;
    case 429:
      return (
        `Rate limit exceeded at ${path}: ${detail}. Daily call limits are per application. ` +
        `The Sell Analytics traffic report is capped at 100 calls/day — far tighter than every other API. ` +
        `Batch listing IDs into fewer calls, or apply for eBay's free Application Growth Check.`
      );
    case 500:
    case 502:
    case 503:
      return `eBay server error at ${path} (HTTP ${status}): ${detail}. This is on eBay's side; retry shortly.`;
    default:
      return `Request to ${path} failed with HTTP ${status}: ${detail}`;
  }
}

export async function ebayRequest<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const host = opts.host ?? "api";
  const tokenKind = opts.token ?? "user";
  const method = opts.method ?? "GET";

  let accessToken: string;
  try {
    accessToken = tokenKind === "app" ? await getAppToken() : await getUserToken();
  } catch (err) {
    if (err instanceof AuthError) throw err;
    throw new AuthError(`Could not obtain an access token: ${err instanceof Error ? err.message : String(err)}`);
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    ...(opts.extraHeaders ?? {}),
  };

  if (opts.marketplaceHeader !== false) {
    headers["X-EBAY-C-MARKETPLACE-ID"] = MARKETPLACE_ID;
  }
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    if (opts.contentLanguage) headers["Content-Language"] = "en-US";
  }

  const url = buildUrl(host, path, opts);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof Error && err.name === "AbortError") {
      throw new EbayApiError(`Request to ${path} timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`, 0);
    }
    throw new EbayApiError(
      `Network error calling ${path}: ${err instanceof Error ? err.message : String(err)}`,
      0
    );
  } finally {
    clearTimeout(timer);
  }

  const raw = await res.text();

  if (!res.ok) {
    let envelope: EbayErrorEnvelope = {};
    try {
      envelope = JSON.parse(raw) as EbayErrorEnvelope;
    } catch {
      envelope = { errors: [{ message: raw.slice(0, 500) }] };
    }
    throw new EbayApiError(describeErrors(res.status, envelope, path), res.status, envelope.errors);
  }

  // 204 No Content and empty 200s are valid for some write endpoints.
  if (!raw.trim()) return {} as T;

  try {
    return JSON.parse(raw) as T;
  } catch {
    // A few endpoints (ad reports) return TSV rather than JSON.
    return raw as unknown as T;
  }
}

/** Convenience wrapper for public-data endpoints that use an application token. */
export function publicRequest<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  return ebayRequest<T>(path, { ...opts, token: "app" });
}
