/**
 * Performance tools: traffic analytics, seller standards, orders, and ads.
 *
 * The Sell Analytics traffic report is capped at 100 calls/day — 20x to 20,000x
 * tighter than every other Sell API. Its tool description says so explicitly so
 * the agent batches listing IDs instead of looping one call per listing.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ResponseFormat } from "../constants.js";
import { daysBackField, limitField, offsetField, responseFormatField } from "../schemas.js";
import { ebayRequest } from "../services/client.js";
import {
  compactDate,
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
import type { EbayAmount } from "../types.js";

interface TrafficReportResponse {
  header?: { dimensionKeys?: Array<{ key?: string }>; metrics?: Array<{ key?: string }> };
  records?: Array<{
    dimensionValues?: Array<{ value?: string }>;
    metricValues?: Array<{ value?: number | string }>;
  }>;
  startDate?: string;
  endDate?: string;
  lastUpdatedDate?: string;
  warnings?: unknown[];
}

interface StandardsProfileResponse {
  standardsLevel?: string;
  program?: string;
  cycle?: { cycleType?: string; evaluationDate?: string };
  evaluationReason?: string;
  metrics?: Array<{
    metricKey?: string;
    value?: number | string;
    level?: string;
    thresholdLowerBound?: number | string;
    thresholdUpperBound?: number | string;
    thresholdMetaData?: string;
  }>;
}

interface OrdersResponse {
  orders?: Array<{
    orderId?: string;
    creationDate?: string;
    orderFulfillmentStatus?: string;
    orderPaymentStatus?: string;
    buyer?: { username?: string };
    pricingSummary?: { total?: EbayAmount; priceSubtotal?: EbayAmount; deliveryCost?: EbayAmount };
    totalMarketplaceFee?: EbayAmount;
    lineItems?: Array<{ title?: string; sku?: string; legacyItemId?: string; quantity?: number }>;
  }>;
  total?: number;
  limit?: number;
  offset?: number;
}

interface CampaignsResponse {
  campaigns?: Array<{
    campaignId?: string;
    campaignName?: string;
    campaignStatus?: string;
    fundingStrategy?: { fundingModel?: string; bidPercentage?: string; adRateStrategy?: string };
    startDate?: string;
    endDate?: string;
    marketplaceId?: string;
    budget?: { daily?: { amount?: EbayAmount } };
  }>;
  total?: number;
  limit?: number;
  offset?: number;
}

const TRAFFIC_METRICS = [
  "LISTING_IMPRESSION_TOTAL",
  "LISTING_VIEWS_TOTAL",
  "CLICK_THROUGH_RATE",
  "SALES_CONVERSION_RATE",
  "TRANSACTION",
];

export function registerPerformanceTools(server: McpServer): void {
  server.registerTool(
    "ebay_get_traffic_report",
    {
      title: "Get Listing Traffic and Conversion Report",
      description: `Retrieve impressions, views, click-through rate, and sales conversion rate — either as a daily time series or broken out per listing.

This is how you find listings that get seen but never bought (priced above market) versus listings nobody sees at all (a title or item-specifics problem). Those two failures look identical in a sales report and need opposite fixes.

RATE LIMIT WARNING: the traffic report is capped at 100 calls per day for the whole application — dramatically tighter than every other eBay API. Never loop one call per listing. Pass up to 200 listing IDs in a single call using the listing_ids argument.

Date constraints: the span may not exceed 90 days, and the start date cannot be more than 730 days ago.

Args:
  - dimension ('DAY'|'LISTING'): DAY for a time series, LISTING for per-listing rows. Default 'LISTING'.
  - days_back (number): 1-90, default 30
  - listing_ids (string[], optional): Up to 200 legacy listing IDs to restrict the report to
  - traffic_source ('ORGANIC'|'PROMOTED_LISTINGS', optional): Split organic from paid
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "dimension": string, "start_date": string, "end_date": string,
    "metrics": string[],
    "records": [ { "key": string, "<METRIC_NAME>": number } ],
    "totals": { "impressions": number, "views": number, "transactions": number },
    "derived": {
      "view_rate_pct": number,      // views / impressions
      "conversion_rate_pct": number // transactions / views
    }
  }

Examples:
  - Use when: "Which listings get views but no sales?" -> dimension='LISTING'
  - Use when: "Is my traffic trending up?" -> dimension='DAY', days_back=90
  - Use when: "How much of my traffic is paid?" -> traffic_source='PROMOTED_LISTINGS'
  - Don't use when: You need per-order revenue — use ebay_get_order_earnings.`,
      inputSchema: {
        dimension: z
          .enum(["DAY", "LISTING"])
          .default("LISTING")
          .describe("DAY for a daily time series, LISTING for one row per listing"),
        days_back: daysBackField(30, 90),
        listing_ids: z
          .array(z.string())
          .max(200)
          .optional()
          .describe("Up to 200 legacy listing IDs. Batch these — the daily call limit is only 100."),
        traffic_source: z
          .enum(["ORGANIC", "PROMOTED_LISTINGS"])
          .optional()
          .describe("Restrict to organic or paid traffic"),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        dimension: "DAY" | "LISTING";
        days_back: number;
        listing_ids?: string[];
        traffic_source?: string;
        response_format: ResponseFormat;
      }) => {
        const filters = [
          `marketplace_ids:{${process.env.EBAY_MARKETPLACE_ID || "EBAY_US"}}`,
          `date_range:[${compactDate(daysAgo(args.days_back))}..${compactDate(new Date())}]`,
        ];
        if (args.listing_ids?.length) filters.push(`listing_ids:{${args.listing_ids.join("|")}}`);
        if (args.traffic_source) filters.push(`traffic_source:{${args.traffic_source}}`);

        const data = await ebayRequest<TrafficReportResponse>("/sell/analytics/v1/traffic_report", {
          query: { dimension: args.dimension, metric: TRAFFIC_METRICS.join(",") },
          filters,
          filterStyle: "comma",
        });

        const metricKeys = (data.header?.metrics ?? []).map((m) => m.key ?? "");
        const records = (data.records ?? []).map((r) => {
          const row: Record<string, string | number> = {
            key: r.dimensionValues?.[0]?.value ?? "",
          };
          (r.metricValues ?? []).forEach((mv, i) => {
            const name = metricKeys[i] ?? `metric_${i}`;
            const v = typeof mv.value === "string" ? Number(mv.value) : mv.value;
            row[name] = Number.isFinite(v) ? (v as number) : 0;
          });
          return row;
        });

        if (records.length === 0) {
          return toolResult(
            args.response_format,
            `No traffic data returned for the last ${args.days_back} days.\n\neBay's traffic report lags roughly a day and only covers listings with activity in the window. If this is unexpected, try a longer days_back.`,
            { dimension: args.dimension, records: [], metrics: metricKeys }
          );
        }

        const sumOf = (k: string) => records.reduce((a, r) => a + (Number(r[k]) || 0), 0);
        const impressions = sumOf("LISTING_IMPRESSION_TOTAL");
        const views = sumOf("LISTING_VIEWS_TOTAL");
        const transactions = sumOf("TRANSACTION");

        const structured = {
          dimension: args.dimension,
          start_date: data.startDate ?? "",
          end_date: data.endDate ?? "",
          metrics: metricKeys,
          records,
          totals: { impressions, views, transactions },
          derived: {
            view_rate_pct: impressions > 0 ? Number(((views / impressions) * 100).toFixed(2)) : 0,
            conversion_rate_pct: views > 0 ? Number(((transactions / views) * 100).toFixed(2)) : 0,
          },
        };

        const md = [
          `# Traffic report — ${args.dimension}, last ${args.days_back} days`,
          ``,
          mdTable(
            ["Metric", "Value"],
            [
              ["Impressions", impressions.toLocaleString()],
              ["Views", views.toLocaleString()],
              ["View rate", `${structured.derived.view_rate_pct}%`],
              ["Transactions", transactions.toLocaleString()],
              ["Conversion rate", `${structured.derived.conversion_rate_pct}%`],
            ]
          ),
          ``,
          mdTable(
            [args.dimension === "DAY" ? "Date" : "Listing", ...metricKeys],
            records.slice(0, 80).map((r) => [String(r.key), ...metricKeys.map((k) => String(r[k] ?? 0))])
          ),
          records.length > 80 ? `\n_Showing 80 of ${records.length} rows._` : "",
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_get_seller_standards",
    {
      title: "Get Seller Standards and Performance Level",
      description: `Retrieve your seller standards level (Top Rated, Above Standard, or Below Standard) and the underlying metrics with their thresholds.

This matters directly in dollars. Top Rated Plus takes 10% off every final value fee. Below Standard adds 6 percentage points and blocks Promoted Listings entirely. A "Very High" item-not-as-described rate adds 5 percentage points in that category — on top of a 12.7% base that is a 40% increase in fee burden, and it is the largest fee risk in a category where condition grading is subjective.

Args:
  - cycle ('CURRENT'|'PROJECTED'): CURRENT is your official standing; PROJECTED is where you are trending. Default 'CURRENT'.
  - program ('PROGRAM_US'|'PROGRAM_DE'|'PROGRAM_UK'|'PROGRAM_GLOBAL'): Default 'PROGRAM_US'
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "standards_level": string,      // "TOP_RATED" | "ABOVE_STANDARD" | "BELOW_STANDARD"
    "program": string, "cycle": string, "evaluation_date": string,
    "evaluation_reason": string,
    "metrics": [ { "key": string, "value": number, "level": string,
                   "threshold_lower": number, "threshold_upper": number } ],
    "fee_implication": string
  }

Examples:
  - Use when: "Am I Top Rated? What is it worth?"
  - Use when: "Am I at risk of a fee surcharge?" -> cycle='PROJECTED'
  - Don't use when: You want traffic metrics — use ebay_get_traffic_report.`,
      inputSchema: {
        cycle: z.enum(["CURRENT", "PROJECTED"]).default("CURRENT"),
        program: z.enum(["PROGRAM_US", "PROGRAM_DE", "PROGRAM_UK", "PROGRAM_GLOBAL"]).default("PROGRAM_US"),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        cycle: "CURRENT" | "PROJECTED";
        program: string;
        response_format: ResponseFormat;
      }) => {
        const data = await ebayRequest<StandardsProfileResponse>(
          `/sell/analytics/v1/seller_standards_profile/${args.program}/${args.cycle}`
        );

        const level = data.standardsLevel ?? "UNKNOWN";
        const feeImplication =
          level === "TOP_RATED"
            ? "Top Rated. On listings with 1-day handling AND 30-day free returns you qualify for Top Rated Plus: a 10% discount on every final value fee. For a Basic Store that takes the effective rate from 12.7% to 11.43%."
            : level === "BELOW_STANDARD"
              ? "Below Standard. eBay adds 6 percentage points to your final value fee next month, blocks Promoted Listings, and removes eBay International Shipping eligibility. This is urgent."
              : "Above Standard. No surcharge and no discount. Adding 1-day handling and 30-day free returns is the path to Top Rated Plus and a 10% fee discount.";

        const metrics = (data.metrics ?? []).map((m) => ({
          key: m.metricKey ?? "",
          value: Number(m.value ?? 0),
          level: m.level ?? "",
          threshold_lower: Number(m.thresholdLowerBound ?? 0),
          threshold_upper: Number(m.thresholdUpperBound ?? 0),
        }));

        const structured = {
          standards_level: level,
          program: data.program ?? args.program,
          cycle: data.cycle?.cycleType ?? args.cycle,
          evaluation_date: shortDate(data.cycle?.evaluationDate),
          evaluation_reason: data.evaluationReason ?? "",
          metrics,
          fee_implication: feeImplication,
        };

        const md = [
          `# Seller standard: **${level}**`,
          ``,
          feeImplication,
          ``,
          metrics.length > 0
            ? mdTable(
                ["Metric", "Value", "Level", "Threshold"],
                metrics.map((m) => [m.key, m.value, m.level, `${m.threshold_lower}–${m.threshold_upper}`])
              )
            : "_No metric detail returned for this cycle._",
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_list_orders",
    {
      title: "List Recent Orders",
      description: `List recent orders with buyer, item, total, marketplace fee, and fulfillment status.

Note that this returns only transactions that have completed checkout — pending-payment purchases are excluded. Also note that eBay's order data does NOT include returns or refunds; for a true financial picture use ebay_get_order_earnings.

Rate limit: 100,000 calls/day.

Args:
  - days_back (number): 1-730, default 30
  - fulfillment_status ('NOT_STARTED_OR_IN_PROGRESS'|'FULFILLED_OR_IN_PROGRESS', optional): eBay supports only these two combinations
  - limit (number): 1-200, default 50
  - offset (number): For paging
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "total": number, "count": number, "offset": number, "has_more": boolean,
    "orders": [ {
      "order_id": string, "date": string, "buyer": string,
      "items": string, "total": number, "marketplace_fee": number,
      "fulfillment_status": string, "payment_status": string
    } ],
    "totals": { "revenue": number, "marketplace_fees": number, "order_count": number }
  }

Examples:
  - Use when: "What sold this month?" -> days_back=30
  - Use when: "What still needs shipping?" -> fulfillment_status='NOT_STARTED_OR_IN_PROGRESS'
  - Don't use when: You need true net after refunds — use ebay_get_order_earnings.`,
      inputSchema: {
        days_back: daysBackField(30, 730),
        fulfillment_status: z
          .enum(["NOT_STARTED_OR_IN_PROGRESS", "FULFILLED_OR_IN_PROGRESS"])
          .optional()
          .describe("eBay supports only these two status combinations"),
        limit: limitField(200, 50),
        offset: offsetField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        days_back: number;
        fulfillment_status?: string;
        limit: number;
        offset: number;
        response_format: ResponseFormat;
      }) => {
        const filters = [`creationdate:[${isoInstant(daysAgo(args.days_back))}..${isoInstant(new Date())}]`];
        if (args.fulfillment_status === "NOT_STARTED_OR_IN_PROGRESS") {
          filters.push("orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}");
        } else if (args.fulfillment_status === "FULFILLED_OR_IN_PROGRESS") {
          filters.push("orderfulfillmentstatus:{FULFILLED|IN_PROGRESS}");
        }

        const data = await ebayRequest<OrdersResponse>("/sell/fulfillment/v1/order", {
          query: { limit: args.limit, offset: args.offset },
          filters,
          filterStyle: "comma",
        });

        const orders = data.orders ?? [];
        if (orders.length === 0) {
          return toolResult(
            args.response_format,
            `No orders in the last ${args.days_back} days.`,
            { total: 0, count: 0, offset: args.offset, has_more: false, orders: [] }
          );
        }

        const rows = orders.map((o) => ({
          order_id: o.orderId ?? "",
          date: shortDate(o.creationDate),
          buyer: o.buyer?.username ?? "",
          items: (o.lineItems ?? []).map((li) => li.title ?? "").join("; ").slice(0, 90),
          total: Number(num(o.pricingSummary?.total).toFixed(2)),
          marketplace_fee: Number(num(o.totalMarketplaceFee).toFixed(2)),
          fulfillment_status: o.orderFulfillmentStatus ?? "",
          payment_status: o.orderPaymentStatus ?? "",
        }));

        const revenue = rows.reduce((a, r) => a + r.total, 0);
        const fees = rows.reduce((a, r) => a + r.marketplace_fee, 0);
        const meta = { total: data.total ?? rows.length, count: rows.length, offset: args.offset, limit: args.limit };

        const structured = {
          ...pagination(meta),
          orders: rows,
          totals: {
            revenue: Number(revenue.toFixed(2)),
            marketplace_fees: Number(fees.toFixed(2)),
            order_count: rows.length,
          },
        };

        const md = [
          `# Orders — last ${args.days_back} days`,
          ``,
          `${rows.length} orders · ${usd(revenue)} revenue · ${usd(fees)} marketplace fees (${
            revenue > 0 ? ((fees / revenue) * 100).toFixed(1) : "0"
          }%)`,
          ``,
          mdTable(
            ["Date", "Item", "Total", "Fee", "Status"],
            rows.map((r) => [r.date, r.items.slice(0, 45), usd(r.total), usd(r.marketplace_fee), r.fulfillment_status])
          ),
          paginationNote(meta),
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_list_ad_campaigns",
    {
      title: "List Promoted Listings Campaigns",
      description: `List your Promoted Listings campaigns with status, funding model, ad rate, and budget.

Promoted Listings General (formerly Standard) charges a percentage of the total sale, only when the item sells within 30 days of a click. Promoted Listings Priority (formerly Advanced) charges per click regardless of sale. Knowing which model each campaign uses changes how you read the spend.

eBay does not publish suggested ad rates by category anywhere public — they are computed per-listing daily and visible only in Seller Hub. Do not assume a benchmark; measure your own.

Rate limit: the Marketing ads resource allows 10,000 calls/day.

Args:
  - campaign_status ('RUNNING'|'PAUSED'|'ENDED'|'SCHEDULED', optional)
  - limit (number): 1-200, default 50
  - offset (number): For paging
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "total": number, "count": number, "offset": number, "has_more": boolean,
    "campaigns": [ {
      "campaign_id": string, "name": string, "status": string,
      "funding_model": string, "bid_percentage": string,
      "ad_rate_strategy": string, "daily_budget": number,
      "start_date": string, "end_date": string
    } ]
  }

Examples:
  - Use when: "What ad campaigns am I running and at what rate?"
  - Use when: "Which campaigns are still live?" -> campaign_status='RUNNING'
  - Don't use when: You want actual ad spend — that appears per-transaction in ebay_list_transactions.`,
      inputSchema: {
        campaign_status: z.enum(["RUNNING", "PAUSED", "ENDED", "SCHEDULED"]).optional(),
        limit: limitField(200, 50),
        offset: offsetField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        campaign_status?: string;
        limit: number;
        offset: number;
        response_format: ResponseFormat;
      }) => {
        const data = await ebayRequest<CampaignsResponse>("/sell/marketing/v1/ad_campaign", {
          query: {
            campaign_status: args.campaign_status,
            limit: args.limit,
            offset: args.offset,
          },
        });

        const campaigns = (data.campaigns ?? []).map((c) => ({
          campaign_id: c.campaignId ?? "",
          name: c.campaignName ?? "",
          status: c.campaignStatus ?? "",
          funding_model: c.fundingStrategy?.fundingModel ?? "",
          bid_percentage: c.fundingStrategy?.bidPercentage ?? "",
          ad_rate_strategy: c.fundingStrategy?.adRateStrategy ?? "",
          daily_budget: num(c.budget?.daily?.amount),
          start_date: shortDate(c.startDate),
          end_date: shortDate(c.endDate),
        }));

        if (campaigns.length === 0) {
          return toolResult(
            args.response_format,
            `No Promoted Listings campaigns found${args.campaign_status ? ` with status ${args.campaign_status}` : ""}.`,
            { total: 0, count: 0, offset: args.offset, has_more: false, campaigns: [] }
          );
        }

        const meta = { total: data.total ?? campaigns.length, count: campaigns.length, offset: args.offset, limit: args.limit };
        const structured = { ...pagination(meta), campaigns };

        const md = [
          `# Promoted Listings campaigns`,
          ``,
          mdTable(
            ["Name", "Status", "Model", "Ad rate", "Strategy", "Started"],
            campaigns.map((c) => [
              c.name,
              c.status,
              c.funding_model,
              c.bid_percentage ? `${c.bid_percentage}%` : "—",
              c.ad_rate_strategy || "—",
              c.start_date,
            ])
          ),
          paginationNote(meta),
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );
}
