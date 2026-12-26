#!/usr/bin/env node
/**
 * ebay-mcp-server
 *
 * An MCP server for a single eBay seller's store. Deliberately narrow: ~41
 * workflow-shaped tools rather than a 1:1 mirror of eBay's ~270 REST
 * endpoints, because a tool list that costs 50,000 tokens to load is a tax on
 * every request and a source of mis-selection.
 *
 * Read tools cover listings, orders, true per-order fees, traffic, ads, and
 * competitor research. Write tools are gated behind an env flag and default to
 * dry-run. Pricing tools run locally with no API call at all.
 *
 * Transport is stdio, so it runs as a subprocess of the MCP client and never
 * opens a network port. Logging goes to stderr — stdout is the protocol channel.
 */

import { PROFILE } from "./bootstrap.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { registerPricingTools } from "./tools/pricing.js";
import { registerListingTools } from "./tools/listings.js";
import { registerFinanceTools } from "./tools/finances.js";
import { registerPerformanceTools } from "./tools/performance.js";
import { registerResearchTools } from "./tools/research.js";
import { registerWriteTools } from "./tools/writes.js";
import { registerCreateTools } from "./tools/create.js";
import { registerReviseTools } from "./tools/revise.js";
import { registerProtectTools } from "./tools/protect.js";
import { registerBatchTools } from "./tools/batch.js";

// One process = one eBay account. PROFILE was activated in bootstrap.ts before anything else loaded.

const VERSION = "1.0.0";

function log(message: string): void {
  // stdout carries the MCP protocol. Never write anything but JSON-RPC there.
  process.stderr.write(`[ebay-mcp-server] ${message}\n`);
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stdout.write(
      [
        `ebay-mcp-server v${VERSION}`,
        ``,
        `An MCP server for an eBay seller store. Runs over stdio.`,
        ``,
        `Setup:`,
        `  EBAY_PROFILE=<name> npm run setup   OAuth wizard — writes ~/.ebay-seller-kit/profiles/<name>/.env`,
        `  npm run build      Compile TypeScript`,
        `  npm start          Run the server (normally your MCP client does this)`,
        ``,
        `Profile .env (one per eBay account):`,
        `  EBAY_CLIENT_ID           Production App ID from developer.ebay.com`,
        `  EBAY_CLIENT_SECRET       Production Cert ID`,
        `  EBAY_REFRESH_TOKEN       From the consent flow; lasts 18 months`,
        `  EBAY_SELLER_USERNAME     Your eBay username`,
        `  EBAY_MARKETPLACE_ID      Default EBAY_US`,
        `  EBAY_ALLOW_WRITES        Default false — writes refused unless "true"`,
        `  EBAY_MAX_BULK_WRITES     Default 25`,
        ``,
      ].join("\n")
    );
    return;
  }

  const server = new McpServer(
    { name: `ebay-${PROFILE.name}`, version: VERSION },
    {
      instructions: [
        `This server is connected to exactly ONE eBay seller account, profile "${PROFILE.name}". It has no access to,`,
        "and must never mention, compare with, or carry information from any other eBay account, profile or store.",
        "Treat every fact you learn here as belonging to this account only.",
        "",
        "Orientation: start with ebay_get_seller_standards and ebay_get_funds_summary for account context, then",
        "ebay_list_my_listings for the store picture and ebay_get_order_earnings for real financial performance.",
        "",
        "Seven things to keep in mind:",
        "",
        "1. RATE LIMITS. The Sell Analytics traffic report allows only 100 calls per day for the whole application,",
        "   which is 20x to 20,000x tighter than every other eBay API. Batch listing IDs into one call; never loop.",
        "",
        "2. SOLD DATA IS NOT AVAILABLE. eBay's Buy Marketplace Insights API (sold prices) is a Limited Release closed",
        "   to individual sellers, and Terapeak has no API. ebay_search_marketplace returns ACTIVE listings only.",
        "   For sold comps, direct the user to Terapeak in Seller Hub, which is free and shows accepted Best Offer",
        "   prices. Do not present asking prices as if they were sold prices.",
        "",
        "3. WRITES ARE GATED. Write tools are refused entirely unless the user has set EBAY_ALLOW_WRITES=true, and",
        "   they default to dry_run=true. Always run a dry run first, show the diff, and only pass dry_run=false",
        "   after the user has explicitly approved that specific change. Never set dry_run=false on your own",
        "   initiative — these tools modify live listings on a real storefront.",
        "",
        "4. PUBLISHING IS A SEPARATE, HUMAN-APPROVED STEP. ebay_create_listing_draft stages a listing and returns a",
        "   full preview; ebay_publish_listing makes it public. eBay does NOT show unpublished offers in Seller Hub,",
        "   so the preview you return IS the only review surface. Present it in full — title, price, item specifics,",
        "   title score, VeRO risk — and wait for explicit approval. Never chain publish onto draft automatically.",
        "",
        "5. TWO INCOMPATIBLE LISTING SYSTEMS. Listings created on eBay's website are 'legacy' and are invisible to",
        "   the modern Inventory API; listings this server creates are 'modern'. They cannot be edited by each",
        "   other's tools. An established seller's existing inventory is almost entirely legacy — when revising",
        "   something the user already had, default to listing_system='legacy' with an item_id.",
        "",
        "6. SOME PROTECTION IS MANUAL AND YOU MUST SAY SO. eBay decommissioned the Compliance API on 2026-03-30, so",
        "   listing policy violations cannot be read by any API. There is no seller-side VeRO API at all: takedowns",
        "   against the user cannot be listed or appealed programmatically, arrive only by email, and eBay honors them",
        "   'even if the item is genuine'. Use ebay_assess_vero_risk for prevention, and be straight with the user",
        "   that detection and appeal are outside what any tool can do.",
        "",
        "7. BULK INTAKE. For many listings at once: ebay_scan_listing_folder to group the folder and surface",
        "   problems, then ebay_preview_listing_photos per SKU so you can actually SEE each sign before writing",
        "   its listing (that step needs eyes and cannot be skipped), then ebay_batch_upload_images,",
        "   ebay_batch_create_drafts, and finally ebay_batch_publish on only the approved subset. Prefer one",
        "   review sheet covering the whole batch over twenty separate approvals.",
        "",
        "Category note (applies only if this store sells vintage signs): a large share of active listings are reproductions priced",
        "around $115 while originals of the same design sell for many multiples. Never infer value from an active",
        "listing price without checking the seller and the Original/Reproduction item specific. A reproduction",
        "bearing a live trademark is the highest-risk listing type there is — screen it before publishing.",
      ].join("\n"),
    }
  );

  // Local math and listing-quality tools. No credentials required — these work
  // before OAuth is configured, which makes the server useful from minute one.
  registerPricingTools(server);

  // Read tools.
  registerListingTools(server);
  registerFinanceTools(server);
  registerPerformanceTools(server);
  registerResearchTools(server);

  // Account protection: health metrics, disputes, returns, VeRO screening.
  registerProtectTools(server);

  // Write tools. Always registered so the model can explain why they are
  // refused, rather than silently lacking the capability.
  registerWriteTools(server);
  registerCreateTools(server);
  registerReviseTools(server);

  // Bulk intake: folder scan, photo previews, batched upload/draft/publish.
  registerBatchTools(server);

  const writesOn = String(process.env.EBAY_ALLOW_WRITES ?? "false").toLowerCase() === "true";
  const hasCreds = Boolean(process.env.EBAY_CLIENT_ID && process.env.EBAY_CLIENT_SECRET);
  const hasToken = Boolean(process.env.EBAY_REFRESH_TOKEN);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  log(`v${VERSION} ready over stdio — profile ${PROFILE.name}`);
  if (!PROFILE.found) log(`no .env for this profile yet — run setup with EBAY_PROFILE=${PROFILE.name}`);
  log(`credentials: ${hasCreds ? "loaded" : "MISSING — run `npm run setup`"}`);
  log(`user token: ${hasToken ? "loaded" : "MISSING — Sell API tools will fail until you run `npm run setup`"}`);
  log(`writes: ${writesOn ? "ENABLED (dry-run still defaults on)" : "disabled (read-only)"}`);
}

main().catch((error: unknown) => {
  log(`fatal: ${error instanceof Error ? error.stack || error.message : String(error)}`);
  process.exit(1);
});
