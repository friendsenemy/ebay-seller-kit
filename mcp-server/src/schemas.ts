/** Reusable Zod fragments shared across tool input schemas. */

import { z } from "zod";
import { ResponseFormat } from "./constants.js";

export const responseFormatField = z
  .nativeEnum(ResponseFormat)
  .default(ResponseFormat.MARKDOWN)
  .describe("Output format: 'markdown' for human-readable, 'json' for machine-readable");

export const limitField = (max = 200, def = 50) =>
  z.number().int().min(1).max(max).default(def).describe(`Maximum results to return (1-${max})`);

export const offsetField = z
  .number()
  .int()
  .min(0)
  .default(0)
  .describe("Number of results to skip, for paging through large result sets");

export const daysBackField = (def = 90, max = 730) =>
  z
    .number()
    .int()
    .min(1)
    .max(max)
    .default(def)
    .describe(`How many days back to look (1-${max}, default ${def})`);

export const storeTierField = z
  .enum(["none", "starter", "basic", "premium", "anchor"])
  .default("basic")
  .describe(
    "eBay Store subscription tier. Drives the final value fee: 'basic' and above pay 12.7% up to $2,500 then 2.35%; 'none' and 'starter' pay 13.6% up to $7,500 then 2.35%."
  );

export const sellerStandardField = z
  .enum(["top_rated_plus", "above_standard", "below_standard", "very_high_inad"])
  .default("above_standard")
  .describe(
    "Seller standard. 'top_rated_plus' takes 10% off the final value fee; 'below_standard' adds 6 percentage points; 'very_high_inad' adds 5 percentage points."
  );

/** The cost inputs shared by every profit-math tool. */
export const costFields = {
  cogs: z.number().min(0).default(0).describe("What you paid for the item"),
  shipping_label_cost: z
    .number()
    .min(0)
    .default(0)
    .describe("What the shipping label costs you. Porcelain sign guide: ~$15 small plate, ~$145 a crated 30\" DSP, ~$350 at 42\"."),
  shipping_charged_to_buyer: z
    .number()
    .min(0)
    .default(0)
    .describe("Shipping you charge the buyer. Use 0 for free shipping, which is also a positive Best Match signal."),
  packing_cost: z.number().min(0).default(0).describe("Crating and packing materials"),
  insurance_cost: z
    .number()
    .min(0)
    .default(0)
    .describe("Insurance cost. Leave at 0 to auto-estimate ShipCover at ~1.5% of value with a $1.70 floor."),
  other_costs: z.number().min(0).default(0).describe("Any other per-item cost"),
  ad_rate_pct: z
    .number()
    .min(0)
    .max(100)
    .default(6)
    .describe("Promoted Listings ad rate as a percent of the total sale. Minimum is 2%. Charged only when the item sells within 30 days of a click."),
  sales_tax_pct: z
    .number()
    .min(0)
    .max(20)
    .default(6.5)
    .describe(
      "Average buyer sales tax percent. eBay collects and remits this, but it still counts toward the final value fee base, so it costs you real money."
    ),
  international: z
    .boolean()
    .default(false)
    .describe("Whether the buyer is international, which adds the 1.65% cross-border fee. Waived if you offer eBay International Shipping."),
  store_tier: storeTierField,
  seller_standard: sellerStandardField,
};

export const dryRunField = z
  .boolean()
  .default(true)
  .describe(
    "SAFETY: when true (the default) nothing is sent to eBay — you get back exactly what would change. Set to false only after the user has reviewed and explicitly approved the change."
  );
