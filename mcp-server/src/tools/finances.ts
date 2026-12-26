/**
 * Money tools — the Sell Finances API.
 *
 * Two things make this API different from every other one here:
 *   1. It is served from apiz.ebay.com, not api.ebay.com.
 *   2. Its filter params are REPEATED (&filter=a&filter=b), not comma-joined.
 *   3. The order-earnings endpoints need the sell.finances.earnings.read scope,
 *      which is separate from sell.finances.
 *
 * This is the only clean source of truth for "what did I actually net on this
 * order." Order reports in Seller Hub explicitly exclude returns and refunds.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ResponseFormat } from "../constants.js";
import { daysBackField, limitField, offsetField, responseFormatField } from "../schemas.js";
import { ebayRequest } from "../services/client.js";
import {
  daysAgo,
  guard,
  isoInstant,
  mdTable,
  money,
  num,
  pagination,
  paginationNote,
  shortDate,
  toolResult,
  usd,
} from "../services/format.js";
import { computeEconomics } from "../domain/fees.js";
import type { EbayAmount, FinanceTransaction } from "../types.js";

interface TransactionsResponse {
  transactions?: FinanceTransaction[];
  total?: number;
  limit?: number;
  offset?: number;
}

interface OrderEarningsResponse {
  orders?: OrderEarning[];
  total?: number;
  limit?: number;
  offset?: number;
}

interface OrderEarning {
  orderId?: string;
  orderCreationDate?: string;
  buyer?: { username?: string };
  orderSummary?: {
    totalOrderAmount?: EbayAmount;
    totalMarketplaceFee?: EbayAmount;
    lineItems?: Array<{ lineItemId?: string; title?: string; total?: EbayAmount }>;
  };
  orderEarningsSummary?: {
    totalEarnings?: EbayAmount;
    totalFeeAmount?: EbayAmount;
    totalRefundAmount?: EbayAmount;
    totalShippingCost?: EbayAmount;
    totalTaxAmount?: EbayAmount;
  };
}

interface FundsSummary {
  availableFunds?: EbayAmount;
  fundsOnHold?: EbayAmount;
  processingFunds?: EbayAmount;
  totalFunds?: EbayAmount;
}

const FINANCE_OPTS = { host: "apiz" as const, filterStyle: "repeat" as const, marketplaceHeader: true };

function dateRangeFilter(field: string, days: number): string {
  return `${field}:[${isoInstant(daysAgo(days))}..${isoInstant(new Date())}]`;
}

export function registerFinanceTools(server: McpServer): void {
  server.registerTool(
    "ebay_get_order_earnings",
    {
      title: "Get True Net Earnings Per Order",
      description: `Retrieve what you ACTUALLY netted on each order — gross amount, every eBay fee, refunds, shipping, and tax — straight from eBay's Finances API.

This is the single most valuable read in this server. Seller Hub's Orders reports explicitly exclude returns and refunds, so reconciling margins off those reports systematically overstates profit. This endpoint does not.

Use it to compute your real blended take rate, which is almost always higher than sellers expect once sales tax and Promoted Listings are counted in the fee base.

Requires the sell.finances.earnings.read OAuth scope, which is separate from sell.finances. If you get a 403, re-run \`npm run setup\` so the consent flow requests every scope.

Rate limit: Sell Finances allows 15,000 calls/day.

Args:
  - days_back (number): How far back to look, 1-730, default 90
  - order_id (string, optional): Fetch a single order instead of a range
  - limit (number): 1-200, default 50
  - offset (number): For paging
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "total": number, "count": number, "offset": number, "has_more": boolean,
    "orders": [ {
      "order_id": string, "date": string, "buyer": string,
      "gross": number, "fees": number, "refunds": number,
      "shipping": number, "tax": number, "net_earnings": number,
      "take_rate_pct": number
    } ],
    "totals": {
      "gross": number, "fees": number, "refunds": number, "net": number,
      "blended_take_rate_pct": number, "order_count": number,
      "average_order_value": number, "average_net_per_order": number
    }
  }

Examples:
  - Use when: "What did I actually make last quarter after all fees?" -> days_back=90
  - Use when: "What's my real take rate?" -> read totals.blended_take_rate_pct
  - Use when: "Break down order 12-34567-89012" -> order_id='12-34567-89012'
  - Don't use when: You want fee-type detail like ad fees vs shipping labels — use ebay_list_transactions.`,
      inputSchema: {
        days_back: daysBackField(90, 730),
        order_id: z.string().optional().describe("A specific eBay order ID, to fetch just that order"),
        limit: limitField(200, 50),
        offset: offsetField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        days_back: number;
        order_id?: string;
        limit: number;
        offset: number;
        response_format: ResponseFormat;
      }) => {
        let orders: OrderEarning[] = [];
        let total = 0;

        if (args.order_id) {
          const single = await ebayRequest<OrderEarning>(
            `/sell/finances/v1/order_earnings/${encodeURIComponent(args.order_id)}`,
            FINANCE_OPTS
          );
          orders = single?.orderId ? [single] : [];
          total = orders.length;
        } else {
          const data = await ebayRequest<OrderEarningsResponse>("/sell/finances/v1/order_earnings", {
            ...FINANCE_OPTS,
            query: { limit: args.limit, offset: args.offset },
            filters: [dateRangeFilter("orderCreationDate", args.days_back)],
          });
          orders = data.orders ?? [];
          total = data.total ?? orders.length;
        }

        if (orders.length === 0) {
          return toolResult(
            args.response_format,
            `No orders found${args.order_id ? ` for order ${args.order_id}` : ` in the last ${args.days_back} days`}.`,
            { total: 0, count: 0, offset: args.offset, has_more: false, orders: [] }
          );
        }

        const rows = orders.map((o) => {
          const s = o.orderEarningsSummary ?? {};
          const gross = num(o.orderSummary?.totalOrderAmount);
          const fees = Math.abs(num(s.totalFeeAmount));
          const refunds = Math.abs(num(s.totalRefundAmount));
          const net = num(s.totalEarnings);
          return {
            order_id: o.orderId ?? "",
            date: shortDate(o.orderCreationDate),
            buyer: o.buyer?.username ?? "",
            gross: Number(gross.toFixed(2)),
            fees: Number(fees.toFixed(2)),
            refunds: Number(refunds.toFixed(2)),
            shipping: Number(num(s.totalShippingCost).toFixed(2)),
            tax: Number(num(s.totalTaxAmount).toFixed(2)),
            net_earnings: Number(net.toFixed(2)),
            take_rate_pct: gross > 0 ? Number(((fees / gross) * 100).toFixed(1)) : 0,
          };
        });

        const sum = (k: keyof (typeof rows)[0]) =>
          rows.reduce((a, r) => a + (typeof r[k] === "number" ? (r[k] as number) : 0), 0);

        const grossTotal = sum("gross");
        const feesTotal = sum("fees");
        const refundsTotal = sum("refunds");
        const netTotal = sum("net_earnings");

        const totals = {
          gross: Number(grossTotal.toFixed(2)),
          fees: Number(feesTotal.toFixed(2)),
          refunds: Number(refundsTotal.toFixed(2)),
          net: Number(netTotal.toFixed(2)),
          blended_take_rate_pct: grossTotal > 0 ? Number(((feesTotal / grossTotal) * 100).toFixed(2)) : 0,
          order_count: rows.length,
          average_order_value: Number((grossTotal / rows.length).toFixed(2)),
          average_net_per_order: Number((netTotal / rows.length).toFixed(2)),
        };

        const meta = { total, count: rows.length, offset: args.offset, limit: args.limit };
        const structured = { ...pagination(meta), orders: rows, totals };

        const md = [
          `# True order earnings — last ${args.days_back} days`,
          ``,
          `**Blended take rate: ${totals.blended_take_rate_pct}%** of gross across ${totals.order_count} orders.`,
          ``,
          mdTable(
            ["Metric", "Value"],
            [
              ["Gross", usd(totals.gross)],
              ["eBay fees", usd(-totals.fees)],
              ["Refunds", usd(-totals.refunds)],
              ["**Net earnings**", `**${usd(totals.net)}**`],
              ["Average order value", usd(totals.average_order_value)],
              ["Average net per order", usd(totals.average_net_per_order)],
            ]
          ),
          ``,
          `## Orders`,
          ``,
          mdTable(
            ["Order", "Date", "Gross", "Fees", "Net", "Take"],
            rows
              .slice(0, 60)
              .map((r) => [r.order_id, r.date, usd(r.gross), usd(r.fees), usd(r.net_earnings), `${r.take_rate_pct}%`])
          ),
          paginationNote(meta),
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_list_transactions",
    {
      title: "List Financial Transactions with Fee Detail",
      description: `List individual financial transactions — sales, refunds, shipping label purchases, ad fees, credits, disputes — with the fee type on each.

Where ebay_get_order_earnings gives you the per-order bottom line, this gives you the itemized ledger. Use it to answer "how much am I actually spending on Promoted Listings" or "what are shipping labels costing me as a share of revenue."

Note: this API repeats the filter parameter rather than comma-joining, and lives on apiz.ebay.com. Both are handled for you.

Rate limit: Sell Finances allows 15,000 calls/day. Max limit per call is 1,000.

Args:
  - days_back (number): 1-730, default 90
  - transaction_type (string, optional): One of SALE, REFUND, CREDIT, DISPUTE, NON_SALE_CHARGE, SHIPPING_LABEL, TRANSFER, ADJUSTMENT, WITHDRAWAL, LOAN_REPAYMENT
  - limit (number): 1-1000, default 100
  - offset (number): For paging
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "total": number, "count": number, "offset": number, "has_more": boolean,
    "transactions": [ {
      "transaction_id": string, "order_id": string, "date": string,
      "type": string, "status": string, "fee_type": string,
      "amount": number, "booking_entry": string, "buyer": string
    } ],
    "by_type": { "<TYPE>": { "count": number, "total": number } },
    "summary": { "credits": number, "debits": number, "net": number }
  }

Examples:
  - Use when: "How much did I spend on shipping labels this quarter?" -> transaction_type='SHIPPING_LABEL'
  - Use when: "Show me every refund in the last 60 days" -> transaction_type='REFUND', days_back=60
  - Don't use when: You want per-order net profit — use ebay_get_order_earnings.`,
      inputSchema: {
        days_back: daysBackField(90, 730),
        transaction_type: z
          .enum([
            "SALE",
            "REFUND",
            "CREDIT",
            "DISPUTE",
            "NON_SALE_CHARGE",
            "SHIPPING_LABEL",
            "TRANSFER",
            "ADJUSTMENT",
            "WITHDRAWAL",
            "LOAN_REPAYMENT",
          ])
          .optional()
          .describe("Restrict to one transaction type"),
        limit: limitField(1000, 100),
        offset: offsetField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        days_back: number;
        transaction_type?: string;
        limit: number;
        offset: number;
        response_format: ResponseFormat;
      }) => {
        const filters = [dateRangeFilter("transactionDate", args.days_back)];
        if (args.transaction_type) filters.push(`transactionType:{${args.transaction_type}}`);

        const data = await ebayRequest<TransactionsResponse>("/sell/finances/v1/transaction", {
          ...FINANCE_OPTS,
          query: { limit: args.limit, offset: args.offset },
          filters,
        });

        const txns = data.transactions ?? [];
        if (txns.length === 0) {
          return toolResult(
            args.response_format,
            `No transactions found in the last ${args.days_back} days${
              args.transaction_type ? ` of type ${args.transaction_type}` : ""
            }.`,
            { total: 0, count: 0, offset: args.offset, has_more: false, transactions: [] }
          );
        }

        const rows = txns.map((t) => ({
          transaction_id: t.transactionId ?? "",
          order_id: t.orderId ?? "",
          date: shortDate(t.transactionDate),
          type: t.transactionType ?? "",
          status: t.transactionStatus ?? "",
          fee_type: t.feeType ?? "",
          amount: Number(num(t.amount).toFixed(2)),
          booking_entry: t.bookingEntry ?? "",
          buyer: t.buyer?.username ?? "",
        }));

        const byType: Record<string, { count: number; total: number }> = {};
        for (const r of rows) {
          const key = r.type || "UNKNOWN";
          if (!byType[key]) byType[key] = { count: 0, total: 0 };
          byType[key].count += 1;
          byType[key].total = Number((byType[key].total + r.amount).toFixed(2));
        }

        const credits = rows.filter((r) => r.booking_entry === "CREDIT").reduce((a, r) => a + r.amount, 0);
        const debits = rows.filter((r) => r.booking_entry === "DEBIT").reduce((a, r) => a + r.amount, 0);

        const meta = { total: data.total ?? rows.length, count: rows.length, offset: args.offset, limit: args.limit };
        const structured = {
          ...pagination(meta),
          transactions: rows,
          by_type: byType,
          summary: {
            credits: Number(credits.toFixed(2)),
            debits: Number(debits.toFixed(2)),
            net: Number((credits - debits).toFixed(2)),
          },
        };

        const md = [
          `# Transactions — last ${args.days_back} days`,
          ``,
          `## By type`,
          ``,
          mdTable(
            ["Type", "Count", "Total"],
            Object.entries(byType).map(([k, v]) => [k, v.count, usd(v.total)])
          ),
          ``,
          `## Detail`,
          ``,
          mdTable(
            ["Date", "Type", "Fee type", "Amount", "Entry", "Order"],
            rows.slice(0, 80).map((r) => [r.date, r.type, r.fee_type || "—", usd(r.amount), r.booking_entry, r.order_id])
          ),
          paginationNote(meta),
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_get_funds_summary",
    {
      title: "Get Seller Funds Summary",
      description: `Get your current eBay balance: funds available for payout, funds on hold, and funds still processing.

A fast orientation call. Money sitting in "on hold" often signals unresolved disputes or a payment hold on the account, both of which are worth investigating.

Args:
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "available_funds": number, "funds_on_hold": number,
    "processing_funds": number, "total_funds": number, "currency": string
  }

Examples:
  - Use when: "How much is eBay holding for me right now?"
  - Use when: Starting a financial review, to orient before pulling detail
  - Don't use when: You want historical payouts — use ebay_list_transactions.`,
      inputSchema: { response_format: responseFormatField },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args: { response_format: ResponseFormat }) => {
      const data = await ebayRequest<FundsSummary>("/sell/finances/v1/seller_funds_summary", FINANCE_OPTS);
      const structured = {
        available_funds: num(data.availableFunds),
        funds_on_hold: num(data.fundsOnHold),
        processing_funds: num(data.processingFunds),
        total_funds: num(data.totalFunds),
        currency: data.totalFunds?.currency ?? "USD",
      };

      const md = [
        `# Funds summary`,
        ``,
        mdTable(
          ["Bucket", "Amount"],
          [
            ["Available for payout", money(data.availableFunds)],
            ["Processing", money(data.processingFunds)],
            ["On hold", money(data.fundsOnHold)],
            ["**Total**", `**${money(data.totalFunds)}**`],
          ]
        ),
        structured.funds_on_hold > 0
          ? `\n_Funds on hold usually mean an open dispute or an account-level payment hold. Worth checking._`
          : "",
      ].join("\n");

      return toolResult(args.response_format, md, structured);
    })
  );

  server.registerTool(
    "ebay_reconcile_fee_model",
    {
      title: "Reconcile the Fee Model Against Real eBay Charges",
      description: `Compare this server's fee model against what eBay actually charged you, order by order, and report the discrepancy.

This is a correctness check on the profit math. It pulls real order earnings from the Finances API, recomputes each order's expected fees using the built-in 2026 fee model, and reports where they diverge. A consistent gap usually means the store tier, seller standard, or assumed ad rate in your inputs does not match reality.

Run this once after connecting, then whenever eBay changes its fee schedule.

Args:
  - days_back (number): 1-730, default 90
  - store_tier, seller_standard: your actual settings, so the model matches your account
  - ad_rate_pct (number): your typical Promoted Listings rate
  - sales_tax_pct (number): average buyer sales tax
  - limit (number): orders to check, 1-200, default 50
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "orders_checked": number,
    "mean_absolute_error": number,      // average $ difference per order
    "mean_error_pct": number,           // signed, as % of actual fees
    "model_over_predicts": boolean,
    "worst": [ { "order_id": string, "actual_fees": number, "predicted_fees": number, "difference": number } ],
    "interpretation": string
  }

Examples:
  - Use when: "Is your fee math actually right for my account?"
  - Use when: You changed store tier or became Top Rated Plus and want to confirm the model tracks
  - Don't use when: You just want the numbers — use ebay_get_order_earnings.`,
      inputSchema: {
        days_back: daysBackField(90, 730),
        store_tier: z.enum(["none", "starter", "basic", "premium", "anchor"]).default("basic"),
        seller_standard: z
          .enum(["top_rated_plus", "above_standard", "below_standard", "very_high_inad"])
          .default("above_standard"),
        ad_rate_pct: z.number().min(0).max(100).default(0).describe("Your typical Promoted Listings ad rate percent"),
        sales_tax_pct: z.number().min(0).max(20).default(6.5),
        limit: limitField(200, 50),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        days_back: number;
        store_tier: "none" | "starter" | "basic" | "premium" | "anchor";
        seller_standard: "top_rated_plus" | "above_standard" | "below_standard" | "very_high_inad";
        ad_rate_pct: number;
        sales_tax_pct: number;
        limit: number;
        response_format: ResponseFormat;
      }) => {
        const data = await ebayRequest<OrderEarningsResponse>("/sell/finances/v1/order_earnings", {
          ...FINANCE_OPTS,
          query: { limit: args.limit, offset: 0 },
          filters: [dateRangeFilter("orderCreationDate", args.days_back)],
        });

        const orders = data.orders ?? [];
        if (orders.length === 0) {
          throw new Error(
            `No orders in the last ${args.days_back} days to reconcile against. Try a larger days_back.`
          );
        }

        const comparisons = orders
          .map((o) => {
            const gross = num(o.orderSummary?.totalOrderAmount);
            const actualFees = Math.abs(num(o.orderEarningsSummary?.totalFeeAmount));
            if (gross <= 0) return null;

            // Back out the item price from the gross, which includes tax.
            const itemPrice = gross / (1 + args.sales_tax_pct / 100);
            const predicted = computeEconomics({
              itemPrice,
              storeTier: args.store_tier,
              sellerStandard: args.seller_standard,
              adRatePct: args.ad_rate_pct,
              salesTaxPct: args.sales_tax_pct,
              shippingChargedToBuyer: 0,
              shippingLabelCost: 0,
              packingCost: 0,
              insuranceCost: 0,
              cogs: 0,
              otherCosts: 0,
              international: false,
            });

            return {
              order_id: o.orderId ?? "",
              actual_fees: Number(actualFees.toFixed(2)),
              predicted_fees: Number(predicted.ebayFeesTotal.toFixed(2)),
              difference: Number((predicted.ebayFeesTotal - actualFees).toFixed(2)),
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);

        const mae =
          comparisons.reduce((a, c) => a + Math.abs(c.difference), 0) / Math.max(1, comparisons.length);
        const totalActual = comparisons.reduce((a, c) => a + c.actual_fees, 0);
        const totalDiff = comparisons.reduce((a, c) => a + c.difference, 0);
        const meanErrorPct = totalActual > 0 ? (totalDiff / totalActual) * 100 : 0;

        const worst = [...comparisons]
          .sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference))
          .slice(0, 10);

        let interpretation: string;
        if (Math.abs(meanErrorPct) < 3) {
          interpretation =
            "The model tracks your actual charges closely. Profit-floor numbers from this server can be trusted.";
        } else if (meanErrorPct > 0) {
          interpretation =
            "The model over-predicts fees, so your real margins are better than it says. The most likely cause is that the assumed Promoted Listings ad rate is higher than what you actually pay, or you qualify for Top Rated Plus and have not set seller_standard='top_rated_plus'.";
        } else {
          interpretation =
            "The model under-predicts fees, so your real margins are worse than it says. Likely causes: a Promoted Listings rate higher than assumed, international sales adding the 1.65% cross-border fee, or a seller-performance surcharge (Below Standard adds 6 points, Very High INAD adds 5).";
        }

        const structured = {
          orders_checked: comparisons.length,
          mean_absolute_error: Number(mae.toFixed(2)),
          mean_error_pct: Number(meanErrorPct.toFixed(2)),
          model_over_predicts: totalDiff > 0,
          worst,
          interpretation,
        };

        const md = [
          `# Fee model reconciliation`,
          ``,
          `Checked **${comparisons.length}** real orders from the last ${args.days_back} days.`,
          ``,
          mdTable(
            ["Measure", "Value"],
            [
              ["Mean absolute error per order", usd(mae)],
              ["Mean signed error", `${meanErrorPct.toFixed(2)}% of actual fees`],
              ["Direction", totalDiff > 0 ? "Model over-predicts fees" : "Model under-predicts fees"],
            ]
          ),
          ``,
          interpretation,
          ``,
          `## Largest divergences`,
          ``,
          mdTable(
            ["Order", "Actual fees", "Predicted", "Difference"],
            worst.map((w) => [w.order_id, usd(w.actual_fees), usd(w.predicted_fees), usd(w.difference)])
          ),
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );
}
