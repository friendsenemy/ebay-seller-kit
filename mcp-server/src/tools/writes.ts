/**
 * Write tools — gated three ways:
 *
 *   1. EBAY_ALLOW_WRITES must be "true" in .env, or every write is refused
 *      outright. This is the master switch and lives outside the model's reach.
 *   2. Every write tool defaults to dry_run=true and returns the exact diff
 *      without contacting eBay.
 *   3. Bulk operations are capped by EBAY_MAX_BULK_WRITES.
 *
 * A note on updateOffer: eBay documents it as a COMPLETE REPLACEMENT of the
 * offer object — "all fields that make up the current offer object are
 * required, regardless of whether their values changed." A naive partial PUT
 * silently wipes fields. So every write here does read-modify-write.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ResponseFormat } from "../constants.js";
import { dryRunField, responseFormatField } from "../schemas.js";
import { ebayRequest } from "../services/client.js";
import { guard, mdTable, num, toolResult, usd } from "../services/format.js";

interface FullOffer {
  offerId?: string;
  sku?: string;
  marketplaceId?: string;
  format?: string;
  availableQuantity?: number;
  categoryId?: string;
  listingDescription?: string;
  listingPolicies?: unknown;
  pricingSummary?: { price?: { value?: string; currency?: string } };
  merchantLocationKey?: string;
  tax?: unknown;
  status?: string;
  listing?: { listingId?: string };
  [key: string]: unknown;
}

interface BulkResponse {
  responses?: Array<{
    sku?: string;
    offerId?: string;
    statusCode?: number;
    errors?: Array<{ message?: string; errorId?: number }>;
    warnings?: Array<{ message?: string }>;
  }>;
}

function writesEnabled(): boolean {
  return String(process.env.EBAY_ALLOW_WRITES ?? "false").toLowerCase() === "true";
}

function maxBulk(): number {
  const n = Number(process.env.EBAY_MAX_BULK_WRITES ?? 25);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 25) : 25;
}

function refuseIfDisabled(): void {
  if (!writesEnabled()) {
    throw new Error(
      "Writes are disabled. This server is running in read-only mode because EBAY_ALLOW_WRITES is not set to 'true' " +
        "in your .env file. This is a deliberate safety default — nothing can modify your live listings until you " +
        "change it yourself and restart the server. Analytics and research tools all work normally in this mode."
    );
  }
}

export function registerWriteTools(server: McpServer): void {
  server.registerTool(
    "ebay_revise_offer_price",
    {
      title: "Revise the Price of a Single Offer",
      description: `Change the price on one eBay offer, with a mandatory review step.

SAFETY MODEL — read this before using:
  - The server refuses all writes unless EBAY_ALLOW_WRITES=true in .env. That switch is outside the model's control.
  - This tool defaults to dry_run=true. In that mode it reads the current offer, computes the change, and returns the exact diff WITHOUT sending anything to eBay.
  - Only call with dry_run=false after the human has seen the diff and explicitly approved it. Never set dry_run=false on your own initiative.

Implementation note: eBay's updateOffer is a complete replacement of the offer object, so this tool reads the full current offer, changes only the price field, and writes the merged object back. That prevents the silent field-wiping a naive partial update causes.

eBay limits listings to 250 revisions per calendar day.

Args:
  - offer_id (string, required): From ebay_get_offers
  - new_price (number, required): The new price in USD
  - dry_run (boolean): Default TRUE. Set false only with explicit human approval.
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "dry_run": boolean, "applied": boolean,
    "offer_id": string, "sku": string, "listing_id": string,
    "old_price": number, "new_price": number,
    "change": number, "change_pct": number,
    "message": string
  }

Examples:
  - Use when: The user says "drop offer 12345 to $420" -> first call with dry_run=true, show the diff, then call again with dry_run=false after they confirm
  - Don't use when: Changing many prices at once — use ebay_bulk_update_prices.`,
      inputSchema: {
        offer_id: z.string().min(1).describe("The offer ID to revise, from ebay_get_offers"),
        new_price: z.number().min(0.01).max(1_000_000).describe("New price in USD"),
        dry_run: dryRunField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        offer_id: string;
        new_price: number;
        dry_run: boolean;
        response_format: ResponseFormat;
      }) => {
        refuseIfDisabled();

        const offer = await ebayRequest<FullOffer>(
          `/sell/inventory/v1/offer/${encodeURIComponent(args.offer_id)}`
        );

        const oldPrice = num(offer.pricingSummary?.price);
        const change = args.new_price - oldPrice;
        const changePct = oldPrice > 0 ? (change / oldPrice) * 100 : 0;

        const structured = {
          dry_run: args.dry_run,
          applied: false,
          offer_id: args.offer_id,
          sku: offer.sku ?? "",
          listing_id: offer.listing?.listingId ?? "",
          old_price: Number(oldPrice.toFixed(2)),
          new_price: Number(args.new_price.toFixed(2)),
          change: Number(change.toFixed(2)),
          change_pct: Number(changePct.toFixed(1)),
          message: "",
        };

        if (args.dry_run) {
          structured.message =
            "DRY RUN — nothing was sent to eBay. Show this diff to the user; if they approve, call again with dry_run=false.";
          const md = [
            `# Price change preview (not applied)`,
            ``,
            mdTable(
              ["Field", "Value"],
              [
                ["SKU", structured.sku],
                ["Offer ID", args.offer_id],
                ["Current price", usd(oldPrice)],
                ["**Proposed price**", `**${usd(args.new_price)}**`],
                ["Change", `${usd(change)} (${changePct >= 0 ? "+" : ""}${changePct.toFixed(1)}%)`],
              ]
            ),
            ``,
            `Nothing has been sent to eBay. To apply, confirm with the user and call again with \`dry_run: false\`.`,
          ].join("\n");
          return toolResult(args.response_format, md, structured);
        }

        // Read-modify-write: updateOffer replaces the whole object.
        const body: FullOffer = {
          ...offer,
          pricingSummary: {
            ...(offer.pricingSummary ?? {}),
            price: { value: args.new_price.toFixed(2), currency: "USD" },
          },
        };
        // These are response-only fields eBay rejects on the way back in.
        delete body.offerId;
        delete body.listing;
        delete body.status;

        await ebayRequest(`/sell/inventory/v1/offer/${encodeURIComponent(args.offer_id)}`, {
          method: "PUT",
          body,
          contentLanguage: true,
        });

        structured.applied = true;
        structured.message = `Price updated from ${usd(oldPrice)} to ${usd(args.new_price)}.`;

        const md = [
          `# Price updated`,
          ``,
          `SKU **${structured.sku}** — ${usd(oldPrice)} → **${usd(args.new_price)}** (${
            changePct >= 0 ? "+" : ""
          }${changePct.toFixed(1)}%)`,
          ``,
          `_eBay limits listings to 250 revisions per calendar day._`,
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_bulk_update_prices",
    {
      title: "Update Prices on Multiple Offers",
      description: `Change prices on up to 25 offers in one call, with the same mandatory review step as the single-offer tool.

SAFETY MODEL:
  - Refused entirely unless EBAY_ALLOW_WRITES=true in .env.
  - Defaults to dry_run=true, which returns the complete change table without touching eBay.
  - Capped by EBAY_MAX_BULK_WRITES (default and hard maximum 25, which is also eBay's per-call limit).
  - Only call with dry_run=false after the human has reviewed the full table and approved it. A bulk write across a store is exactly the kind of action that should never happen on the model's own initiative.

Note: eBay's bulk endpoint returns HTTP 200 even when individual items fail, with a per-item statusCode. This tool parses those per-item results rather than trusting the HTTP status, so partial failures are reported honestly.

Args:
  - updates (array, required): Up to 25 objects of { sku, offer_id, new_price }
  - dry_run (boolean): Default TRUE
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "dry_run": boolean, "applied": boolean,
    "requested": number, "succeeded": number, "failed": number,
    "results": [ {
      "sku": string, "offer_id": string, "new_price": number,
      "status_code": number, "ok": boolean, "error": string
    } ]
  }

Examples:
  - Use when: The user approves a repricing sweep across several stale listings
  - Don't use when: Changing one price — use ebay_revise_offer_price.`,
      inputSchema: {
        updates: z
          .array(
            z.object({
              sku: z.string().min(1).describe("Inventory SKU"),
              offer_id: z.string().min(1).describe("Offer ID for that SKU"),
              new_price: z.number().min(0.01).max(1_000_000).describe("New price in USD"),
            })
          )
          .min(1)
          .max(25)
          .describe("Up to 25 price updates. eBay's bulk endpoint caps at 25 per call."),
        dry_run: dryRunField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        updates: Array<{ sku: string; offer_id: string; new_price: number }>;
        dry_run: boolean;
        response_format: ResponseFormat;
      }) => {
        refuseIfDisabled();

        const cap = maxBulk();
        if (args.updates.length > cap) {
          throw new Error(
            `Refused: ${args.updates.length} updates requested but the safety cap is ${cap} (EBAY_MAX_BULK_WRITES). Split this into smaller batches.`
          );
        }

        if (args.dry_run) {
          const structured = {
            dry_run: true,
            applied: false,
            requested: args.updates.length,
            succeeded: 0,
            failed: 0,
            results: args.updates.map((u) => ({
              sku: u.sku,
              offer_id: u.offer_id,
              new_price: u.new_price,
              status_code: 0,
              ok: false,
              error: "",
            })),
          };

          const md = [
            `# Bulk price change preview (not applied)`,
            ``,
            `${args.updates.length} offers would be updated. **Nothing has been sent to eBay.**`,
            ``,
            mdTable(
              ["SKU", "Offer ID", "New price"],
              args.updates.map((u) => [u.sku, u.offer_id, usd(u.new_price)])
            ),
            ``,
            `Show this table to the user. If they approve, call again with \`dry_run: false\`.`,
          ].join("\n");

          return toolResult(args.response_format, md, structured);
        }

        // eBay's bulk endpoint takes one SKU per request entry, with its offers nested.
        const requests = args.updates.map((u) => ({
          sku: u.sku,
          offers: [{ offerId: u.offer_id, price: { value: u.new_price.toFixed(2), currency: "USD" } }],
        }));

        const data = await ebayRequest<BulkResponse>("/sell/inventory/v1/bulk_update_price_quantity", {
          method: "POST",
          body: { requests },
        });

        const results = (data.responses ?? []).map((r) => {
          const code = r.statusCode ?? 0;
          const ok = code >= 200 && code < 300;
          const match = args.updates.find((u) => u.sku === r.sku || u.offer_id === r.offerId);
          return {
            sku: r.sku ?? match?.sku ?? "",
            offer_id: r.offerId ?? match?.offer_id ?? "",
            new_price: match?.new_price ?? 0,
            status_code: code,
            ok,
            error: (r.errors ?? []).map((e) => e.message ?? "").join("; "),
          };
        });

        const succeeded = results.filter((r) => r.ok).length;
        const failed = results.length - succeeded;

        const structured = {
          dry_run: false,
          applied: true,
          requested: args.updates.length,
          succeeded,
          failed,
          results,
        };

        const md = [
          `# Bulk price update applied`,
          ``,
          `**${succeeded} succeeded**, ${failed} failed, out of ${args.updates.length} requested.`,
          ``,
          mdTable(
            ["SKU", "New price", "Status", "Error"],
            results.map((r) => [r.sku, usd(r.new_price), r.ok ? "OK" : `FAILED (${r.status_code})`, r.error || "—"])
          ),
          failed > 0
            ? `\n_eBay returns HTTP 200 even when individual items fail, so the per-item status above is the real result._`
            : "",
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );
}
