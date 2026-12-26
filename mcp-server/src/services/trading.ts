/**
 * Legacy Trading API client (XML over HTTP).
 *
 * Why this exists: listings created through eBay's own website — which is how
 * essentially every established seller's inventory was built — are invisible to
 * the modern Sell Inventory API and cannot be revised through it. eBay's spec
 * is explicit that the two worlds do not mix: "any eBay listing created using
 * the Inventory API cannot be revised or relisted using the Trading API calls."
 * So editing an existing storefront means speaking XML.
 *
 * Auth: OAuth tokens work here, but they go in X-EBAY-API-IAF-TOKEN rather than
 * an Authorization header, and when you use that header you MUST omit the
 * <RequesterCredentials> block from the body.
 */

import { XMLParser } from "fast-xml-parser";
import {
  TRADING_COMPATIBILITY_LEVEL,
  TRADING_ENDPOINT,
  TRADING_SITE_ID,
  REQUEST_TIMEOUT_MS,
} from "../constants.js";
import { getUserToken } from "./auth.js";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: true,
  trimValues: true,
});

export class TradingApiError extends Error {
  constructor(
    message: string,
    public readonly errors: Array<{ code?: string; shortMessage?: string; longMessage?: string }> = []
  ) {
    super(message);
    this.name = "TradingApiError";
  }
}

/** Escape a value for safe inclusion in XML text content. */
export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

interface TradingResponse {
  Ack?: string;
  Errors?: unknown;
  [key: string]: unknown;
}

function collectErrors(payload: TradingResponse): Array<{
  code?: string;
  shortMessage?: string;
  longMessage?: string;
  severity?: string;
}> {
  const raw = payload.Errors;
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((e) => {
    const obj = e as Record<string, unknown>;
    return {
      code: obj.ErrorCode !== undefined ? String(obj.ErrorCode) : undefined,
      shortMessage: obj.ShortMessage !== undefined ? String(obj.ShortMessage) : undefined,
      longMessage: obj.LongMessage !== undefined ? String(obj.LongMessage) : undefined,
      severity: obj.SeverityCode !== undefined ? String(obj.SeverityCode) : undefined,
    };
  });
}

/**
 * Make a Trading API call.
 *
 * @param callName  e.g. "ReviseFixedPriceItem"
 * @param innerXml  the body contents, without the outer <XxxRequest> wrapper
 */
export async function tradingCall<T = Record<string, unknown>>(
  callName: string,
  innerXml: string
): Promise<T & { _warnings: Array<{ code?: string; shortMessage?: string; longMessage?: string }> }> {
  const token = await getUserToken();

  const body =
    `<?xml version="1.0" encoding="utf-8"?>\n` +
    `<${callName}Request xmlns="urn:ebay:apis:eBLBaseComponents">\n` +
    `<ErrorLanguage>en_US</ErrorLanguage>\n<WarningLevel>High</WarningLevel>\n` +
    innerXml +
    `\n</${callName}Request>`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(TRADING_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "text/xml",
        "X-EBAY-API-CALL-NAME": callName,
        "X-EBAY-API-SITEID": TRADING_SITE_ID,
        "X-EBAY-API-COMPATIBILITY-LEVEL": TRADING_COMPATIBILITY_LEVEL,
        // OAuth token goes here, NOT in an Authorization header. When this header
        // is present, <RequesterCredentials> must be absent from the body.
        "X-EBAY-API-IAF-TOKEN": token,
      },
      body,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof Error && err.name === "AbortError") {
      throw new TradingApiError(`Trading API call ${callName} timed out.`);
    }
    throw new TradingApiError(
      `Network error calling Trading API ${callName}: ${err instanceof Error ? err.message : String(err)}`
    );
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();

  if (text.includes("Zero size object") || res.status === 503) {
    throw new TradingApiError(
      `eBay returned "Service Unavailable" for ${callName}. This response specifically indicates the call has been decommissioned rather than that eBay is down. Check eBay's API deprecation status page.`
    );
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parser.parse(text) as Record<string, unknown>;
  } catch {
    throw new TradingApiError(`Could not parse the Trading API response for ${callName}: ${text.slice(0, 400)}`);
  }

  const payload = (parsed[`${callName}Response`] ?? {}) as TradingResponse;
  const issues = collectErrors(payload);
  const ack = String(payload.Ack ?? "");

  if (ack === "Failure" || (!payload.Ack && issues.some((i) => i.severity === "Error"))) {
    const detail =
      issues
        .filter((i) => i.severity !== "Warning")
        .map((i) => `${i.longMessage || i.shortMessage || "Unknown error"}${i.code ? ` (code ${i.code})` : ""}`)
        .join(" | ") || `HTTP ${res.status}`;
    throw new TradingApiError(`Trading API ${callName} failed: ${detail}`, issues);
  }

  return {
    ...(payload as T),
    _warnings: issues.filter((i) => i.severity === "Warning"),
  };
}

/** Build an <ItemSpecifics> block from a plain name/value map. */
export function itemSpecificsXml(specifics: Record<string, string>): string {
  const entries = Object.entries(specifics).filter(([k, v]) => k && v);
  if (entries.length === 0) return "";
  const rows = entries
    .map(
      ([name, value]) =>
        `    <NameValueList><Name>${xmlEscape(name)}</Name><Value>${xmlEscape(value)}</Value></NameValueList>`
    )
    .join("\n");
  return `  <ItemSpecifics>\n${rows}\n  </ItemSpecifics>`;
}
