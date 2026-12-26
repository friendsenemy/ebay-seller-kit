/**
 * Pricing and listing-quality tools. These run entirely locally — no eBay API
 * call, no rate limit, no credentials needed. They work even before OAuth is set up.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ResponseFormat } from "../constants.js";
import { costFields, responseFormatField } from "../schemas.js";
import {
  assessShipping,
  computeEconomics,
  solveMinimumPrice,
  standardLabel,
  tierLabel,
} from "../domain/fees.js";
import { composeTitle, scoreTitle } from "../domain/title.js";
import { guard, mdTable, toolResult, usd } from "../services/format.js";
import type { FeeInputs, SellerStandard, StoreTier } from "../types.js";

interface CostArgs {
  cogs: number;
  shipping_label_cost: number;
  shipping_charged_to_buyer: number;
  packing_cost: number;
  insurance_cost: number;
  other_costs: number;
  ad_rate_pct: number;
  sales_tax_pct: number;
  international: boolean;
  store_tier: StoreTier;
  seller_standard: SellerStandard;
}

function toFeeInputs(a: CostArgs, itemPrice: number): FeeInputs {
  return {
    itemPrice,
    cogs: a.cogs,
    shippingLabelCost: a.shipping_label_cost,
    shippingChargedToBuyer: a.shipping_charged_to_buyer,
    packingCost: a.packing_cost,
    insuranceCost: a.insurance_cost,
    // A zero insurance input means "estimate it from the item price", which the
    // fee engine must do per-evaluation so the price solver converges correctly.
    autoInsurance: a.insurance_cost <= 0,
    otherCosts: a.other_costs,
    adRatePct: a.ad_rate_pct,
    salesTaxPct: a.sales_tax_pct,
    international: a.international,
    storeTier: a.store_tier,
    sellerStandard: a.seller_standard,
  };
}

export function registerPricingTools(server: McpServer): void {
  server.registerTool(
    "ebay_calculate_profit_floor",
    {
      title: "Calculate Minimum List Price for a Target Profit",
      description: `Solve for the lowest item price that still clears a target net profit after every eBay fee and every real cost.

Built for a seller whose rule is "$100 net or I don't sell it." Returns the minimum list price, a full line-by-line breakdown at that price, the break-even price, and a table of price points at other profit targets so you can set Best Offer auto-decline and auto-accept thresholds.

The fee model applies eBay's 2026 US schedule for Antiques and Collectibles, and correctly charges the final value fee on item price + shipping collected + sales tax. Sales tax that eBay collects and remits still inflates your fee base — most calculators miss this and understate fees.

Args:
  - target_profit (number): Net profit you require, in dollars (default 100)
  - cogs (number): What you paid for the item
  - shipping_label_cost (number): What the label costs you
  - shipping_charged_to_buyer (number): 0 for free shipping
  - packing_cost, insurance_cost, other_costs (number): Additional costs. Leave insurance at 0 to auto-estimate ShipCover.
  - ad_rate_pct (number): Promoted Listings rate, percent of total sale (default 6)
  - sales_tax_pct (number): Average buyer sales tax percent (default 6.5)
  - international (boolean): Adds the 1.65% cross-border fee
  - store_tier ('none'|'starter'|'basic'|'premium'|'anchor'): default 'basic'
  - seller_standard ('top_rated_plus'|'above_standard'|'below_standard'|'very_high_inad'): default 'above_standard'
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "minimum_price": number,       // list at or above this to hit the target
    "target_profit": number,
    "break_even_price": number,    // below this you pay eBay for the privilege
    "suggested_auto_decline": number,
    "suggested_auto_accept": number,
    "at_minimum_price": {          // full breakdown at minimum_price
      "item_price": number, "shipping_collected": number, "sales_tax": number,
      "total_sale": number, "final_value_fee": number, "per_order_fee": number,
      "ad_fee": number, "international_fee": number, "ebay_fees_total": number,
      "costs_total": number, "net_profit": number,
      "take_rate_pct": number, "margin_pct": number
    },
    "price_ladder": [ { "target": number, "price": number, "net": number, "take_rate_pct": number } ]
  }

Examples:
  - Use when: "What do I need to list this Sinclair sign at to clear $100?" -> target_profit=100, cogs=150, shipping_label_cost=145
  - Use when: "What's my floor if I go Top Rated Plus?" -> seller_standard='top_rated_plus'
  - Don't use when: You want the profit at a price you already know — use ebay_analyze_price instead.`,
      inputSchema: {
        target_profit: z
          .number()
          .min(0)
          .default(100)
          .describe("Net profit required, in dollars, after all eBay fees and costs"),
        ...costFields,
        response_format: responseFormatField,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guard(async (args: CostArgs & { target_profit: number; response_format: ResponseFormat }) => {
      const base = toFeeInputs(args, 0);
      const minimum = solveMinimumPrice(args.target_profit, base);
      const breakEven = solveMinimumPrice(0, base);
      const e = computeEconomics(toFeeInputs(args, minimum));

      const ladderTargets = [0, 50, 100, 150, 200, 300, 500];
      const ladder = ladderTargets.map((t) => {
        const p = solveMinimumPrice(t, base);
        const ec = computeEconomics(toFeeInputs(args, p));
        return {
          target: t,
          price: Number(p.toFixed(2)),
          net: Number(ec.netProfit.toFixed(2)),
          take_rate_pct: Number(ec.takeRatePct.toFixed(1)),
        };
      });

      const structured = {
        minimum_price: Number(minimum.toFixed(2)),
        target_profit: args.target_profit,
        break_even_price: Number(breakEven.toFixed(2)),
        suggested_auto_decline: Number(minimum.toFixed(2)),
        suggested_auto_accept: Number((minimum * 1.08).toFixed(2)),
        store_tier: tierLabel(args.store_tier),
        seller_standard: standardLabel(args.seller_standard),
        at_minimum_price: {
          item_price: Number(e.itemPrice.toFixed(2)),
          shipping_collected: Number(e.shippingCollected.toFixed(2)),
          sales_tax: Number(e.salesTax.toFixed(2)),
          total_sale: Number(e.totalSale.toFixed(2)),
          final_value_fee: Number(e.finalValueFee.toFixed(2)),
          per_order_fee: Number(e.perOrderFee.toFixed(2)),
          ad_fee: Number(e.adFee.toFixed(2)),
          international_fee: Number(e.internationalFee.toFixed(2)),
          ebay_fees_total: Number(e.ebayFeesTotal.toFixed(2)),
          costs_total: Number(e.costsTotal.toFixed(2)),
          net_profit: Number(e.netProfit.toFixed(2)),
          take_rate_pct: Number(e.takeRatePct.toFixed(1)),
          margin_pct: Number(e.marginPct.toFixed(1)),
        },
        price_ladder: ladder,
      };

      const md = [
        `# Minimum list price: **${usd(minimum)}**`,
        ``,
        `To net ${usd(args.target_profit)} on a ${tierLabel(args.store_tier)} store as ${standardLabel(args.seller_standard)}.`,
        ``,
        `## Breakdown at ${usd(minimum)}`,
        ``,
        mdTable(
          ["Line", "Amount"],
          [
            ["Item price", usd(e.itemPrice)],
            ["Shipping collected", usd(e.shippingCollected)],
            ["Sales tax (inside the fee base)", usd(e.salesTax)],
            ["**Total sale — eBay's fee base**", `**${usd(e.totalSale)}**`],
            ["Final value fee", usd(-e.finalValueFee)],
            ["Per-order fee", usd(-e.perOrderFee)],
            ["Promoted Listings", usd(-e.adFee)],
            ...(e.internationalFee > 0 ? [["International fee", usd(-e.internationalFee)]] : []),
            ["Shipping label", usd(-e.shippingLabel)],
            ["Packing", usd(-e.packing)],
            ["Insurance", usd(-e.insurance)],
            ["Cost of goods", usd(-e.cogs)],
            ...(e.otherCosts > 0 ? [["Other", usd(-e.otherCosts)]] : []),
            ["**Net profit**", `**${usd(e.netProfit)}**`],
            ["eBay take rate", `${e.takeRatePct.toFixed(1)}% of total sale`],
            ["Margin on list price", `${e.marginPct.toFixed(1)}%`],
          ]
        ),
        ``,
        `## Offer thresholds`,
        ``,
        `Break-even is **${usd(breakEven)}** — below that you are paying eBay for the privilege.`,
        `Set Best Offer auto-decline at **${usd(minimum)}** and auto-accept around **${usd(minimum * 1.08)}**.`,
        ``,
        `## Price ladder`,
        ``,
        mdTable(
          ["Profit target", "Minimum price", "Net", "eBay take"],
          ladder.map((r) => [
            usd(r.target) + (r.target === args.target_profit ? " ← your floor" : ""),
            usd(r.price),
            usd(r.net),
            `${r.take_rate_pct}%`,
          ])
        ),
      ].join("\n");

      return toolResult(args.response_format, md, structured);
    })
  );

  server.registerTool(
    "ebay_analyze_price",
    {
      title: "Analyze Profit at a Given Price",
      description: `Given an asking price (or an accepted Best Offer), return the complete money breakdown: every eBay fee, every cost, and the resulting net profit.

This is the inverse of ebay_calculate_profit_floor. Use it to check whether a specific price or a specific offer clears your floor before you accept.

Args:
  - item_price (number, required): The asking price, or the offer amount you are considering accepting
  - profit_floor (number): Your required net profit, for comparison (default 100)
  - cogs, shipping_label_cost, shipping_charged_to_buyer, packing_cost, insurance_cost, other_costs (number)
  - ad_rate_pct, sales_tax_pct (number), international (boolean)
  - store_tier, seller_standard (enum)
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "item_price": number, "total_sale": number,
    "final_value_fee": number, "per_order_fee": number, "ad_fee": number,
    "international_fee": number, "ebay_fees_total": number,
    "shipping_label": number, "packing": number, "insurance": number,
    "cogs": number, "other_costs": number, "costs_total": number,
    "net_profit": number, "take_rate_pct": number, "margin_pct": number,
    "clears_floor": boolean, "gap_to_floor": number
  }

Examples:
  - Use when: "A buyer offered $380 on this sign — should I take it?" -> item_price=380
  - Use when: "What do I actually net at my $450 asking price?" -> item_price=450
  - Don't use when: You want to know what price to set — use ebay_calculate_profit_floor.`,
      inputSchema: {
        item_price: z.number().min(0).describe("The asking price or accepted offer amount, in dollars"),
        profit_floor: z.number().min(0).default(100).describe("Your required net profit, for comparison"),
        ...costFields,
        response_format: responseFormatField,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guard(
      async (
        args: CostArgs & { item_price: number; profit_floor: number; response_format: ResponseFormat }
      ) => {
        const e = computeEconomics(toFeeInputs(args, args.item_price));
        const gap = e.netProfit - args.profit_floor;

        const structured = {
          item_price: Number(e.itemPrice.toFixed(2)),
          shipping_collected: Number(e.shippingCollected.toFixed(2)),
          sales_tax: Number(e.salesTax.toFixed(2)),
          total_sale: Number(e.totalSale.toFixed(2)),
          final_value_fee: Number(e.finalValueFee.toFixed(2)),
          per_order_fee: Number(e.perOrderFee.toFixed(2)),
          ad_fee: Number(e.adFee.toFixed(2)),
          international_fee: Number(e.internationalFee.toFixed(2)),
          ebay_fees_total: Number(e.ebayFeesTotal.toFixed(2)),
          shipping_label: Number(e.shippingLabel.toFixed(2)),
          packing: Number(e.packing.toFixed(2)),
          insurance: Number(e.insurance.toFixed(2)),
          cogs: Number(e.cogs.toFixed(2)),
          other_costs: Number(e.otherCosts.toFixed(2)),
          costs_total: Number(e.costsTotal.toFixed(2)),
          net_profit: Number(e.netProfit.toFixed(2)),
          take_rate_pct: Number(e.takeRatePct.toFixed(1)),
          margin_pct: Number(e.marginPct.toFixed(1)),
          clears_floor: gap >= 0,
          gap_to_floor: Number(gap.toFixed(2)),
        };

        const verdict =
          gap >= 0
            ? `**Clears your floor** by ${usd(gap)}.`
            : `**Misses your ${usd(args.profit_floor)} floor** by ${usd(Math.abs(gap))}.`;

        const md = [
          `# Net at ${usd(e.itemPrice)}: **${usd(e.netProfit)}**`,
          ``,
          verdict,
          ``,
          mdTable(
            ["Line", "Amount"],
            [
              ["Item price", usd(e.itemPrice)],
              ["Shipping collected", usd(e.shippingCollected)],
              ["Sales tax (inside the fee base)", usd(e.salesTax)],
              ["**Total sale**", `**${usd(e.totalSale)}**`],
              ["Final value fee", usd(-e.finalValueFee)],
              ["Per-order fee", usd(-e.perOrderFee)],
              ["Promoted Listings", usd(-e.adFee)],
              ...(e.internationalFee > 0 ? [["International fee", usd(-e.internationalFee)]] : []),
              ["**All eBay fees**", `**${usd(-e.ebayFeesTotal)}** (${e.takeRatePct.toFixed(1)}%)`],
              ["Shipping label", usd(-e.shippingLabel)],
              ["Packing", usd(-e.packing)],
              ["Insurance", usd(-e.insurance)],
              ["Cost of goods", usd(-e.cogs)],
              ...(e.otherCosts > 0 ? [["Other", usd(-e.otherCosts)]] : []),
              ["**Net profit**", `**${usd(e.netProfit)}**`],
              ["Margin on price", `${e.marginPct.toFixed(1)}%`],
            ]
          ),
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_score_listing_title",
    {
      title: "Score a Listing Title for the Porcelain Sign Category",
      description: `Score an eBay listing title against the 80-character budget and the search conventions of the vintage porcelain advertising sign market, and return specific rewrite guidance.

Checks for: character budget usage, the words "porcelain", "sign" and "original", a recognized brand, size, SSP/DSP format, and a decade. Penalizes filler ("L@@K", "WOW", "MUST SEE"), stop-words, repeated keywords, and all-caps — none of which carry ranking benefit and all of which read as the volume reproduction sellers.

Optionally composes a fresh title from structured parts instead of scoring one you supply.

Args:
  - title (string): The title to score. Omit if supplying compose parts.
  - compose (object, optional): { brand, product_line, form, sides, size, original, decade, theme } — builds a title, then scores it
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "title": string, "length": number, "score": number,   // score 0-100
    "checks": [ { "label": string, "passed": boolean, "guidance": string } ],
    "banned_phrases_found": string[], "stop_words_found": string[],
    "repeated_words": string[], "is_all_caps": boolean,
    "suggestions": string[]
  }

Examples:
  - Use when: "Score this title: VINTAGE PORCELAIN SIGN RARE L@@K" -> title=that string
  - Use when: "Write me a title for a 48 inch double-sided Sinclair Aircraft sign from the 30s" -> compose={brand:'Sinclair', product_line:'Aircraft Gasoline', sides:'DSP', size:'48"', original:true, decade:'1930s', theme:'Gas Station'}
  - Don't use when: You need eBay's required item specifics — use ebay_get_category_aspects.`,
      inputSchema: {
        title: z.string().max(300).optional().describe("The listing title to score"),
        compose: z
          .object({
            brand: z.string().optional().describe('Marque, period spelling, e.g. "Sinclair" or "Mobiloil"'),
            product_line: z.string().optional().describe('e.g. "Aircraft Gasoline"'),
            form: z.string().optional().describe('"Sign", "Pump Plate", "Flange Sign", "Neon Sign"'),
            sides: z.string().optional().describe('"SSP" (single-sided) or "DSP" (double-sided)'),
            size: z.string().optional().describe('e.g. \'48"\''),
            original: z.boolean().optional().describe("Whether to claim Original — only if authenticated"),
            decade: z.string().optional().describe('e.g. "1930s"'),
            theme: z.string().optional().describe('Tail keywords, e.g. "Gas Station"'),
          })
          .optional()
          .describe("Structured parts to compose a title from, instead of supplying one"),
        response_format: responseFormatField,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guard(
      async (args: {
        title?: string;
        compose?: {
          brand?: string;
          product_line?: string;
          form?: string;
          sides?: string;
          size?: string;
          original?: boolean;
          decade?: string;
          theme?: string;
        };
        response_format: ResponseFormat;
      }) => {
        let title = args.title?.trim() ?? "";
        let composed = false;

        if (!title && args.compose) {
          title = composeTitle({
            brand: args.compose.brand,
            productLine: args.compose.product_line,
            form: args.compose.form,
            sides: args.compose.sides,
            size: args.compose.size,
            original: args.compose.original,
            decade: args.compose.decade,
            theme: args.compose.theme,
          });
          composed = true;
        }

        if (!title) {
          throw new Error(
            "Supply either `title` (a title to score) or `compose` (structured parts to build one from)."
          );
        }

        const s = scoreTitle(title);
        const structured = {
          title: s.title,
          composed,
          length: s.length,
          score: s.score,
          checks: s.checks.map((c) => ({ label: c.label, passed: c.passed, guidance: c.guidance })),
          banned_phrases_found: s.bannedPhrasesFound,
          stop_words_found: s.stopWordsFound,
          repeated_words: s.repeatedWords,
          is_all_caps: s.isAllCaps,
          suggestions: s.suggestions,
        };

        const md = [
          `# Title score: **${s.score}/100**`,
          ``,
          `\`${s.title}\``,
          ``,
          `${s.length}/80 characters${composed ? " (composed)" : ""}`,
          ``,
          ...s.checks.map((c) => `- ${c.passed ? "PASS" : "FAIL"} — ${c.label}${c.passed ? "" : `. ${c.guidance}`}`),
          ...(s.suggestions.length > 0 ? ["", "## Fix these", "", ...s.suggestions.map((x) => `- ${x}`)] : []),
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_assess_shipping",
    {
      title: "Assess Whether a Crated Sign Can Ship as a Parcel",
      description: `Given crate dimensions and weight, determine whether the package ships as a normal parcel, triggers a surcharge, or cannot go parcel at all — before you commit to a shipping price in the listing.

This matters because large porcelain signs cross carrier limits in ways that are easy to miss. A 48"x48" sign crated at 52x52x6 has a length + girth of 168 inches, which exceeds UPS's 165" maximum (they charge $1,875 "Over Maximum Limits") and USPS's 130" cap. It cannot ship as a parcel by either carrier. A single mis-estimated crate can eat the entire margin on a four-figure sign.

Args:
  - length_in, width_in, height_in (number, required): Crate dimensions in inches
  - weight_lb (number, required): Actual weight in pounds
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "longest_side": number, "girth": number, "length_plus_girth": number,
    "volume_cubic_inches": number, "dimensional_weight": number, "billable_weight": number,
    "verdict": "clean_parcel"|"additional_handling"|"large_package"|"freight_only",
    "verdict_label": string,
    "surcharges": string[]
  }

Examples:
  - Use when: "Can I ship a 30 inch round sign crated at 34x34x6, 28 pounds?" -> length_in=34, width_in=34, height_in=6, weight_lb=28
  - Use when: "What happens if I crate this 48 inch sign?" -> length_in=52, width_in=52, height_in=6, weight_lb=40
  - Don't use when: You want the dollar cost — this returns viability and surcharge triggers, not a rate quote.`,
      inputSchema: {
        length_in: z.number().min(1).max(400).describe("Crate length in inches"),
        width_in: z.number().min(1).max(400).describe("Crate width in inches"),
        height_in: z.number().min(1).max(400).describe("Crate height in inches"),
        weight_lb: z.number().min(0.1).max(2000).describe("Actual weight in pounds"),
        response_format: responseFormatField,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guard(
      async (args: {
        length_in: number;
        width_in: number;
        height_in: number;
        weight_lb: number;
        response_format: ResponseFormat;
      }) => {
        const a = assessShipping(args.length_in, args.width_in, args.height_in, args.weight_lb);
        const structured = {
          longest_side: a.longestSide,
          girth: a.girth,
          length_plus_girth: a.lengthPlusGirth,
          volume_cubic_inches: a.volumeCubicInches,
          dimensional_weight: a.dimensionalWeight,
          billable_weight: a.billableWeight,
          verdict: a.verdict,
          verdict_label: a.verdictLabel,
          surcharges: a.surcharges,
        };

        const md = [
          `# ${a.verdictLabel}`,
          ``,
          mdTable(
            ["Measure", "Value"],
            [
              ["Longest side", `${a.longestSide}"`],
              ["Girth — 2 x (w + h)", `${a.girth}"`],
              ["**Length + girth**", `**${a.lengthPlusGirth}"** (USPS max 130", UPS max 165")`],
              ["Volume", `${a.volumeCubicInches.toLocaleString()} cubic inches`],
              ["Dimensional weight (÷139)", `${a.dimensionalWeight} lb`],
              ["**Billable weight**", `**${a.billableWeight} lb**`],
            ]
          ),
          ...(a.surcharges.length > 0 ? ["", "## Surcharges and limits", "", ...a.surcharges.map((s) => `- ${s}`)] : []),
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );
}
