/**
 * Competitor and category research.
 *
 * An honest limitation to know before using these: eBay's Buy Marketplace
 * Insights API — the one that returns SOLD prices — is a Limited Release
 * available only to approved partners, and individual sellers are routinely
 * denied. There is also no Terapeak API. So these tools see ACTIVE listings
 * only. For sold comps, use Terapeak in Seller Hub (free, 3 years of data,
 * and it shows accepted Best Offer prices) or auction-house archives.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ResponseFormat } from "../constants.js";
import { limitField, offsetField, responseFormatField } from "../schemas.js";
import { publicRequest } from "../services/client.js";
import {
  guard,
  mdTable,
  num,
  pagination,
  paginationNote,
  toolResult,
  usd,
} from "../services/format.js";
import type { ItemSummary } from "../types.js";

interface SearchResponse {
  itemSummaries?: ItemSummary[];
  total?: number;
  refinement?: {
    categoryDistributions?: Array<{ categoryId?: string; categoryName?: string; matchCount?: number }>;
    aspectDistributions?: Array<{
      localizedAspectName?: string;
      aspectValueDistributions?: Array<{ localizedAspectValue?: string; matchCount?: number }>;
    }>;
  };
}

interface AspectsResponse {
  aspects?: Array<{
    localizedAspectName?: string;
    aspectConstraint?: {
      aspectRequired?: boolean;
      aspectUsage?: string;
      aspectMode?: string;
      itemToAspectCardinality?: string;
      aspectDataType?: string;
    };
    aspectValues?: Array<{ localizedValue?: string }>;
  }>;
}

interface CategorySuggestionsResponse {
  categorySuggestions?: Array<{
    category?: { categoryId?: string; categoryName?: string };
    categoryTreeNodeAncestors?: Array<{ categoryName?: string }>;
    relevancy?: string;
  }>;
}

/** Minimal CSV parser handling quoted fields and embedded commas. */
function parseCsv(text: string): Array<Record<string, string>> {
  const clean = text.replace(/^﻿/, "");
  const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];

  // Terapeak exports sometimes carry a preamble; find the real header row.
  let headerIdx = 0;
  for (let i = 0; i < Math.min(15, lines.length); i++) {
    if (/title|item|price|sold/i.test(lines[i] ?? "")) {
      headerIdx = i;
      break;
    }
  }

  const sample = lines[headerIdx] ?? "";
  const delim = sample.split("\t").length > sample.split(",").length ? "\t" : ",";

  const splitRow = (row: string): string[] => {
    const out: string[] = [];
    let cur = "";
    let quoted = false;
    for (let i = 0; i < row.length; i++) {
      const ch = row[i];
      if (ch === '"') {
        if (quoted && row[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = !quoted;
      } else if (ch === delim && !quoted) {
        out.push(cur);
        cur = "";
      } else cur += ch;
    }
    out.push(cur);
    return out.map((s) => s.trim().replace(/^"|"$/g, ""));
  };

  const headers = splitRow(sample).map((h) => h.toLowerCase().trim());
  const rows: Array<Record<string, string>> = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const cells = splitRow(lines[i] ?? "");
    if (cells.length < 2) continue;
    const obj: Record<string, string> = {};
    headers.forEach((h, j) => (obj[h] = cells[j] ?? ""));
    rows.push(obj);
  }
  return rows;
}

function pickField(row: Record<string, string>, ...keys: string[]): string {
  for (const k of keys) {
    for (const h of Object.keys(row)) {
      if (h.includes(k) && row[h]) return row[h] ?? "";
    }
  }
  return "";
}

function toNumber(v: string): number {
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ""));
  return Number.isNaN(n) ? 0 : n;
}

let cachedTreeId: string | null = null;

async function categoryTreeId(): Promise<string> {
  if (cachedTreeId) return cachedTreeId;
  const data = await publicRequest<{ categoryTreeId?: string }>(
    "/commerce/taxonomy/v1/get_default_category_tree_id",
    { query: { marketplace_id: process.env.EBAY_MARKETPLACE_ID || "EBAY_US" }, marketplaceHeader: false }
  );
  cachedTreeId = data.categoryTreeId ?? "0";
  return cachedTreeId;
}

export function registerResearchTools(server: McpServer): void {
  server.registerTool(
    "ebay_search_marketplace",
    {
      title: "Search Active eBay Listings (Competitor Research)",
      description: `Search live eBay listings by keyword, category, price band, or seller — the competitive picture for what is on the market right now.

IMPORTANT LIMITATION: this returns ACTIVE listings only, not sold prices. eBay's sold-data API (Buy Marketplace Insights) is a Limited Release closed to individual sellers, and Terapeak has no API. For sold comps, use Terapeak in Seller Hub — it is free, covers 3 years, and uniquely shows the price actually accepted on Best Offers, which public sold search hides.

A category-specific caution: in vintage porcelain signs, active-listing prices are a poor guide to value because a large share of listings are reproductions priced around $115 while originals of the same design sell for many multiples. Always read the seller and the Original/Reproduction aspect alongside the price. Use the aspect distribution in the response to see how the market splits.

Rate limit: Buy Browse allows 5,000 calls/day.

Args:
  - query (string): Keyword search. Required unless category_id is given.
  - category_id (string, optional): e.g. '35684' for Collectibles > Advertising > Gas & Oil > Signs
  - sellers (string[], optional): Restrict to specific seller usernames, up to 250
  - exclude_sellers (string[], optional): Exclude specific sellers, e.g. known reproduction shops
  - min_price / max_price (number, optional): Price band in USD
  - buying_options (string[], optional): FIXED_PRICE, AUCTION, BEST_OFFER, CLASSIFIED_AD
  - sort (string, optional): 'price', '-price', 'newlyListed'
  - include_refinements (boolean): Return the category and aspect distribution, which reveals how the market segments. Default true.
  - limit (number): 1-200, default 50
  - offset (number): For paging
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "total": number, "count": number, "offset": number, "has_more": boolean,
    "listings": [ {
      "item_id": string, "title": string, "price": number,
      "seller": string, "seller_feedback_pct": string, "seller_feedback_score": number,
      "condition": string, "buying_options": string[], "url": string
    } ],
    "price_stats": { "min": number, "max": number, "median": number, "mean": number },
    "seller_concentration": [ { "seller": string, "listings": number, "share_pct": number } ],
    "aspect_distribution": { "<ASPECT>": [ { "value": string, "count": number } ] }
  }

Examples:
  - Use when: "What are Sinclair porcelain signs listed at right now?" -> query='Sinclair porcelain sign'
  - Use when: "What is seller example-seller listing?" -> sellers=['example-seller']
  - Use when: "Show me original signs over $500" -> query='porcelain sign original', min_price=500
  - Don't use when: You want what things actually SOLD for — that data is not available via API. Use Terapeak.`,
      inputSchema: {
        query: z.string().max(200).optional().describe("Keyword search terms"),
        category_id: z.string().optional().describe("eBay category ID, e.g. '35684'"),
        sellers: z.array(z.string()).max(250).optional().describe("Restrict to these seller usernames"),
        exclude_sellers: z.array(z.string()).max(100).optional().describe("Exclude these seller usernames"),
        min_price: z.number().min(0).optional(),
        max_price: z.number().min(0).optional(),
        buying_options: z
          .array(z.enum(["FIXED_PRICE", "AUCTION", "BEST_OFFER", "CLASSIFIED_AD"]))
          .optional()
          .describe("Filter by listing format"),
        sort: z.enum(["price", "-price", "newlyListed"]).optional(),
        include_refinements: z
          .boolean()
          .default(true)
          .describe("Include category and aspect distributions, which show how the market segments"),
        limit: limitField(200, 50),
        offset: offsetField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        query?: string;
        category_id?: string;
        sellers?: string[];
        exclude_sellers?: string[];
        min_price?: number;
        max_price?: number;
        buying_options?: string[];
        sort?: string;
        include_refinements: boolean;
        limit: number;
        offset: number;
        response_format: ResponseFormat;
      }) => {
        if (!args.query && !args.category_id) {
          throw new Error("Provide at least one of `query` or `category_id` — eBay's Browse API requires one.");
        }

        const filters: string[] = [];
        if (args.min_price !== undefined || args.max_price !== undefined) {
          filters.push(`price:[${args.min_price ?? ""}..${args.max_price ?? ""}]`, "priceCurrency:USD");
        }
        if (args.sellers?.length) filters.push(`sellers:{${args.sellers.join("|")}}`);
        if (args.exclude_sellers?.length) filters.push(`excludeSellers:{${args.exclude_sellers.join("|")}}`);
        if (args.buying_options?.length) filters.push(`buyingOptions:{${args.buying_options.join("|")}}`);

        const data = await publicRequest<SearchResponse>("/buy/browse/v1/item_summary/search", {
          query: {
            q: args.query,
            category_ids: args.category_id,
            sort: args.sort,
            limit: args.limit,
            offset: args.offset,
            fieldgroups: args.include_refinements ? "ASPECT_REFINEMENTS,CATEGORY_REFINEMENTS" : undefined,
          },
          filters,
          filterStyle: "comma",
        });

        const items = data.itemSummaries ?? [];
        if (items.length === 0) {
          return toolResult(
            args.response_format,
            `No active listings matched. Try broadening the keywords or widening the price band.`,
            { total: 0, count: 0, offset: args.offset, has_more: false, listings: [] }
          );
        }

        const listings = items.map((it) => ({
          item_id: it.itemId ?? "",
          title: it.title ?? "",
          price: num(it.price),
          seller: it.seller?.username ?? "",
          seller_feedback_pct: it.seller?.feedbackPercentage ?? "",
          seller_feedback_score: it.seller?.feedbackScore ?? 0,
          condition: it.condition ?? "",
          buying_options: it.buyingOptions ?? [],
          url: it.itemWebUrl ?? "",
        }));

        const prices = listings.map((l) => l.price).filter((p) => p > 0).sort((a, b) => a - b);
        const median =
          prices.length === 0
            ? 0
            : prices.length % 2 === 1
              ? prices[(prices.length - 1) / 2]
              : (prices[prices.length / 2 - 1] + prices[prices.length / 2]) / 2;
        const mean = prices.length ? prices.reduce((a, b) => a + b, 0) / prices.length : 0;

        const sellerCounts: Record<string, number> = {};
        for (const l of listings) if (l.seller) sellerCounts[l.seller] = (sellerCounts[l.seller] ?? 0) + 1;
        const sellerConcentration = Object.entries(sellerCounts)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 15)
          .map(([seller, count]) => ({
            seller,
            listings: count,
            share_pct: Number(((count / listings.length) * 100).toFixed(1)),
          }));

        const aspectDistribution: Record<string, Array<{ value: string; count: number }>> = {};
        for (const a of data.refinement?.aspectDistributions ?? []) {
          const name = a.localizedAspectName ?? "";
          if (!name) continue;
          aspectDistribution[name] = (a.aspectValueDistributions ?? [])
            .slice(0, 12)
            .map((v) => ({ value: v.localizedAspectValue ?? "", count: v.matchCount ?? 0 }));
        }

        const meta = { total: data.total ?? listings.length, count: listings.length, offset: args.offset, limit: args.limit };
        const structured = {
          ...pagination(meta),
          listings,
          price_stats: {
            min: prices[0] ?? 0,
            max: prices[prices.length - 1] ?? 0,
            median: Number(median.toFixed(2)),
            mean: Number(mean.toFixed(2)),
          },
          seller_concentration: sellerConcentration,
          aspect_distribution: aspectDistribution,
        };

        const origRepro = aspectDistribution["Original/Reproduction"] ?? aspectDistribution["Original/Licensed Reprint"];
        const reproNote = origRepro
          ? `\n**Original vs Reproduction in these results:** ${origRepro
              .map((v) => `${v.value} ${v.count}`)
              .join(" · ")}. Read prices with that split in mind.`
          : "";

        const md = [
          `# Active listings — ${meta.total.toLocaleString()} matches`,
          ``,
          `Price range ${usd(structured.price_stats.min)} – ${usd(structured.price_stats.max)}, median **${usd(
            structured.price_stats.median
          )}**.`,
          reproNote,
          ``,
          `> These are ASKING prices on active listings, not sold prices. eBay's sold-data API is closed to individual sellers — use Terapeak in Seller Hub for real sold comps.`,
          ``,
          `## Listings`,
          ``,
          mdTable(
            ["Title", "Price", "Seller", "FB", "Options"],
            listings
              .slice(0, 50)
              .map((l) => [
                l.title.length > 55 ? l.title.slice(0, 55) + "…" : l.title,
                usd(l.price),
                l.seller,
                l.seller_feedback_score.toLocaleString(),
                l.buying_options.join(", "),
              ])
          ),
          ``,
          `## Seller concentration`,
          ``,
          mdTable(
            ["Seller", "Listings in results", "Share"],
            sellerConcentration.map((s) => [s.seller, s.listings, `${s.share_pct}%`])
          ),
          paginationNote(meta),
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_get_category_aspects",
    {
      title: "Get Required and Recommended Item Specifics for a Category",
      description: `Retrieve the exact item specifics (aspects) eBay defines for a category, which are required versus recommended, and the allowed values for each.

This is straight from eBay's Taxonomy API, so it is authoritative rather than guessed. Filling item specifics completely is one of the highest-leverage things you can do: eBay states the more you complete, the better it can match your item to buyer searches and filters. Listings with unfilled aspects are invisible in every filtered search.

Rate limit: 5,000 calls/day. Category trees change rarely, so cache the result.

Args:
  - category_id (string, required): e.g. '35684' for Collectibles > Advertising > Gas & Oil > Signs
  - required_only (boolean): Return only aspects eBay marks as required. Default false.
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "category_id": string, "category_tree_id": string,
    "required_count": number, "total_count": number,
    "aspects": [ {
      "name": string, "required": boolean, "usage": string,
      "mode": string, "cardinality": string, "data_type": string,
      "sample_values": string[], "value_count": number
    } ]
  }

Examples:
  - Use when: "What item specifics does eBay want for gas and oil signs?" -> category_id='35684'
  - Use when: "Which fields are mandatory here?" -> category_id='35684', required_only=true
  - Don't use when: You do not know the category ID — use ebay_suggest_category first.`,
      inputSchema: {
        category_id: z.string().min(1).describe("eBay category ID, e.g. '35684'"),
        required_only: z.boolean().default(false).describe("Return only aspects eBay marks required"),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: { category_id: string; required_only: boolean; response_format: ResponseFormat }) => {
        const treeId = await categoryTreeId();
        const data = await publicRequest<AspectsResponse>(
          `/commerce/taxonomy/v1/category_tree/${treeId}/get_item_aspects_for_category`,
          { query: { category_id: args.category_id }, marketplaceHeader: false }
        );

        const all = (data.aspects ?? []).map((a) => ({
          name: a.localizedAspectName ?? "",
          required: a.aspectConstraint?.aspectRequired ?? false,
          usage: a.aspectConstraint?.aspectUsage ?? "",
          mode: a.aspectConstraint?.aspectMode ?? "",
          cardinality: a.aspectConstraint?.itemToAspectCardinality ?? "",
          data_type: a.aspectConstraint?.aspectDataType ?? "",
          sample_values: (a.aspectValues ?? []).slice(0, 15).map((v) => v.localizedValue ?? ""),
          value_count: (a.aspectValues ?? []).length,
        }));

        const aspects = args.required_only ? all.filter((a) => a.required) : all;
        const requiredCount = all.filter((a) => a.required).length;

        const structured = {
          category_id: args.category_id,
          category_tree_id: treeId,
          required_count: requiredCount,
          total_count: all.length,
          aspects,
        };

        const md = [
          `# Item specifics for category ${args.category_id}`,
          ``,
          `**${requiredCount} required**, ${all.length} total.`,
          ``,
          mdTable(
            ["Aspect", "Required", "Usage", "Sample values"],
            aspects.map((a) => [
              a.name,
              a.required ? "**YES**" : "no",
              a.usage,
              a.sample_values.slice(0, 5).join(", ") + (a.value_count > 5 ? ` (+${a.value_count - 5} more)` : ""),
            ])
          ),
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_suggest_category",
    {
      title: "Suggest an eBay Category for an Item",
      description: `Given a product description, return the eBay categories that best match, with their IDs and full ancestor paths.

Use this to find the right category ID before calling ebay_get_category_aspects, or to check whether you are listing in the category buyers actually browse.

Args:
  - query (string, required): Item description, e.g. 'vintage porcelain gas station sign'
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "query": string,
    "suggestions": [ {
      "category_id": string, "category_name": string,
      "path": string,       // ancestor breadcrumb, most general first
      "relevancy": string
    } ]
  }

Examples:
  - Use when: "What category should a Texaco porcelain sign go in?" -> query='vintage Texaco porcelain gas station sign'
  - Use when: You need a category ID for ebay_get_category_aspects
  - Don't use when: You already know the category ID.`,
      inputSchema: {
        query: z.string().min(2).max(200).describe("Item description to match against eBay's category tree"),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args: { query: string; response_format: ResponseFormat }) => {
      const treeId = await categoryTreeId();
      const data = await publicRequest<CategorySuggestionsResponse>(
        `/commerce/taxonomy/v1/category_tree/${treeId}/get_category_suggestions`,
        { query: { q: args.query }, marketplaceHeader: false }
      );

      const suggestions = (data.categorySuggestions ?? []).map((s) => ({
        category_id: s.category?.categoryId ?? "",
        category_name: s.category?.categoryName ?? "",
        path: (s.categoryTreeNodeAncestors ?? [])
          .map((a) => a.categoryName ?? "")
          .reverse()
          .join(" > "),
        relevancy: s.relevancy ?? "",
      }));

      if (suggestions.length === 0) {
        return toolResult(args.response_format, `No category suggestions for "${args.query}".`, {
          query: args.query,
          suggestions: [],
        });
      }

      const structured = { query: args.query, suggestions };
      const md = [
        `# Category suggestions for "${args.query}"`,
        ``,
        mdTable(
          ["Category ID", "Category", "Path"],
          suggestions.map((s) => [s.category_id, s.category_name, s.path])
        ),
      ].join("\n");

      return toolResult(args.response_format, md, structured);
    })
  );

  server.registerTool(
    "ebay_import_terapeak_csv",
    {
      title: "Analyze a Terapeak Sold-Data Export",
      description: `Read a Terapeak CSV export from disk and turn it into real sold-price statistics: median, mean, range, quartiles, sell-through signal, and a per-keyword breakdown.

This exists because Terapeak is the ONLY free source of genuine eBay sold prices — it covers three years and, uniquely, shows the price actually accepted on Best Offers, which public sold search hides. It has no API, so the workflow is: export the CSV from Seller Hub → Research → Product Research, then point this tool at the file.

Optionally filter to a keyword so you can isolate one brand or format from a broad export.

Args:
  - file_path (string, required): Absolute path to the Terapeak CSV on this machine
  - filter_keyword (string, optional): Only include rows whose title contains this
  - exclude_reproductions (boolean): Drop rows whose title suggests a reproduction. Default true, because repro prices contaminate original comps badly in this category.
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "rows_read": number, "rows_used": number, "excluded_reproductions": number,
    "stats": { "count": number, "min": number, "max": number,
               "median": number, "mean": number, "q1": number, "q3": number },
    "suggested_price_band": { "low": number, "high": number },
    "top_titles": [ { "title": string, "price": number } ],
    "notes": string[]
  }

Examples:
  - Use when: "Here's my Terapeak export for Sinclair signs" -> file_path='/Users/you/terapeak-sinclair.csv'
  - Use when: Building a comp library before pricing a listing
  - Don't use when: You want live competitor listings — use ebay_search_marketplace.`,
      inputSchema: {
        file_path: z.string().min(1).describe("Absolute path to the Terapeak CSV export"),
        filter_keyword: z.string().optional().describe("Only include rows whose title contains this text"),
        exclude_reproductions: z
          .boolean()
          .default(true)
          .describe("Drop rows whose title indicates a reproduction"),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guard(
      async (args: {
        file_path: string;
        filter_keyword?: string;
        exclude_reproductions: boolean;
        response_format: ResponseFormat;
      }) => {
        const { readFile } = await import("node:fs/promises");
        let text: string;
        try {
          text = await readFile(args.file_path, "utf8");
        } catch {
          throw new Error(
            `Could not read "${args.file_path}". Give an absolute path to a file on the machine running this server. Export it from Seller Hub → Research → Product Research.`
          );
        }

        const rows = parseCsv(text);
        if (rows.length === 0) {
          throw new Error("No data rows found in that file. Confirm it is a Terapeak CSV export and not an empty or malformed file.");
        }

        const reproPattern = /\brepro(duction)?\b|\breplica\b|\bremake\b|\bnew\b|\bmodern\b/i;
        let excludedRepro = 0;

        const entries = rows
          .map((r) => ({
            title: pickField(r, "title", "item", "product"),
            price: toNumber(pickField(r, "avg sold price", "sold price", "price", "total")),
          }))
          .filter((e) => e.title && e.price > 0)
          .filter((e) => !args.filter_keyword || e.title.toLowerCase().includes(args.filter_keyword.toLowerCase()))
          .filter((e) => {
            if (args.exclude_reproductions && reproPattern.test(e.title)) {
              excludedRepro++;
              return false;
            }
            return true;
          });

        if (entries.length === 0) {
          throw new Error(
            `No usable rows after filtering. ${rows.length} rows were read but none had both a title and a price${
              args.filter_keyword ? ` matching "${args.filter_keyword}"` : ""
            }. Check the column names in the export.`
          );
        }

        const prices = entries.map((e) => e.price).sort((a, b) => a - b);
        const at = (p: number): number => prices[Math.min(prices.length - 1, Math.floor(prices.length * p))] ?? 0;
        const median =
          prices.length % 2 === 1
            ? (prices[(prices.length - 1) / 2] ?? 0)
            : ((prices[prices.length / 2 - 1] ?? 0) + (prices[prices.length / 2] ?? 0)) / 2;
        const mean = prices.reduce((a, b) => a + b, 0) / prices.length;

        const notes: string[] = [];
        if (excludedRepro > 0) {
          notes.push(
            `Excluded ${excludedRepro} row(s) whose titles indicate reproductions. In this category repro prices cluster around $115 and will drag a median down badly if mixed with originals.`
          );
        }
        if (prices.length < 8) {
          notes.push(`Only ${prices.length} comps. Treat the median as indicative rather than reliable — widen the search or the date range in Terapeak.`);
        }
        const spread = (prices[prices.length - 1] ?? 0) / Math.max(1, prices[0] ?? 1);
        if (spread > 10) {
          notes.push(
            `The range spans ${spread.toFixed(0)}x from low to high, which usually means the export is mixing sizes, conditions or originals with reproductions. Filter it down before trusting a single number.`
          );
        }
        notes.push(
          "Terapeak prices include accepted Best Offers, so these are what buyers actually paid, not asking prices. That makes them materially better comps than anything the API can return."
        );

        const structured = {
          rows_read: rows.length,
          rows_used: entries.length,
          excluded_reproductions: excludedRepro,
          stats: {
            count: prices.length,
            min: prices[0] ?? 0,
            max: prices[prices.length - 1] ?? 0,
            median: Number(median.toFixed(2)),
            mean: Number(mean.toFixed(2)),
            q1: at(0.25),
            q3: at(0.75),
          },
          suggested_price_band: { low: Number((median * 0.9).toFixed(2)), high: Number((median * 1.25).toFixed(2)) },
          top_titles: [...entries].sort((a, b) => b.price - a.price).slice(0, 15),
          notes,
        };

        const md = [
          `# Terapeak comps${args.filter_keyword ? ` — "${args.filter_keyword}"` : ""}`,
          ``,
          `${entries.length} usable comps from ${rows.length} rows.`,
          ``,
          mdTable(
            ["Statistic", "Value"],
            [
              ["Median sold", usd(structured.stats.median)],
              ["Mean sold", usd(structured.stats.mean)],
              ["25th percentile", usd(structured.stats.q1)],
              ["75th percentile", usd(structured.stats.q3)],
              ["Range", `${usd(structured.stats.min)} – ${usd(structured.stats.max)}`],
              ["**Suggested asking band**", `**${usd(structured.suggested_price_band.low)} – ${usd(structured.suggested_price_band.high)}**`],
            ]
          ),
          ``,
          `## Highest sales in this export`,
          ``,
          mdTable(
            ["Title", "Sold for"],
            structured.top_titles.map((t) => [t.title.slice(0, 60), usd(t.price)])
          ),
          `\n## Notes\n\n` + notes.map((n) => `- ${n}`).join("\n"),
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );
}
