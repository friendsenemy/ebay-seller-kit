/**
 * Shared response shaping: money/date rendering, pagination envelopes,
 * character-limit truncation, and the standard MCP tool result wrapper.
 */

import { CHARACTER_LIMIT, ResponseFormat } from "../constants.js";
import type { EbayAmount } from "../types.js";

/** Index signature is required to satisfy the SDK's CallToolResult shape. */
export interface ToolResult {
  [key: string]: unknown;
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export function money(amount: EbayAmount | undefined | null): string {
  if (!amount?.value) return "—";
  const n = Number(amount.value);
  if (Number.isNaN(n)) return String(amount.value);
  const symbol = amount.currency === "USD" || !amount.currency ? "$" : `${amount.currency} `;
  return `${n < 0 ? "-" : ""}${symbol}${Math.abs(n).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function usd(n: number): string {
  return `${n < 0 ? "-$" : "$"}${Math.abs(n).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function num(amount: EbayAmount | undefined | null): number {
  const n = Number(amount?.value);
  return Number.isNaN(n) ? 0 : n;
}

export function shortDate(iso: string | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 10);
}

/** eBay date filters want a full ISO-8601 instant with milliseconds and Z. */
export function isoInstant(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, ".000Z");
}

export function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 86_400_000);
}

/** Analytics uses a bare YYYYMMDD form rather than ISO instants. */
export function compactDate(date: Date): string {
  return date.toISOString().slice(0, 10).replace(/-/g, "");
}

export interface PageMeta {
  total: number;
  count: number;
  offset: number;
  limit: number;
}

export function pagination(meta: PageMeta): Record<string, unknown> {
  const hasMore = meta.total > meta.offset + meta.count;
  return {
    total: meta.total,
    count: meta.count,
    offset: meta.offset,
    has_more: hasMore,
    ...(hasMore ? { next_offset: meta.offset + meta.count } : {}),
  };
}

export function paginationNote(meta: PageMeta): string {
  const hasMore = meta.total > meta.offset + meta.count;
  if (!hasMore) return "";
  return `\n_Showing ${meta.count} of ${meta.total}. Call again with offset=${
    meta.offset + meta.count
  } for the next page._`;
}

/**
 * Shrink an object until it serializes under the limit, by progressively
 * summarizing its largest array fields.
 *
 * Slicing serialized JSON is not an option: cutting mid-string produces output
 * the caller cannot parse, which turns a size problem into a hard failure. The
 * bulk is almost always one or two long arrays, so those get replaced with a
 * count and a sample while every scalar field survives intact.
 */
function shrinkForJson(obj: Record<string, unknown>, limit: number): Record<string, unknown> {
  // Measure exactly how the payload will be serialized on the way out. Measuring
  // compact JSON while emitting indented JSON silently under-counts by ~40% and
  // lets oversized responses through.
  const size = (o: unknown): number => JSON.stringify(o, null, 2)?.length ?? 0;

  let out: Record<string, unknown> = { ...obj };
  if (size(out) <= limit) return out;

  const arrayKeys = Object.entries(out)
    .filter(([, v]) => Array.isArray(v))
    .map(([k, v]) => [k, size(v)] as const)
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k);

  // First pass: sample the biggest arrays down rather than dropping them.
  for (const key of arrayKeys) {
    const arr = out[key] as unknown[];
    out = {
      ...out,
      [key]: arr.slice(0, 5),
      [`${key}_total`]: arr.length,
      [`${key}_truncated`]: arr.length > 5,
    };
    if (size(out) <= limit) return { ...out, truncated: true };
  }

  // Second pass: nested objects are the remaining bulk.
  for (const key of Object.keys(out)) {
    const v = out[key];
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[key] = "[omitted — response too large]";
      if (size(out) <= limit) return { ...out, truncated: true };
    }
  }

  // Last resort: keep only scalars.
  const scalars: Record<string, unknown> = { truncated: true };
  for (const [k, v] of Object.entries(out)) {
    if (v === null || ["string", "number", "boolean"].includes(typeof v)) scalars[k] = v;
  }
  return scalars;
}

/**
 * Build the tool result, honoring the requested format and keeping oversized
 * payloads from blowing out the agent's context.
 */
export function toolResult(
  format: ResponseFormat,
  markdown: string,
  structured: Record<string, unknown>
): ToolResult {
  if (format === ResponseFormat.JSON) {
    const full = JSON.stringify(structured, null, 2);
    if (full.length <= CHARACTER_LIMIT) {
      return { content: [{ type: "text", text: full }], structuredContent: structured };
    }
    // Shrink to something that is still valid, parseable JSON.
    const shrunk = shrinkForJson(structured, CHARACTER_LIMIT - 400);
    const note =
      "Response exceeded the size limit, so the largest arrays were sampled. Scalar fields are complete. " +
      "Narrow the request or use pagination for the full data.";
    const payload = { ...shrunk, truncation_note: note };
    return {
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  }

  let text = markdown;
  if (text.length > CHARACTER_LIMIT) {
    text =
      text.slice(0, CHARACTER_LIMIT) +
      `\n\n---\n**Response truncated at ${CHARACTER_LIMIT.toLocaleString()} characters.** ` +
      `Reduce \`limit\`, add filters, or page through with \`offset\` to see the rest.`;
    return {
      content: [{ type: "text", text }],
      structuredContent: shrinkForJson({ ...structured, truncated: true }, CHARACTER_LIMIT),
    };
  }

  return { content: [{ type: "text", text }], structuredContent: structured };
}

export function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

/** Wrap a tool handler so no thrown error escapes as a protocol-level failure. */
export function guard<TArgs>(
  handler: (args: TArgs) => Promise<ToolResult>
): (args: TArgs) => Promise<ToolResult> {
  return async (args: TArgs) => {
    try {
      return await handler(args);
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  };
}

export function mdTable(headers: string[], rows: Array<Array<string | number>>): string {
  if (rows.length === 0) return "_No rows._";
  const head = `| ${headers.join(" | ")} |`;
  const sep = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((r) => `| ${r.map((c) => String(c).replace(/\|/g, "\\|")).join(" | ")} |`);
  return [head, sep, ...body].join("\n");
}
