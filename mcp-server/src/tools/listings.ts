/**
 * Listing tools.
 *
 * Two views exist and they do NOT return the same set:
 *   - The Trading API (services/own-listings.ts) is the seller-side inventory
 *     cursor. It returns ALL your active listings, legacy and modern alike,
 *     with real watch counts and a stable page order.
 *   - Sell Inventory returns only listings in the modern Inventory model.
 *     Listings created via Trading API are invisible until migrated, which is
 *     the single most common source of "why is my store empty?" confusion.
 *
 * Buy Browse is deliberately NOT used for own-inventory enumeration. It is a
 * buyer-side relevance search: no watch counts, unstable sort, estimated totals.
 * It remains correct for competitor and comp research — see tools/research.ts.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ResponseFormat } from "../constants.js";
import { limitField, offsetField, responseFormatField } from "../schemas.js";
import { ebayRequest } from "../services/client.js";
import {
  guard,
  mdTable,
  money,
  num,
  pagination,
  paginationNote,
  toolResult,
} from "../services/format.js";
import { scoreTitle } from "../domain/title.js";
import { fetchAllOwnListings } from "../services/own-listings.js";
import type { OfferSummary } from "../types.js";

interface InventoryItemsResponse {
  inventoryItems?: Array<{
    sku?: string;
    condition?: string;
    product?: { title?: string; aspects?: Record<string, string[]>; description?: string };
    availability?: { shipToLocationAvailability?: { quantity?: number } };
  }>;
  total?: number;
  size?: number;
  limit?: number;
  offset?: number;
}

interface OffersResponse {
  offers?: OfferSummary[];
  total?: number;
  size?: number;
  limit?: number;
  offset?: number;
}

function sellerUsername(explicit?: string): string {
  const user = explicit || process.env.EBAY_SELLER_USERNAME;
  if (!user) {
    throw new Error(
      "No seller username available. Pass `seller` explicitly, or set EBAY_SELLER_USERNAME in your .env file."
    );
  }
  return user;
}

export function registerListingTools(server: McpServer): void {
  server.registerTool(
    "ebay_list_my_listings",
    {
      title: "List My Active eBay Listings",
      description: `Retrieve your own active eBay listings with price, real watch count, age, and a title-quality score for each.

Enumerates through the Trading API (GetSellerList, falling back to GetMyeBaySelling), which is the seller-side inventory cursor: it returns EVERY active listing — legacy and Inventory-API alike — with a stable page order and a trustworthy total. Filtering and sorting happen locally over the full set, so paging never overlaps or repeats.

Quantity matters here: many listings are multi-quantity, so the number of listings is not the number of items. \`quantity_available\` is the stock left on each.

Watch counts are real. \`watch_count\` is null — never 0 — when eBay did not supply watch data for the result set; check \`watch_counts_available\` before drawing conclusions from it.

If the enumeration is incomplete, \`complete\` is false and a warning says so. Do not present counts from an incomplete enumeration as a store-wide total.

Each listing gets a title score (0-100) computed against the porcelain sign search conventions, so you can immediately see which titles are costing you search placement.

Args:
  - query (string, optional): Case-insensitive keyword filter on the title
  - category_id (string, optional): Restrict to one eBay category, e.g. '35684' for Gas & Oil Signs
  - min_price / max_price (number, optional): Price band filter in USD
  - exact_price (number, optional): Match one price exactly, e.g. 64.99
  - min_watchers (number, optional): Only listings with at least this many watchers
  - min_days_listed (number, optional): Only listings at least this old
  - sort (string, optional): 'price', '-price', 'newlyListed', 'oldest', 'watchers'
  - limit (number): 1-200, default 50
  - offset (number): For paging
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "total": number,            // listings MATCHING the filters
    "count": number, "offset": number,
    "has_more": boolean, "next_offset": number,
    "store_total": number,      // every active listing, before filtering
    "complete": boolean,        // false = enumeration did not reach store_total
    "source": string,           // which Trading call supplied the data
    "watch_counts_available": boolean,
    "total_watchers": number,   // summed across MATCHING listings; null if unavailable
    "warnings": string[],
    "listings": [ {
      "item_id": string,        // legacy numeric ItemID, e.g. "123456789012"
      "title": string,
      "price": number,
      "currency": string,
      "quantity": number,
      "quantity_available": number,
      "quantity_sold": number,
      "watch_count": number | null,
      "condition": string,
      "listed_date": string,    // YYYY-MM-DD
      "end_date": string,
      "days_listed": number,
      "category_id": string,
      "category": string,
      "category_secondary": string,
      "title_score": number,    // 0-100
      "url": string
    } ],
    "title_score_average": number,
    "weak_titles": number       // count scoring below 55
  }

Examples:
  - Use when: "Show me all my listings" -> no args needed
  - Use when: "My $64.99 listings with 2 or more watchers" -> exact_price=64.99, min_watchers=2
  - Use when: "What's been sitting 90+ days with nobody watching?" -> min_days_listed=90, sort='oldest'
  - Don't use when: You want COMPETITOR listings — use ebay_search_marketplace.
  - Don't use when: You need SKU-level inventory data or offer IDs for editing — use ebay_list_inventory_items and ebay_get_offers.`,
      inputSchema: {
        query: z.string().max(200).optional().describe("Case-insensitive keyword filter on the title"),
        category_id: z.string().optional().describe("eBay category ID, e.g. '35684' for Gas & Oil Signs"),
        min_price: z.number().min(0).optional().describe("Minimum price in USD"),
        max_price: z.number().min(0).optional().describe("Maximum price in USD"),
        exact_price: z.number().min(0).optional().describe("Match this price exactly, e.g. 64.99"),
        min_watchers: z.number().min(0).optional().describe("Only listings with at least this many watchers"),
        min_days_listed: z.number().min(0).optional().describe("Only listings at least this many days old"),
        sort: z
          .enum(["price", "-price", "newlyListed", "oldest", "watchers"])
          .optional()
          .describe("Sort order; default is by item ID (stable)"),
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
        min_price?: number;
        max_price?: number;
        exact_price?: number;
        min_watchers?: number;
        min_days_listed?: number;
        sort?: string;
        limit: number;
        offset: number;
        response_format: ResponseFormat;
      }) => {
        const user = sellerUsername();
        const all = await fetchAllOwnListings();

        if (all.listings.length === 0) {
          return toolResult(
            args.response_format,
            `No active listings found for **${user}**.\n\n` +
              (all.warnings.length
                ? all.warnings.map((w) => `- ${w}`).join("\n")
                : `The Trading API reported no active listings. If you expect some, confirm the refresh token belongs to the seller account rather than the developer account.`),
            {
              total: 0,
              count: 0,
              offset: args.offset,
              has_more: false,
              store_total: 0,
              complete: all.complete,
              source: all.source,
              watch_counts_available: all.watch_counts_available,
              warnings: all.warnings,
              listings: [],
            }
          );
        }

        // A filter on a field eBay did not supply would silently match nothing
        // and read as "you have no listings like that". Say so instead.
        if (args.category_id && !all.category_data_available) {
          return toolResult(
            args.response_format,
            `Cannot filter by category: ${all.source} returned no category data for any of the ` +
              `${all.distinct_returned} listings, so a category filter would match nothing and ` +
              `look like an empty store.\n\nFilter by \`query\` on the title instead, or drop the filter.`,
            {
              total: 0,
              count: 0,
              offset: args.offset,
              has_more: false,
              store_total: all.distinct_returned,
              complete: all.complete,
              source: all.source,
              category_data_available: false,
              error: "category_unavailable",
              warnings: all.warnings,
              listings: [],
            }
          );
        }

        // Filter locally over the complete set. Every filter is a pure predicate,
        // so paging stays consistent no matter which page is requested.
        const q = args.query?.trim().toLowerCase();
        let rows = all.listings.filter((l) => {
          if (q && !l.title.toLowerCase().includes(q)) return false;
          if (args.category_id && l.category_id !== args.category_id) return false;
          if (args.min_price !== undefined && l.price < args.min_price) return false;
          if (args.max_price !== undefined && l.price > args.max_price) return false;
          // Float-safe exact match to the cent.
          if (args.exact_price !== undefined && Math.round(l.price * 100) !== Math.round(args.exact_price * 100))
            return false;
          if (args.min_watchers !== undefined) {
            if (l.watch_count === null || l.watch_count < args.min_watchers) return false;
          }
          if (args.min_days_listed !== undefined && l.days_listed < args.min_days_listed) return false;
          return true;
        });

        // Sort is applied to a set already in stable item_id order, so ties never
        // reshuffle between calls.
        const w = (n: number | null) => (n === null ? -1 : n);
        switch (args.sort) {
          case "price": rows = [...rows].sort((a, b) => a.price - b.price); break;
          case "-price": rows = [...rows].sort((a, b) => b.price - a.price); break;
          case "newlyListed": rows = [...rows].sort((a, b) => a.days_listed - b.days_listed); break;
          case "oldest": rows = [...rows].sort((a, b) => b.days_listed - a.days_listed); break;
          case "watchers": rows = [...rows].sort((a, b) => w(b.watch_count) - w(a.watch_count)); break;
        }

        const matched = rows.length;
        const page = rows.slice(args.offset, args.offset + args.limit).map((l) => ({
          ...l,
          title_score: scoreTitle(l.title).score,
        }));

        const totalWatchers = all.watch_counts_available
          ? rows.reduce((sum, l) => sum + (l.watch_count ?? 0), 0)
          : null;

        const avg = page.length
          ? page.reduce((a, l) => a + l.title_score, 0) / page.length
          : 0;
        const weak = page.filter((l) => l.title_score < 55).length;

        const meta = { total: matched, count: page.length, offset: args.offset, limit: args.limit };

        const structured = {
          ...pagination(meta),
          seller: user,
          store_total: all.distinct_returned,
          complete: all.complete,
          source: all.source,
          watch_counts_available: all.watch_counts_available,
          category_data_available: all.category_data_available,
          total_watchers: totalWatchers,
          warnings: all.warnings,
          listings: page,
          title_score_average: Number(avg.toFixed(1)),
          weak_titles: weak,
        };

        const headline =
          matched === all.distinct_returned
            ? `**${matched}** active listings`
            : `**${matched}** of ${all.distinct_returned} active listings match`;

        const md = [
          `# Active listings for ${user}`,
          ``,
          `${headline} · ` +
            (totalWatchers === null
              ? `watch counts unavailable`
              : `**${totalWatchers}** watchers across them`) +
            ` · average title score **${avg.toFixed(0)}/100** · **${weak}** below 55`,
          ``,
          !all.complete
            ? `> **Incomplete enumeration.** eBay reports ${all.total_reported} active listings but only ${all.distinct_returned} were assembled. Treat these counts as a floor, not a total.\n`
            : ``,
          mdTable(
            ["Title", "Price", "Watch", "Days", "Score"],
            page.map((l) => [
              l.title.length > 58 ? l.title.slice(0, 58) + "…" : l.title,
              money({ value: String(l.price), currency: l.currency }),
              l.watch_count === null ? "—" : l.watch_count,
              l.days_listed,
              l.title_score,
            ])
          ),
          paginationNote(meta),
          all.warnings.length ? `\n---\n` + all.warnings.map((x) => `- _${x}_`).join("\n") : ``,
        ]
          .filter(Boolean)
          .join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_list_inventory_items",
    {
      title: "List Inventory Items (SKU View)",
      description: `List your SKU-level inventory records from the Sell Inventory API, including quantity, condition, and product aspects (item specifics).

IMPORTANT CAVEAT: this only returns listings created through the modern Inventory API model. Listings created with the legacy Trading API are invisible here until migrated, so an empty result does NOT mean you have no listings. If this returns nothing, use ebay_list_my_listings instead — that goes through Buy Browse and sees everything.

Use this tool when you need SKUs and item specifics. Use ebay_list_my_listings when you want the complete store picture.

Rate limit: Sell Inventory allows 2,000,000 calls/day — effectively unlimited.

Args:
  - limit (number): 1-100, default 50
  - offset (number): For paging
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "total": number, "count": number, "offset": number, "has_more": boolean,
    "inventory_items": [ {
      "sku": string, "title": string, "condition": string,
      "quantity": number, "aspect_count": number,
      "aspects": object    // item specifics as name -> values[]
    } ]
  }

Examples:
  - Use when: "What SKUs do I have and what item specifics are filled in?"
  - Use when: You need a SKU before calling ebay_get_offers or a price revision tool
  - Don't use when: You want every active listing including legacy ones — use ebay_list_my_listings.`,
      inputSchema: {
        limit: limitField(100, 50),
        offset: offsetField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args: { limit: number; offset: number; response_format: ResponseFormat }) => {
      const data = await ebayRequest<InventoryItemsResponse>("/sell/inventory/v1/inventory_item", {
        query: { limit: args.limit, offset: args.offset },
      });

      const items = data.inventoryItems ?? [];
      if (items.length === 0) {
        return toolResult(
          args.response_format,
          `No inventory items returned.\n\n**This is expected if your listings were created with the legacy Trading API** rather than the Inventory API — they stay invisible here until migrated. Use \`ebay_list_my_listings\` instead, which goes through Buy Browse and sees every active listing regardless of how it was created.`,
          { total: 0, count: 0, offset: args.offset, has_more: false, inventory_items: [] }
        );
      }

      const rows = items.map((it) => ({
        sku: it.sku ?? "",
        title: it.product?.title ?? "",
        condition: it.condition ?? "",
        quantity: it.availability?.shipToLocationAvailability?.quantity ?? 0,
        aspect_count: Object.keys(it.product?.aspects ?? {}).length,
        aspects: it.product?.aspects ?? {},
      }));

      const meta = {
        total: data.total ?? data.size ?? rows.length,
        count: rows.length,
        offset: args.offset,
        limit: args.limit,
      };

      const structured = { ...pagination(meta), inventory_items: rows };
      const md = [
        `# Inventory items`,
        ``,
        mdTable(
          ["SKU", "Title", "Qty", "Condition", "Item specifics filled"],
          rows.map((r) => [
            r.sku,
            r.title.length > 50 ? r.title.slice(0, 50) + "…" : r.title,
            r.quantity,
            r.condition,
            r.aspect_count,
          ])
        ),
        paginationNote(meta),
      ].join("\n");

      return toolResult(args.response_format, md, structured);
    })
  );

  server.registerTool(
    "ebay_get_offers",
    {
      title: "Get Offers for a SKU",
      description: `Retrieve the offers (the listing side) attached to one inventory SKU — offer ID, current price, listing ID, status, available quantity, and sold quantity.

You need the offer ID from this tool before you can revise a price with ebay_revise_offer_price.

Args:
  - sku (string, required): The inventory SKU
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "sku": string, "count": number,
    "offers": [ {
      "offer_id": string, "listing_id": string, "status": string,
      "format": string, "price": number, "currency": string,
      "available_quantity": number, "sold_quantity": number,
      "category_id": string, "marketplace_id": string
    } ]
  }

Examples:
  - Use when: "What's the current price on SKU PS-142?" -> sku='PS-142'
  - Use when: You are about to revise a price and need the offer ID
  - Don't use when: You want all listings at once — use ebay_list_my_listings.`,
      inputSchema: {
        sku: z.string().min(1).max(50).describe("The inventory SKU to look up offers for"),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args: { sku: string; response_format: ResponseFormat }) => {
      const data = await ebayRequest<OffersResponse>("/sell/inventory/v1/offer", {
        query: { sku: args.sku, limit: 100 },
      });

      const offers = (data.offers ?? []).map((o) => ({
        offer_id: o.offerId ?? "",
        listing_id: o.listing?.listingId ?? o.listingId ?? "",
        status: o.status ?? "",
        format: o.format ?? "",
        price: num(o.pricingSummary?.price),
        currency: o.pricingSummary?.price?.currency ?? "USD",
        available_quantity: o.availableQuantity ?? 0,
        sold_quantity: o.listing?.soldQuantity ?? 0,
        category_id: o.categoryId ?? "",
        marketplace_id: o.marketplaceId ?? "",
      }));

      if (offers.length === 0) {
        return toolResult(
          args.response_format,
          `No offers found for SKU **${args.sku}**. Confirm the SKU exists (\`ebay_list_inventory_items\`), and remember that legacy Trading-API listings do not appear in the Inventory model.`,
          { sku: args.sku, count: 0, offers: [] }
        );
      }

      const structured = { sku: args.sku, count: offers.length, offers };
      const md = [
        `# Offers for SKU ${args.sku}`,
        ``,
        mdTable(
          ["Offer ID", "Listing ID", "Price", "Status", "Qty", "Sold"],
          offers.map((o) => [
            o.offer_id,
            o.listing_id,
            money({ value: String(o.price), currency: o.currency }),
            o.status,
            o.available_quantity,
            o.sold_quantity,
          ])
        ),
      ].join("\n");

      return toolResult(args.response_format, md, structured);
    })
  );
}
