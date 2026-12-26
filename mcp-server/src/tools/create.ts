/**
 * Listing creation: image upload, prerequisite provisioning, draft build, publish.
 *
 * The flow is deliberately split so a human sees the listing before it goes live:
 *
 *   ebay_upload_listing_images  -> eBay-hosted image URLs
 *   ebay_create_listing_draft   -> inventory item + UNPUBLISHED offer, returns a full preview
 *   ebay_publish_listing        -> makes it live (gated, dry-run by default)
 *
 * Worth knowing: an unpublished offer is NOT visible in Seller Hub. eBay confirms
 * listings created through the Inventory API "cannot be edited through Seller Hub."
 * So the review surface has to be the preview this server returns — there is no
 * eBay-native staging area to hand off to.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { HOSTS, MARKETPLACE_ID, ResponseFormat } from "../constants.js";
import { responseFormatField, dryRunField } from "../schemas.js";
import { ebayRequest } from "../services/client.js";
import { getUserToken } from "../services/auth.js";
import { guard, mdTable, toolResult, usd } from "../services/format.js";
import { scoreTitle } from "../domain/title.js";
import { assessVeroRisk } from "../domain/vero.js";

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const ALLOWED_IMAGE_EXT = [".jpg", ".jpeg", ".png", ".gif", ".bmp", ".tif", ".tiff", ".avif", ".heic", ".webp"];

interface MediaImageResponse {
  imageUrl?: string;
  maxDimensionImageUrl?: string;
  expirationDate?: string;
}

interface PolicyList {
  paymentPolicies?: Array<{ paymentPolicyId?: string; name?: string }>;
  returnPolicies?: Array<{ returnPolicyId?: string; name?: string; returnsAccepted?: boolean; returnPeriod?: { value?: number } }>;
  fulfillmentPolicies?: Array<{ fulfillmentPolicyId?: string; name?: string; handlingTime?: { value?: number } }>;
  total?: number;
}

function writesEnabled(): boolean {
  return String(process.env.EBAY_ALLOW_WRITES ?? "false").toLowerCase() === "true";
}

function refuseIfDisabled(action: string): void {
  if (!writesEnabled()) {
    throw new Error(
      `Refused: ${action} is a write operation and this server is running read-only. Set EBAY_ALLOW_WRITES=true in your .env file and restart to enable it. That switch is deliberately outside the model's reach.`
    );
  }
}

/**
 * Upload one image file to eBay Picture Services via the Commerce Media API.
 *
 * Note this replaced the Trading API's UploadSiteHostedPictures, which eBay is
 * decommissioning on 2026-09-30. Building on the old call would be dead code.
 */
async function uploadOne(path: string): Promise<MediaImageResponse & { file: string }> {
  const ext = extname(path).toLowerCase();
  if (!ALLOWED_IMAGE_EXT.includes(ext)) {
    throw new Error(
      `${basename(path)}: eBay does not accept "${ext}" images. Allowed: ${ALLOWED_IMAGE_EXT.join(", ")}. Animated GIFs are also rejected.`
    );
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(path);
  } catch {
    throw new Error(
      `Could not read "${path}". Give an absolute path to a file on the machine running this server — the server cannot see files that only exist in a chat.`
    );
  }

  if (buffer.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(
      `${basename(path)} is ${(buffer.byteLength / 1024 / 1024).toFixed(1)} MB. eBay's limit is about 12 MB — resize it and retry.`
    );
  }

  const token = await getUserToken();
  const form = new FormData();
  form.append("image", new Blob([new Uint8Array(buffer)]), basename(path));

  const res = await fetch(`${HOSTS.apim}/commerce/media/v1_beta/image/create_image_from_file`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });

  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 400);
    try {
      const parsed = JSON.parse(text) as { errors?: Array<{ message?: string; errorId?: number }> };
      detail = (parsed.errors ?? []).map((e) => `${e.message ?? ""} (${e.errorId ?? "?"})`).join("; ") || detail;
    } catch {
      /* keep raw */
    }
    throw new Error(
      `${basename(path)} upload failed (HTTP ${res.status}): ${detail}. Common causes: file over ~12 MB (error 190201), height + width over 15,000 px (190202), or an unsupported format (190203).`
    );
  }

  const data = JSON.parse(text) as MediaImageResponse;
  return { ...data, file: basename(path) };
}

export function registerCreateTools(server: McpServer): void {
  server.registerTool(
    "ebay_upload_listing_images",
    {
      title: "Upload Photos to eBay Picture Services",
      description: `Upload local image files to eBay and get back eBay-hosted URLs, which is the only form the listing APIs accept.

Give absolute paths to files on the machine running this server. The server cannot see images that exist only in a chat conversation — those must be saved to disk first.

eBay limits: about 12 MB per file; height + width combined must be under 15,000 px; at least 500 px on the longest side (eBay's picture policy); 24 images per listing. Accepted formats are JPG, PNG, GIF, BMP, TIFF, AVIF, HEIC and WEBP. Animated GIFs are rejected and animation is stripped.

Uploaded images EXPIRE if they are never attached to a listing. The response includes each image's expiration date — read it rather than assuming a fixed window, and note that eBay removed the API that used to extend them, so an expired image must simply be re-uploaded.

Rate limit: 50 uploads per 5 seconds, so this tool paces itself.

Args:
  - file_paths (string[], required): 1-24 absolute paths to image files
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "uploaded": number, "failed": number,
    "images": [ { "file": string, "image_url": string, "expiration_date": string } ],
    "errors": [ { "file": string, "error": string } ],
    "image_urls": string[]   // pass this straight into ebay_create_listing_draft
  }

Examples:
  - Use when: "Upload these sign photos" -> file_paths=['/Users/you/signs/sinclair-front.jpg', ...]
  - Don't use when: The images are only in this conversation — save them to disk first.`,
      inputSchema: {
        file_paths: z
          .array(z.string().min(1))
          .min(1)
          .max(24)
          .describe("Absolute paths to image files on the machine running this server"),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    guard(async (args: { file_paths: string[]; response_format: ResponseFormat }) => {
      const images: Array<{ file: string; image_url: string; expiration_date: string }> = [];
      const errors: Array<{ file: string; error: string }> = [];

      // Chunk to stay under the documented 50-POST-per-5-seconds ceiling.
      for (let i = 0; i < args.file_paths.length; i += 10) {
        const chunk = args.file_paths.slice(i, i + 10);
        const results = await Promise.allSettled(chunk.map(uploadOne));
        results.forEach((r, j) => {
          const path = chunk[j] ?? "";
          if (r.status === "fulfilled") {
            images.push({
              file: r.value.file,
              image_url: r.value.imageUrl ?? "",
              expiration_date: r.value.expirationDate ?? "",
            });
          } else {
            errors.push({ file: basename(path), error: String(r.reason?.message ?? r.reason) });
          }
        });
        if (i + 10 < args.file_paths.length) await new Promise((r) => setTimeout(r, 1200));
      }

      const structured = {
        uploaded: images.length,
        failed: errors.length,
        images,
        errors,
        image_urls: images.map((i) => i.image_url),
      };

      const md = [
        `# Uploaded ${images.length} of ${args.file_paths.length} images`,
        ``,
        images.length > 0
          ? mdTable(["File", "Expires"], images.map((i) => [i.file, i.expiration_date || "—"]))
          : "",
        errors.length > 0
          ? `\n## Failed\n\n` + errors.map((e) => `- **${e.file}**: ${e.error}`).join("\n")
          : "",
        images.length > 0
          ? `\n_These URLs expire if never attached to a listing. Use them in \`ebay_create_listing_draft\` before then._`
          : "",
      ].join("\n");

      return toolResult(args.response_format, md, structured);
    })
  );

  server.registerTool(
    "ebay_check_listing_prerequisites",
    {
      title: "Check Whether the Account Can Create Listings via API",
      description: `Verify everything that must exist before any listing can be created programmatically, and report exactly what is missing.

eBay requires four things, and a missing one produces a confusing failure at publish time rather than a clear error up front:
  1. Opt-in to the business policies program (this takes up to 24 hours to process, so it must be done well ahead)
  2. A payment policy
  3. A return policy
  4. A fulfillment (shipping) policy
  5. At least one inventory location

Run this once before your first listing, and again if publishing starts failing.

Args:
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "ready": boolean,
    "opted_into_business_policies": boolean,
    "payment_policies": [ { "id": string, "name": string } ],
    "return_policies": [ { "id": string, "name": string, "returns_accepted": boolean, "return_days": number } ],
    "fulfillment_policies": [ { "id": string, "name": string, "handling_days": number } ],
    "inventory_locations": [ { "key": string, "status": string } ],
    "missing": string[],
    "top_rated_plus_eligible": boolean,
    "next_steps": string[]
  }

Examples:
  - Use when: Before creating the first listing, or when publishing fails with a policy error
  - Don't use when: You just want to see existing listings.`,
      inputSchema: { response_format: responseFormatField },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args: { response_format: ResponseFormat }) => {
      const q = { marketplace_id: MARKETPLACE_ID };
      const safe = async <T>(fn: () => Promise<T>): Promise<T | null> => {
        try {
          return await fn();
        } catch {
          return null;
        }
      };

      const [programs, pay, ret, ful, loc] = await Promise.all([
        safe(() =>
          ebayRequest<{ programs?: Array<{ programType?: string }> }>(
            "/sell/account/v1/program/get_opted_in_programs"
          )
        ),
        safe(() => ebayRequest<PolicyList>("/sell/account/v1/payment_policy", { query: q })),
        safe(() => ebayRequest<PolicyList>("/sell/account/v1/return_policy", { query: q })),
        safe(() => ebayRequest<PolicyList>("/sell/account/v1/fulfillment_policy", { query: q })),
        safe(() =>
          ebayRequest<{ locations?: Array<{ merchantLocationKey?: string; merchantLocationStatus?: string }> }>(
            "/sell/inventory/v1/location",
            { query: { limit: 100 } }
          )
        ),
      ]);

      const optedIn = (programs?.programs ?? []).some((p) => p.programType === "SELLING_POLICY_MANAGEMENT");
      const paymentPolicies = (pay?.paymentPolicies ?? []).map((p) => ({ id: p.paymentPolicyId ?? "", name: p.name ?? "" }));
      const returnPolicies = (ret?.returnPolicies ?? []).map((p) => ({
        id: p.returnPolicyId ?? "",
        name: p.name ?? "",
        returns_accepted: p.returnsAccepted ?? false,
        return_days: p.returnPeriod?.value ?? 0,
      }));
      const fulfillmentPolicies = (ful?.fulfillmentPolicies ?? []).map((p) => ({
        id: p.fulfillmentPolicyId ?? "",
        name: p.name ?? "",
        handling_days: p.handlingTime?.value ?? 0,
      }));
      const locations = (loc?.locations ?? []).map((l) => ({
        key: l.merchantLocationKey ?? "",
        status: l.merchantLocationStatus ?? "",
      }));

      const missing: string[] = [];
      const nextSteps: string[] = [];
      if (!optedIn) {
        missing.push("Business policies opt-in");
        nextSteps.push(
          "Opt in to business policies with ebay_optin_business_policies. eBay takes up to 24 hours to process this, so do it now even if you are not listing yet — everything else is blocked until it completes."
        );
      }
      if (paymentPolicies.length === 0) { missing.push("Payment policy"); nextSteps.push("Create a payment policy in Seller Hub → Account → Business policies."); }
      if (returnPolicies.length === 0) { missing.push("Return policy"); nextSteps.push("Create a return policy. Make it 30-day free returns — that plus 1-day handling qualifies each listing for Top Rated Plus, which is a 10% discount on every final value fee."); }
      if (fulfillmentPolicies.length === 0) { missing.push("Fulfillment policy"); nextSteps.push("Create a shipping policy with same-day or 1-business-day handling, the other half of the Top Rated Plus requirement."); }
      if (locations.length === 0) { missing.push("Inventory location"); nextSteps.push("Create one with ebay_create_inventory_location — a postal code and country is enough."); }

      const trsEligible =
        returnPolicies.some((r) => r.returns_accepted && r.return_days >= 30) &&
        fulfillmentPolicies.some((f) => f.handling_days <= 1);

      if (!trsEligible && returnPolicies.length > 0 && fulfillmentPolicies.length > 0) {
        nextSteps.push(
          "None of your current policy combinations qualify for Top Rated Plus. You need a return policy of 30 days or longer with free returns AND a handling time of 1 business day or less. That combination is worth 10% off every final value fee."
        );
      }

      const ready = missing.length === 0;
      const structured = {
        ready,
        opted_into_business_policies: optedIn,
        payment_policies: paymentPolicies,
        return_policies: returnPolicies,
        fulfillment_policies: fulfillmentPolicies,
        inventory_locations: locations,
        missing,
        top_rated_plus_eligible: trsEligible,
        next_steps: nextSteps,
      };

      const md = [
        `# Listing prerequisites: ${ready ? "**READY**" : "**NOT READY**"}`,
        ``,
        mdTable(
          ["Requirement", "Status"],
          [
            ["Business policies opt-in", optedIn ? "OK" : "**MISSING**"],
            ["Payment policy", paymentPolicies.length > 0 ? `OK (${paymentPolicies.length})` : "**MISSING**"],
            ["Return policy", returnPolicies.length > 0 ? `OK (${returnPolicies.length})` : "**MISSING**"],
            ["Fulfillment policy", fulfillmentPolicies.length > 0 ? `OK (${fulfillmentPolicies.length})` : "**MISSING**"],
            ["Inventory location", locations.length > 0 ? `OK (${locations.length})` : "**MISSING**"],
            ["Top Rated Plus eligible policies", trsEligible ? "YES" : "no"],
          ]
        ),
        nextSteps.length > 0 ? `\n## Next steps\n\n` + nextSteps.map((s) => `- ${s}`).join("\n") : "",
      ].join("\n");

      return toolResult(args.response_format, md, structured);
    })
  );

  server.registerTool(
    "ebay_optin_business_policies",
    {
      title: "Opt In to eBay Business Policies",
      description: `Enroll the seller account in eBay's business policies program, which is a hard prerequisite for creating any listing through the Inventory API.

This takes up to 24 hours on eBay's side. Run it early. Re-run ebay_check_listing_prerequisites afterward to confirm it completed.

This is a one-time, account-level, non-destructive change — it enables a feature rather than modifying anything you already have. It still respects the read-only flag.

Args:
  - dry_run (boolean): Default TRUE
  - response_format ('markdown'|'json')

Returns JSON with schema:
  { "dry_run": boolean, "applied": boolean, "message": string }

Examples:
  - Use when: ebay_check_listing_prerequisites reports the opt-in is missing.`,
      inputSchema: { dry_run: dryRunField, response_format: responseFormatField },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args: { dry_run: boolean; response_format: ResponseFormat }) => {
      refuseIfDisabled("opting in to business policies");
      if (args.dry_run) {
        return toolResult(
          args.response_format,
          `# Dry run — nothing sent\n\nWould enroll the account in SELLING_POLICY_MANAGEMENT (eBay business policies). This is a one-time, non-destructive account setting required before any API listing can be created. eBay takes up to 24 hours to process it.\n\nCall again with \`dry_run: false\` to proceed.`,
          { dry_run: true, applied: false, message: "Not sent." }
        );
      }

      await ebayRequest("/sell/account/v1/program/opt_in", {
        method: "POST",
        body: { programType: "SELLING_POLICY_MANAGEMENT" },
      });

      return toolResult(
        args.response_format,
        `# Opt-in submitted\n\neBay takes up to 24 hours to process this. Run \`ebay_check_listing_prerequisites\` tomorrow to confirm it went through before trying to create a listing.`,
        { dry_run: false, applied: true, message: "Opt-in submitted; allow up to 24 hours." }
      );
    })
  );

  server.registerTool(
    "ebay_create_inventory_location",
    {
      title: "Create an Inventory Location",
      description: `Create the warehouse location every listing must reference. A postal code and country is the minimum eBay accepts.

The location key is permanent once set and cannot be changed, so pick something durable like "main" or "home-warehouse".

Args:
  - location_key (string, required): Your identifier, max 36 chars, permanent
  - postal_code (string, required): e.g. '20601'
  - country (string): Two-letter code, default 'US'
  - city, state (string, optional)
  - dry_run (boolean): Default TRUE
  - response_format ('markdown'|'json')

Returns JSON with schema:
  { "dry_run": boolean, "applied": boolean, "location_key": string, "message": string }

Examples:
  - Use when: ebay_check_listing_prerequisites reports no inventory location.`,
      inputSchema: {
        location_key: z.string().min(1).max(36).describe("Permanent identifier for this location"),
        postal_code: z.string().min(3).max(12).describe("Postal code"),
        country: z.string().length(2).default("US").describe("Two-letter country code"),
        city: z.string().optional(),
        state: z.string().optional().describe("State or province"),
        dry_run: dryRunField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        location_key: string;
        postal_code: string;
        country: string;
        city?: string;
        state?: string;
        dry_run: boolean;
        response_format: ResponseFormat;
      }) => {
        refuseIfDisabled("creating an inventory location");

        const body = {
          location: {
            address: {
              postalCode: args.postal_code,
              country: args.country,
              ...(args.city ? { city: args.city } : {}),
              ...(args.state ? { stateOrProvince: args.state } : {}),
            },
          },
          locationTypes: ["WAREHOUSE"],
          merchantLocationStatus: "ENABLED",
        };

        if (args.dry_run) {
          return toolResult(
            args.response_format,
            `# Dry run — nothing sent\n\nWould create location **${args.location_key}**:\n\n\`\`\`json\n${JSON.stringify(body, null, 2)}\n\`\`\`\n\nThe key is permanent once created. Call again with \`dry_run: false\` to proceed.`,
            { dry_run: true, applied: false, location_key: args.location_key, message: "Not sent." }
          );
        }

        await ebayRequest(`/sell/inventory/v1/location/${encodeURIComponent(args.location_key)}`, {
          method: "POST",
          body,
          contentLanguage: true,
        });

        return toolResult(
          args.response_format,
          `# Location created\n\n**${args.location_key}** is ready to use as \`merchant_location_key\` when creating listings.`,
          { dry_run: false, applied: true, location_key: args.location_key, message: "Created." }
        );
      }
    )
  );

  server.registerTool(
    "ebay_create_listing_draft",
    {
      title: "Build a Listing (Staged, Not Live)",
      description: `Create a complete eBay listing as an UNPUBLISHED offer and return a full preview for human review. Nothing goes live until ebay_publish_listing is called separately.

The preview includes a title quality score, a VeRO intellectual-property risk assessment, and the item specifics you supplied, so the human reviewing it can catch problems before they become policy violations.

IMPORTANT: an unpublished offer does NOT appear in Seller Hub. eBay confirms Inventory-API listings "cannot be edited through Seller Hub." The preview this tool returns IS the review surface — present it to the user in full and get explicit approval before publishing.

Run ebay_check_listing_prerequisites first if you have never listed through the API.

Args:
  - sku (string, required): Your own identifier, max 50 chars, must be unique
  - title (string, required): Max 80 characters
  - description (string, required): The listing description; basic HTML allowed
  - category_id (string, required): From ebay_suggest_category
  - price (number, required): Asking price in USD
  - image_urls (string[], required): eBay-hosted URLs from ebay_upload_listing_images
  - condition (string): e.g. 'USED_EXCELLENT'. Default 'USED_EXCELLENT'.
  - item_specifics (object): Name to value map, e.g. { "Brand": "Sinclair", "Original/Reproduction": "Original" }
  - quantity (number): Default 1
  - merchant_location_key, payment_policy_id, return_policy_id, fulfillment_policy_id (string): From ebay_check_listing_prerequisites
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "sku": string, "offer_id": string, "status": "UNPUBLISHED",
    "preview": { "title": string, "price": number, "category_id": string,
                 "condition": string, "image_count": number, "item_specifics": object },
    "title_score": { "score": number, "suggestions": string[] },
    "vero_risk": { "risk_level": string, "score": number, "required_actions": string[] },
    "warnings": string[],
    "next_step": string
  }

Examples:
  - Use when: The user has approved a listing you drafted and you are ready to stage it
  - Don't use when: You have not uploaded images yet — do that first.`,
      inputSchema: {
        sku: z.string().min(1).max(50).describe("Your own unique identifier for this item"),
        title: z.string().min(1).max(80).describe("Listing title, 80 characters maximum"),
        description: z.string().min(1).max(500000).describe("Listing description"),
        category_id: z.string().min(1).describe("eBay category ID"),
        price: z.number().min(0.01).describe("Asking price in USD"),
        image_urls: z.array(z.string().url()).min(1).max(24).describe("eBay-hosted image URLs"),
        condition: z.string().default("USED_EXCELLENT").describe("eBay condition enum"),
        item_specifics: z.record(z.string()).default({}).describe("Item specifics as a name-to-value map"),
        quantity: z.number().int().min(1).default(1),
        merchant_location_key: z.string().optional(),
        payment_policy_id: z.string().optional(),
        return_policy_id: z.string().optional(),
        fulfillment_policy_id: z.string().optional(),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        sku: string;
        title: string;
        description: string;
        category_id: string;
        price: number;
        image_urls: string[];
        condition: string;
        item_specifics: Record<string, string>;
        quantity: number;
        merchant_location_key?: string;
        payment_policy_id?: string;
        return_policy_id?: string;
        fulfillment_policy_id?: string;
        response_format: ResponseFormat;
      }) => {
        refuseIfDisabled("creating a listing draft");

        const warnings: string[] = [];
        const titleScore = scoreTitle(args.title);
        const vero = assessVeroRisk({
          title: args.title,
          description: args.description,
          originalOrReproduction: args.item_specifics["Original/Reproduction"],
          ownPhotosOnly: true,
          ownDescriptionText: true,
        });

        if (titleScore.score < 60) warnings.push(`Title scores only ${titleScore.score}/100 — see the suggestions before publishing.`);
        if (vero.riskLevel === "high" || vero.riskLevel === "elevated") {
          warnings.push(`VeRO risk is ${vero.riskLevel.toUpperCase()} — review the required actions before publishing.`);
        }
        if (!args.item_specifics["Original/Reproduction"]) {
          warnings.push('The "Original/Reproduction" item specific is not set. It is the single most important field in this category and buyers filter on it.');
        }
        if (args.image_urls.length < 8) {
          warnings.push(`Only ${args.image_urls.length} images. eBay allows 24 free, and porcelain sign buyers expect the back, the grommets and every chip.`);
        }

        // Step 1: the inventory item carries title, description, aspects and images.
        const aspects: Record<string, string[]> = {};
        for (const [k, v] of Object.entries(args.item_specifics)) if (k && v) aspects[k] = [v];

        await ebayRequest(`/sell/inventory/v1/inventory_item/${encodeURIComponent(args.sku)}`, {
          method: "PUT",
          contentLanguage: true,
          body: {
            condition: args.condition,
            availability: { shipToLocationAvailability: { quantity: args.quantity } },
            product: {
              title: args.title,
              description: args.description,
              aspects,
              imageUrls: args.image_urls,
            },
          },
        });

        // Step 2: the offer carries price, category, policies and location.
        const offerBody: Record<string, unknown> = {
          sku: args.sku,
          marketplaceId: MARKETPLACE_ID,
          format: "FIXED_PRICE",
          listingDuration: "GTC",
          categoryId: args.category_id,
          availableQuantity: args.quantity,
          listingDescription: args.description,
          pricingSummary: { price: { currency: "USD", value: args.price.toFixed(2) } },
        };
        if (args.merchant_location_key) offerBody.merchantLocationKey = args.merchant_location_key;
        const policies: Record<string, string> = {};
        if (args.payment_policy_id) policies.paymentPolicyId = args.payment_policy_id;
        if (args.return_policy_id) policies.returnPolicyId = args.return_policy_id;
        if (args.fulfillment_policy_id) policies.fulfillmentPolicyId = args.fulfillment_policy_id;
        if (Object.keys(policies).length > 0) offerBody.listingPolicies = policies;

        const offer = await ebayRequest<{ offerId?: string; warnings?: Array<{ message?: string }> }>(
          "/sell/inventory/v1/offer",
          { method: "POST", body: offerBody, contentLanguage: true }
        );

        for (const w of offer.warnings ?? []) if (w.message) warnings.push(`eBay warning: ${w.message}`);

        const structured = {
          sku: args.sku,
          offer_id: offer.offerId ?? "",
          status: "UNPUBLISHED" as const,
          preview: {
            title: args.title,
            price: args.price,
            category_id: args.category_id,
            condition: args.condition,
            image_count: args.image_urls.length,
            item_specifics: args.item_specifics,
          },
          title_score: { score: titleScore.score, suggestions: titleScore.suggestions },
          vero_risk: {
            risk_level: vero.riskLevel,
            score: vero.score,
            required_actions: vero.requiredActions,
          },
          warnings,
          next_step:
            "Show this preview to the user. Only after explicit approval, call ebay_publish_listing with this offer_id.",
        };

        const md = [
          `# Listing staged — NOT live yet`,
          ``,
          `**${args.title}**`,
          ``,
          mdTable(
            ["Field", "Value"],
            [
              ["SKU", args.sku],
              ["Offer ID", offer.offerId ?? "—"],
              ["Price", usd(args.price)],
              ["Category", args.category_id],
              ["Condition", args.condition],
              ["Photos", String(args.image_urls.length)],
              ["Title score", `${titleScore.score}/100`],
              ["VeRO risk", vero.riskLevel.toUpperCase()],
            ]
          ),
          ``,
          `## Item specifics`,
          ``,
          Object.keys(args.item_specifics).length > 0
            ? mdTable(["Field", "Value"], Object.entries(args.item_specifics))
            : "_None set._",
          warnings.length > 0 ? `\n## Warnings\n\n` + warnings.map((w) => `- ${w}`).join("\n") : "",
          vero.requiredActions.length > 0
            ? `\n## VeRO required actions\n\n` + vero.requiredActions.map((a) => `- ${a}`).join("\n")
            : "",
          titleScore.suggestions.length > 0
            ? `\n## Title improvements\n\n` + titleScore.suggestions.map((s) => `- ${s}`).join("\n")
            : "",
          ``,
          `---`,
          ``,
          `**This is not live.** eBay does not show unpublished offers in Seller Hub, so this preview is the only review surface. Get the user's explicit approval, then call \`ebay_publish_listing\` with offer ID \`${offer.offerId ?? ""}\`.`,
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_publish_listing",
    {
      title: "Publish a Staged Listing (Makes It Live)",
      description: `Publish a previously staged offer, making it a live eBay listing visible to buyers.

THIS IS THE POINT OF NO RETURN. After this call the listing is public and can be purchased.

Only call this after the human has seen the preview from ebay_create_listing_draft and explicitly said to publish. Never call it on your own initiative, and never as an automatic follow-on to creating the draft.

Args:
  - offer_id (string, required): From ebay_create_listing_draft
  - dry_run (boolean): Default TRUE. Set false only with explicit human approval.
  - response_format ('markdown'|'json')

Returns JSON with schema:
  { "dry_run": boolean, "published": boolean, "offer_id": string,
    "listing_id": string, "listing_url": string, "warnings": string[] }

Examples:
  - Use when: The user has reviewed the draft and said "publish it"
  - Don't use when: You just created the draft and no human has looked at it.`,
      inputSchema: {
        offer_id: z.string().min(1).describe("The offer ID returned by ebay_create_listing_draft"),
        dry_run: dryRunField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    guard(async (args: { offer_id: string; dry_run: boolean; response_format: ResponseFormat }) => {
      refuseIfDisabled("publishing a listing");

      if (args.dry_run) {
        const offer = await ebayRequest<{
          sku?: string;
          pricingSummary?: { price?: { value?: string } };
          status?: string;
        }>(`/sell/inventory/v1/offer/${encodeURIComponent(args.offer_id)}`);

        return toolResult(
          args.response_format,
          `# Dry run — not published\n\nWould publish offer **${args.offer_id}** (SKU ${offer.sku ?? "—"}, ${usd(Number(offer.pricingSummary?.price?.value ?? 0))}), making it a live listing anyone can buy.\n\nConfirm with the user, then call again with \`dry_run: false\`.`,
          { dry_run: true, published: false, offer_id: args.offer_id, listing_id: "", listing_url: "", warnings: [] }
        );
      }

      const result = await ebayRequest<{ listingId?: string; warnings?: Array<{ message?: string }> }>(
        `/sell/inventory/v1/offer/${encodeURIComponent(args.offer_id)}/publish`,
        { method: "POST", contentLanguage: true }
      );

      const listingId = result.listingId ?? "";
      const url = listingId ? `https://www.ebay.com/itm/${listingId}` : "";
      const warnings = (result.warnings ?? []).map((w) => w.message ?? "").filter(Boolean);

      return toolResult(
        args.response_format,
        [
          `# Listing is live`,
          ``,
          `Item ID **${listingId}**`,
          url ? `\n${url}` : "",
          warnings.length > 0 ? `\n## eBay warnings\n\n` + warnings.map((w) => `- ${w}`).join("\n") : "",
        ].join("\n"),
        {
          dry_run: false,
          published: true,
          offer_id: args.offer_id,
          listing_id: listingId,
          listing_url: url,
          warnings,
        }
      );
    })
  );
}
