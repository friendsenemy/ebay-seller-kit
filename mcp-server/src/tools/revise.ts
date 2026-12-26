/**
 * Revision tools — title, item specifics, and the end-and-relist cycle.
 *
 * There are two mutually exclusive worlds and every tool here has to pick one:
 *
 *   MODERN  listings created through the Sell Inventory API. Title and aspects
 *           live on the inventory item; both PUTs are FULL REPLACEMENTS.
 *   LEGACY  listings created through eBay's website or the old Trading API.
 *           Invisible to the Inventory API. Revised via Trading XML, which does
 *           accept genuine partial updates.
 *
 * eBay's spec is blunt about the boundary: "any eBay listing created using the
 * Inventory API cannot be revised or relisted using the Trading API calls."
 * Nearly every established seller's existing inventory is LEGACY.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ResponseFormat } from "../constants.js";
import { dryRunField, responseFormatField } from "../schemas.js";
import { ebayRequest } from "../services/client.js";
import { itemSpecificsXml, tradingCall, xmlEscape } from "../services/trading.js";
import { guard, mdTable, toolResult } from "../services/format.js";
import { scoreTitle } from "../domain/title.js";

function writesEnabled(): boolean {
  return String(process.env.EBAY_ALLOW_WRITES ?? "false").toLowerCase() === "true";
}

function refuseIfDisabled(action: string): void {
  if (!writesEnabled()) {
    throw new Error(
      `Refused: ${action} is a write operation and this server is running read-only. Set EBAY_ALLOW_WRITES=true in .env and restart to enable it.`
    );
  }
}

function maxBulk(): number {
  const n = Number(process.env.EBAY_MAX_BULK_WRITES ?? 25);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 25) : 25;
}

export function registerReviseTools(server: McpServer): void {
  server.registerTool(
    "ebay_revise_listing_content",
    {
      title: "Revise a Listing's Title and Item Specifics",
      description: `Update the title and/or item specifics on an existing listing. Handles both the modern and legacy eBay systems — tell it which one, or let it try legacy first, since that is what website-created listings use.

Set listing_system='legacy' with an item_id for listings made through eBay's website (almost certainly your existing inventory). Set listing_system='modern' with a sku for listings this server created.

IMPORTANT LIMITATION: eBay locks the title once a multi-quantity fixed-price listing has had at least one sale. Category and listing duration lock at the same point. If the title change fails for that reason, the item specifics may still go through — end and relist is the only way to change the title after a sale.

Rate limits: 250 revisions per listing per calendar day. The legacy Trading API allows 5,000 calls per day total, which is the real ceiling for bulk work on existing listings.

Args:
  - listing_system ('legacy'|'modern', required): Which system this listing belongs to
  - item_id (string): eBay item number, required for legacy
  - sku (string): Inventory SKU, required for modern
  - new_title (string, optional): Max 80 characters
  - item_specifics (object, optional): Name-to-value map. On legacy, only the fields you pass are changed. On modern, this REPLACES all aspects.
  - dry_run (boolean): Default TRUE
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "dry_run": boolean, "applied": boolean, "listing_system": string,
    "identifier": string,
    "changes": { "title": { "from": string, "to": string } | null, "item_specifics": object | null },
    "title_score": { "before": number, "after": number } | null,
    "warnings": string[], "message": string
  }

Examples:
  - Use when: "Rewrite the title on item 123456789012" -> listing_system='legacy', item_id='123456789012', new_title='...'
  - Use when: Filling in a missing Original/Reproduction field -> item_specifics={"Original/Reproduction":"Original"}
  - Don't use when: Changing price — use ebay_revise_offer_price.`,
      inputSchema: {
        listing_system: z
          .enum(["legacy", "modern"])
          .describe("'legacy' for listings created on eBay's website, 'modern' for Inventory-API listings"),
        item_id: z.string().optional().describe("eBay item number — required when listing_system is 'legacy'"),
        sku: z.string().optional().describe("Inventory SKU — required when listing_system is 'modern'"),
        new_title: z.string().max(80).optional().describe("New title, 80 characters maximum"),
        item_specifics: z.record(z.string()).optional().describe("Item specifics as a name-to-value map"),
        dry_run: dryRunField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        listing_system: "legacy" | "modern";
        item_id?: string;
        sku?: string;
        new_title?: string;
        item_specifics?: Record<string, string>;
        dry_run: boolean;
        response_format: ResponseFormat;
      }) => {
        refuseIfDisabled("revising listing content");

        if (!args.new_title && !args.item_specifics) {
          throw new Error("Nothing to change. Supply new_title, item_specifics, or both.");
        }

        const warnings: string[] = [];
        const identifier = args.listing_system === "legacy" ? args.item_id ?? "" : args.sku ?? "";
        if (!identifier) {
          throw new Error(
            args.listing_system === "legacy"
              ? "item_id is required when listing_system is 'legacy'."
              : "sku is required when listing_system is 'modern'."
          );
        }

        let currentTitle = "";
        let currentAspects: Record<string, string[]> = {};

        if (args.listing_system === "modern") {
          const item = await ebayRequest<{
            product?: { title?: string; aspects?: Record<string, string[]>; description?: string; imageUrls?: string[] };
            condition?: string;
            availability?: unknown;
          }>(`/sell/inventory/v1/inventory_item/${encodeURIComponent(identifier)}`);
          currentTitle = item.product?.title ?? "";
          currentAspects = item.product?.aspects ?? {};

          if (args.dry_run) {
            return previewResult(args, identifier, currentTitle, currentAspects, warnings);
          }

          // The inventory item PUT is a full replacement — merge, never patch.
          const mergedAspects = { ...currentAspects };
          for (const [k, v] of Object.entries(args.item_specifics ?? {})) if (k && v) mergedAspects[k] = [v];

          await ebayRequest(`/sell/inventory/v1/inventory_item/${encodeURIComponent(identifier)}`, {
            method: "PUT",
            contentLanguage: true,
            body: {
              condition: item.condition,
              availability: item.availability,
              product: {
                ...item.product,
                title: args.new_title ?? currentTitle,
                aspects: mergedAspects,
              },
            },
          });
        } else {
          // Legacy path. GetItem first so the preview and the diff are truthful.
          const detail = await tradingCall<{ Item?: { Title?: string; ItemSpecifics?: unknown } }>(
            "GetItem",
            `  <ItemID>${xmlEscape(identifier)}</ItemID>\n  <DetailLevel>ReturnAll</DetailLevel>`
          );
          currentTitle = String(detail.Item?.Title ?? "");

          const rawSpecs = (detail.Item?.ItemSpecifics as { NameValueList?: unknown })?.NameValueList;
          const specList = Array.isArray(rawSpecs) ? rawSpecs : rawSpecs ? [rawSpecs] : [];
          for (const s of specList) {
            const o = s as { Name?: unknown; Value?: unknown };
            if (o.Name) currentAspects[String(o.Name)] = [String(o.Value ?? "")];
          }

          if (args.dry_run) {
            return previewResult(args, identifier, currentTitle, currentAspects, warnings);
          }

          const parts = [`  <ItemID>${xmlEscape(identifier)}</ItemID>`];
          if (args.new_title) parts.push(`  <Title>${xmlEscape(args.new_title)}</Title>`);
          if (args.item_specifics) parts.push(itemSpecificsXml(args.item_specifics));

          const result = await tradingCall(
            "ReviseFixedPriceItem",
            `<Item>\n${parts.join("\n")}\n</Item>`
          );
          for (const w of result._warnings) {
            if (w.longMessage || w.shortMessage) warnings.push(String(w.longMessage || w.shortMessage));
          }
        }

        const structured = {
          dry_run: false,
          applied: true,
          listing_system: args.listing_system,
          identifier,
          changes: {
            title: args.new_title ? { from: currentTitle, to: args.new_title } : null,
            item_specifics: args.item_specifics ?? null,
          },
          title_score: args.new_title
            ? { before: scoreTitle(currentTitle).score, after: scoreTitle(args.new_title).score }
            : null,
          warnings,
          message: "Revision applied.",
        };

        const md = [
          `# Listing revised`,
          ``,
          args.new_title
            ? `**Title**\n\nFrom: \`${currentTitle}\`\nTo: \`${args.new_title}\`\n\nScore ${scoreTitle(currentTitle).score} → **${scoreTitle(args.new_title).score}**`
            : "",
          args.item_specifics
            ? `\n**Item specifics updated**\n\n` + mdTable(["Field", "Value"], Object.entries(args.item_specifics))
            : "",
          warnings.length > 0 ? `\n## eBay warnings\n\n` + warnings.map((w) => `- ${w}`).join("\n") : "",
          `\n_eBay allows 250 revisions per listing per calendar day._`,
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_end_and_relist",
    {
      title: "End a Listing and Relist It Fresh",
      description: `End a stale listing and relist it as a NEW listing with a new item number.

Why this matters: a listing that accumulates impressions without ever selling carries that history in eBay's ranking. Revising it does not reset that. Ending it and relisting produces a clean listing ID with no accumulated poor performance, which is why experienced sellers cycle dead inventory rather than just repricing it.

For legacy listings this uses EndFixedPriceItem followed by RelistFixedPriceItem, which eBay documents as returning a NEW item ID. The relist must happen within 90 days of ending.

For modern listings it withdraws the offer, which can then be republished. NOTE: eBay does not document whether republishing a withdrawn offer mints a new listing ID or reuses the old one. Since a fresh ID is the entire point, this tool reports the returned ID so you can verify on the first one before doing it in bulk.

Args:
  - listing_system ('legacy'|'modern', required)
  - item_id (string): Required for legacy
  - offer_id (string): Required for modern
  - relist (boolean): Whether to relist immediately after ending. Default true.
  - ending_reason (string): Legacy only. Default 'NotAvailable'.
  - dry_run (boolean): Default TRUE
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "dry_run": boolean, "applied": boolean,
    "ended_listing_id": string, "new_listing_id": string,
    "id_changed": boolean, "message": string, "warnings": string[]
  }

Examples:
  - Use when: A listing has been live 200 days with 30 views and no watchers
  - Don't use when: The listing is simply overpriced — reprice it instead, which costs nothing.`,
      inputSchema: {
        listing_system: z.enum(["legacy", "modern"]),
        item_id: z.string().optional().describe("eBay item number — required for legacy"),
        offer_id: z.string().optional().describe("Offer ID — required for modern"),
        relist: z.boolean().default(true).describe("Relist immediately after ending"),
        ending_reason: z
          .enum(["NotAvailable", "Incorrect", "LostOrBroken", "OtherListingError", "SellToHighBidder"])
          .default("NotAvailable")
          .describe("Legacy only. eBay's reason enum."),
        dry_run: dryRunField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    guard(
      async (args: {
        listing_system: "legacy" | "modern";
        item_id?: string;
        offer_id?: string;
        relist: boolean;
        ending_reason: string;
        dry_run: boolean;
        response_format: ResponseFormat;
      }) => {
        refuseIfDisabled("ending and relisting");

        const id = args.listing_system === "legacy" ? args.item_id : args.offer_id;
        if (!id) {
          throw new Error(
            args.listing_system === "legacy" ? "item_id is required for legacy." : "offer_id is required for modern."
          );
        }

        if (args.dry_run) {
          return toolResult(
            args.response_format,
            [
              `# Dry run — nothing sent`,
              ``,
              `Would end ${args.listing_system} listing **${id}**${args.relist ? " and immediately relist it" : " without relisting"}.`,
              ``,
              args.listing_system === "legacy"
                ? `The legacy path returns a NEW item number, which is the whole point — the relisted item starts with a clean ranking history.`
                : `The modern path withdraws the offer and republishes it. eBay does not document whether this yields a new listing ID. Verify on this one before running it across many listings.`,
              ``,
              `Call again with \`dry_run: false\` to proceed.`,
            ].join("\n"),
            { dry_run: true, applied: false, ended_listing_id: "", new_listing_id: "", id_changed: false, message: "Not sent.", warnings: [] }
          );
        }

        const warnings: string[] = [];
        let endedId = "";
        let newId = "";

        if (args.listing_system === "legacy") {
          await tradingCall(
            "EndFixedPriceItem",
            `  <ItemID>${xmlEscape(id)}</ItemID>\n  <EndingReason>${args.ending_reason}</EndingReason>`
          );
          endedId = id;

          if (args.relist) {
            const relisted = await tradingCall<{ ItemID?: unknown }>(
              "RelistFixedPriceItem",
              `<Item>\n  <ItemID>${xmlEscape(id)}</ItemID>\n</Item>`
            );
            newId = String(relisted.ItemID ?? "");
            for (const w of relisted._warnings) {
              if (w.longMessage || w.shortMessage) warnings.push(String(w.longMessage || w.shortMessage));
            }
          }
        } else {
          const withdrawn = await ebayRequest<{ listingId?: string }>(
            `/sell/inventory/v1/offer/${encodeURIComponent(id)}/withdraw`,
            { method: "POST", contentLanguage: true }
          );
          endedId = withdrawn.listingId ?? "";

          if (args.relist) {
            const republished = await ebayRequest<{ listingId?: string; warnings?: Array<{ message?: string }> }>(
              `/sell/inventory/v1/offer/${encodeURIComponent(id)}/publish`,
              { method: "POST", contentLanguage: true }
            );
            newId = republished.listingId ?? "";
            for (const w of republished.warnings ?? []) if (w.message) warnings.push(w.message);
          }
        }

        const idChanged = Boolean(newId && endedId && newId !== endedId);
        if (args.relist && !idChanged && args.listing_system === "modern") {
          warnings.push(
            "eBay reused the same listing ID on republish, so the accumulated ranking history was NOT reset. To get a genuinely fresh listing on the modern system you need a new offer object entirely. Do not run this in bulk expecting a rank reset."
          );
        }

        const structured = {
          dry_run: false,
          applied: true,
          ended_listing_id: endedId,
          new_listing_id: newId,
          id_changed: idChanged,
          message: args.relist
            ? idChanged
              ? "Ended and relisted with a new listing ID — ranking history reset."
              : "Ended and relisted, but the listing ID did not change."
            : "Listing ended.",
          warnings,
        };

        const md = [
          `# ${args.relist ? "Ended and relisted" : "Listing ended"}`,
          ``,
          mdTable(
            ["", "Listing ID"],
            [
              ["Ended", endedId || "—"],
              ...(args.relist ? [["New", newId || "—"]] : []),
              ...(args.relist ? [["Fresh ranking history", idChanged ? "**YES**" : "**NO**"]] : []),
            ]
          ),
          warnings.length > 0 ? `\n## Warnings\n\n` + warnings.map((w) => `- ${w}`).join("\n") : "",
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_bulk_revise_titles",
    {
      title: "Revise Titles Across Multiple Listings",
      description: `Rewrite titles on several listings in one reviewed operation, with a before-and-after title score for each.

Same safety model as every other write: refused unless EBAY_ALLOW_WRITES is true, defaults to dry_run, and capped by EBAY_MAX_BULK_WRITES. The dry run returns the complete change table so a human can read every proposed title before any of them ship.

Legacy listings are revised one at a time through the Trading API, which allows 5,000 calls per day. If a title fails because the listing already has a sale, the tool reports that per item and continues with the rest rather than aborting.

Args:
  - revisions (array, required): Up to 25 objects of { listing_system, item_id or sku, new_title }
  - dry_run (boolean): Default TRUE
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "dry_run": boolean, "requested": number, "succeeded": number, "failed": number,
    "results": [ { "identifier": string, "old_title": string, "new_title": string,
                   "score_before": number, "score_after": number,
                   "ok": boolean, "error": string } ],
    "average_score_gain": number
  }

Examples:
  - Use when: The user approved a batch of rewritten titles from an inventory sweep
  - Don't use when: Only one listing is changing — use ebay_revise_listing_content.`,
      inputSchema: {
        revisions: z
          .array(
            z.object({
              listing_system: z.enum(["legacy", "modern"]),
              item_id: z.string().optional(),
              sku: z.string().optional(),
              new_title: z.string().min(1).max(80),
            })
          )
          .min(1)
          .max(25),
        dry_run: dryRunField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        revisions: Array<{ listing_system: "legacy" | "modern"; item_id?: string; sku?: string; new_title: string }>;
        dry_run: boolean;
        response_format: ResponseFormat;
      }) => {
        refuseIfDisabled("bulk title revision");

        const cap = maxBulk();
        if (args.revisions.length > cap) {
          throw new Error(`Refused: ${args.revisions.length} revisions requested but the safety cap is ${cap}. Split into smaller batches.`);
        }

        const results: Array<{
          identifier: string;
          old_title: string;
          new_title: string;
          score_before: number;
          score_after: number;
          ok: boolean;
          error: string;
        }> = [];

        for (const rev of args.revisions) {
          const identifier = rev.listing_system === "legacy" ? rev.item_id ?? "" : rev.sku ?? "";
          let oldTitle = "";
          try {
            if (!identifier) throw new Error("Missing item_id or sku.");

            if (rev.listing_system === "legacy") {
              const detail = await tradingCall<{ Item?: { Title?: string } }>(
                "GetItem",
                `  <ItemID>${xmlEscape(identifier)}</ItemID>`
              );
              oldTitle = String(detail.Item?.Title ?? "");
              if (!args.dry_run) {
                await tradingCall(
                  "ReviseFixedPriceItem",
                  `<Item>\n  <ItemID>${xmlEscape(identifier)}</ItemID>\n  <Title>${xmlEscape(rev.new_title)}</Title>\n</Item>`
                );
              }
            } else {
              const item = await ebayRequest<{
                product?: { title?: string };
                condition?: string;
                availability?: unknown;
              }>(`/sell/inventory/v1/inventory_item/${encodeURIComponent(identifier)}`);
              oldTitle = item.product?.title ?? "";
              if (!args.dry_run) {
                await ebayRequest(`/sell/inventory/v1/inventory_item/${encodeURIComponent(identifier)}`, {
                  method: "PUT",
                  contentLanguage: true,
                  body: {
                    condition: item.condition,
                    availability: item.availability,
                    product: { ...item.product, title: rev.new_title },
                  },
                });
              }
            }

            results.push({
              identifier,
              old_title: oldTitle,
              new_title: rev.new_title,
              score_before: scoreTitle(oldTitle).score,
              score_after: scoreTitle(rev.new_title).score,
              ok: true,
              error: "",
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            results.push({
              identifier,
              old_title: oldTitle,
              new_title: rev.new_title,
              score_before: oldTitle ? scoreTitle(oldTitle).score : 0,
              score_after: scoreTitle(rev.new_title).score,
              ok: false,
              error: /title/i.test(message) && /sale|sold|revise/i.test(message)
                ? `${message} — eBay locks the title once a listing has had a sale. End and relist is the only way to change it.`
                : message,
            });
          }
        }

        const succeeded = results.filter((r) => r.ok).length;
        const gains = results.filter((r) => r.ok).map((r) => r.score_after - r.score_before);
        const avgGain = gains.length ? gains.reduce((a, b) => a + b, 0) / gains.length : 0;

        const structured = {
          dry_run: args.dry_run,
          requested: args.revisions.length,
          succeeded: args.dry_run ? 0 : succeeded,
          failed: args.dry_run ? 0 : results.length - succeeded,
          results,
          average_score_gain: Number(avgGain.toFixed(1)),
        };

        // During a dry run a failure means we could not read the CURRENT listing,
        // so the "before" column is blank and the preview is incomplete. Say so
        // rather than showing an empty cell that reads like an empty title.
        const unreadable = results.filter((r) => !r.ok);

        const md = [
          args.dry_run ? `# Title change preview — NOT applied` : `# Titles revised`,
          ``,
          args.dry_run
            ? `${args.revisions.length} listing(s) would change. Average title score gain **+${avgGain.toFixed(0)} points** across the ${results.length - unreadable.length} we could read. Nothing has been sent to eBay.`
            : `**${succeeded} succeeded**, ${results.length - succeeded} failed. Average score gain **+${avgGain.toFixed(0)} points**.`,
          ``,
          mdTable(
            ["Listing", "Current title", "New title", "Score", "Status"],
            results.map((r) => [
              r.identifier,
              r.ok ? r.old_title.slice(0, 40) + (r.old_title.length > 40 ? "…" : "") : "_could not read_",
              r.new_title.slice(0, 40) + (r.new_title.length > 40 ? "…" : ""),
              r.ok ? `${r.score_before} → ${r.score_after}` : `? → ${r.score_after}`,
              args.dry_run ? (r.ok ? "ready" : "**UNREADABLE**") : r.ok ? "OK" : `FAILED: ${r.error.slice(0, 60)}`,
            ])
          ),
          unreadable.length > 0
            ? `\n## ${args.dry_run ? "Could not read these listings" : "Failures"}\n\n` +
              unreadable.map((r) => `- **${r.identifier}**: ${r.error}`).join("\n") +
              (args.dry_run
                ? `\n\nThe preview above is incomplete for those. Resolve the errors before applying, or drop them from the batch.`
                : "")
            : "",
          args.dry_run ? `\nShow this table to the user. If approved, call again with \`dry_run: false\`.` : "",
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );
}

function previewResult(
  args: {
    listing_system: "legacy" | "modern";
    new_title?: string;
    item_specifics?: Record<string, string>;
    response_format: ResponseFormat;
  },
  identifier: string,
  currentTitle: string,
  currentAspects: Record<string, string[]>,
  warnings: string[]
) {
  const structured = {
    dry_run: true,
    applied: false,
    listing_system: args.listing_system,
    identifier,
    changes: {
      title: args.new_title ? { from: currentTitle, to: args.new_title } : null,
      item_specifics: args.item_specifics ?? null,
    },
    title_score: args.new_title
      ? { before: scoreTitle(currentTitle).score, after: scoreTitle(args.new_title).score }
      : null,
    warnings,
    message: "Dry run — nothing sent to eBay.",
  };

  const specRows = Object.entries(args.item_specifics ?? {}).map(([k, v]) => [
    k,
    (currentAspects[k] ?? []).join(", ") || "—",
    v,
  ]);

  const md = [
    `# Revision preview — NOT applied`,
    ``,
    args.new_title
      ? [
          `**Title**`,
          ``,
          `From: \`${currentTitle}\``,
          `To:   \`${args.new_title}\``,
          ``,
          `Score ${scoreTitle(currentTitle).score} → **${scoreTitle(args.new_title).score}**`,
        ].join("\n")
      : "",
    specRows.length > 0 ? `\n**Item specifics**\n\n` + mdTable(["Field", "Current", "New"], specRows) : "",
    ``,
    `Nothing has been sent to eBay. Show this to the user; if approved, call again with \`dry_run: false\`.`,
  ].join("\n");

  return toolResult(args.response_format, md, structured);
}
