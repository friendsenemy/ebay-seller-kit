/**
 * Account protection: health metrics, payment disputes, returns and cases,
 * and VeRO risk screening.
 *
 * An honest boundary runs through this file. Some of it is fully automatable —
 * disputes, returns, case appeals, health metrics. Some of it is not, because
 * eBay removed the APIs:
 *
 *   - The Sell Compliance API, which used to report listing policy violations,
 *     was DECOMMISSIONED on 2026-03-30 with no replacement. Violations are now
 *     visible only in Seller Hub and email.
 *   - There is no seller-side VeRO API at all. You cannot list takedowns against
 *     you, appeal one, or query rights owners. eBay states these removals "are
 *     not eBay's decision" and that it will honor them "even if the item is
 *     genuine."
 *
 * Where detection and appeal are closed, prevention is the only lever, which is
 * what ebay_assess_vero_risk exists for.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MARKETPLACE_ID, POSTORDER_BASE, ResponseFormat, REQUEST_TIMEOUT_MS } from "../constants.js";
import { dryRunField, limitField, offsetField, responseFormatField } from "../schemas.js";
import { ebayRequest } from "../services/client.js";
import { getUserToken } from "../services/auth.js";
import { guard, mdTable, money, num, shortDate, toolResult, usd } from "../services/format.js";
import { assessVeroRisk } from "../domain/vero.js";
import type { EbayAmount } from "../types.js";

const DISPUTE_OPTS = { host: "apiz" as const, filterStyle: "comma" as const };

interface Metric {
  metricKey?: string;
  value?: number | string;
  benchmark?: { metadata?: { average?: number | string }; rating?: string; basis?: string };
}

interface CustomerServiceMetricResponse {
  marketplaceId?: string;
  evaluationCycle?: { evaluationType?: string; cycleType?: string; startDate?: string; endDate?: string };
  dimensionMetrics?: Array<{
    dimension?: { dimensionKey?: string; name?: string; value?: string };
    metrics?: Metric[];
  }>;
}

interface DisputeSummary {
  paymentDisputeId?: string;
  orderId?: string;
  buyerUsername?: string;
  amount?: EbayAmount;
  reason?: string;
  paymentDisputeStatus?: string;
  openDate?: string;
  respondByDate?: string;
  sellerResponse?: string;
}

/** Post-Order v2 uses the legacy IAF auth scheme; a Bearer header is rejected outright. */
async function postOrderRequest<T>(
  path: string,
  opts: { method?: "GET" | "POST"; query?: Record<string, string | number | undefined>; body?: unknown } = {}
): Promise<T> {
  const token = await getUserToken();
  const url = new URL(POSTORDER_BASE + path);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined && v !== "") url.searchParams.append(k, String(v));
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url.toString(), {
      method: opts.method ?? "GET",
      headers: {
        Authorization: `IAF ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-EBAY-C-MARKETPLACE-ID": MARKETPLACE_ID,
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `Post-Order API ${path} failed (HTTP ${res.status}): ${text.slice(0, 400)}. Note this API uses "Authorization: IAF <token>" rather than Bearer, and several of its methods were decommissioned during 2026.`
      );
    }
    return text.trim() ? (JSON.parse(text) as T) : ({} as T);
  } finally {
    clearTimeout(timer);
  }
}

function writesEnabled(): boolean {
  return String(process.env.EBAY_ALLOW_WRITES ?? "false").toLowerCase() === "true";
}

export function registerProtectTools(server: McpServer): void {
  server.registerTool(
    "ebay_check_account_health",
    {
      title: "Check Account Health and Fee Surcharge Risk",
      description: `Pull seller standards plus the item-not-as-described and item-not-received service metrics, compared against eBay's peer benchmarks, and report fee surcharge exposure.

This is the early-warning system for the largest controllable fee risk in this business. If your INAD rate is rated Very High, eBay adds 5 percentage points to your final value fee in that category the following month, rising to 6 after four consecutive months. On a 12.7% base that is a 40% increase in fee burden.

Two protections worth knowing, both in eBay's service metrics policy: a High or Very High rating is adjusted down to Average if the underlying rate is below 1%, and a Very High rating does not affect your account unless it involves at least 10 reports from 10 unique buyers. A small seller with two bad months is usually not in danger.

Metrics are evaluated per top-level category, so a surcharge can hit one category while others stay clean. Use evaluation_type='PROJECTED' for a daily-updating forecast, or 'CURRENT' for the official monthly result computed on the 20th.

Rate limits are tight here: 400 calls/day for service metrics and 100/day for seller standards. Poll once or twice daily, not per request.

Args:
  - evaluation_type ('CURRENT'|'PROJECTED'): Default 'PROJECTED' for early warning
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "seller_standard": string,
    "surcharge_risk": "none"|"warning"|"active",
    "estimated_fee_impact_pct": number,
    "metrics": [ {
      "metric_type": string, "category": string,
      "rate_pct": number, "peer_average_pct": number,
      "rating": string, "transaction_count": number
    } ],
    "alerts": string[], "recommendations": string[]
  }

Examples:
  - Use when: "Is my account healthy?" or "Am I at risk of a fee surcharge?"
  - Use when: Running a weekly or daily check-in
  - Don't use when: You want traffic data — use ebay_get_traffic_report.`,
      inputSchema: {
        evaluation_type: z
          .enum(["CURRENT", "PROJECTED"])
          .default("PROJECTED")
          .describe("PROJECTED updates daily and gives early warning; CURRENT is the official monthly result"),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args: { evaluation_type: "CURRENT" | "PROJECTED"; response_format: ResponseFormat }) => {
      const safe = async <T>(fn: () => Promise<T>): Promise<T | null> => {
        try {
          return await fn();
        } catch {
          return null;
        }
      };

      const [standards, inad, inr] = await Promise.all([
        safe(() =>
          ebayRequest<{ standardsLevel?: string }>(`/sell/analytics/v1/seller_standards_profile/PROGRAM_US/CURRENT`)
        ),
        safe(() =>
          ebayRequest<CustomerServiceMetricResponse>(
            `/sell/analytics/v1/customer_service_metric/ITEM_NOT_AS_DESCRIBED/${args.evaluation_type}`,
            { query: { evaluation_marketplace_id: MARKETPLACE_ID } }
          )
        ),
        safe(() =>
          ebayRequest<CustomerServiceMetricResponse>(
            `/sell/analytics/v1/customer_service_metric/ITEM_NOT_RECEIVED/${args.evaluation_type}`,
            { query: { evaluation_marketplace_id: MARKETPLACE_ID } }
          )
        ),
      ]);

      const rows: Array<{
        metric_type: string;
        category: string;
        rate_pct: number;
        peer_average_pct: number;
        rating: string;
        transaction_count: number;
      }> = [];

      const collect = (label: string, data: CustomerServiceMetricResponse | null) => {
        for (const dm of data?.dimensionMetrics ?? []) {
          const rate = dm.metrics?.find((m) => m.metricKey === "RATE");
          const txn = dm.metrics?.find((m) => m.metricKey === "TRANSACTION_COUNT");
          if (!rate) continue;
          rows.push({
            metric_type: label,
            category: dm.dimension?.value ?? dm.dimension?.name ?? "All",
            rate_pct: Number(rate.value ?? 0),
            peer_average_pct: Number(rate.benchmark?.metadata?.average ?? 0),
            rating: rate.benchmark?.rating ?? "NOT_APPLICABLE",
            transaction_count: Number(txn?.value ?? 0),
          });
        }
      };
      collect("ITEM_NOT_AS_DESCRIBED", inad);
      collect("ITEM_NOT_RECEIVED", inr);

      const alerts: string[] = [];
      const recommendations: string[] = [];
      let surchargeRisk: "none" | "warning" | "active" = "none";
      let feeImpact = 0;

      const level = standards?.standardsLevel ?? "UNKNOWN";
      if (level === "BELOW_STANDARD") {
        surchargeRisk = "active";
        feeImpact += 6;
        alerts.push(
          "Seller standard is BELOW STANDARD. eBay adds 6 percentage points to your final value fee next month, blocks Promoted Listings entirely, and removes eBay International Shipping eligibility. This is the most urgent thing on your account."
        );
      }

      for (const r of rows) {
        // eBay's own safety valves: sub-1% rates are adjusted down, and fewer than
        // 10 reports from 10 unique buyers does not affect the account.
        const materiallyExposed = r.rating === "VERY_HIGH" && r.rate_pct >= 1 && r.transaction_count >= 10;
        if (materiallyExposed) {
          surchargeRisk = "active";
          if (r.metric_type === "ITEM_NOT_AS_DESCRIBED") feeImpact += 5;
          alerts.push(
            `${r.metric_type} in "${r.category}" is rated VERY HIGH at ${r.rate_pct}% against a peer average of ${r.peer_average_pct}%. ${
              r.metric_type === "ITEM_NOT_AS_DESCRIBED"
                ? "This adds 5 percentage points to your final value fee in that category next month."
                : "This damages search placement and seller standing."
            }`
          );
        } else if (r.rating === "VERY_HIGH" || r.rating === "HIGH") {
          if (surchargeRisk === "none") surchargeRisk = "warning";
          alerts.push(
            `${r.metric_type} in "${r.category}" is rated ${r.rating} at ${r.rate_pct}% (peer average ${r.peer_average_pct}%), but ${
              r.rate_pct < 1
                ? "the rate is under 1%, so eBay adjusts the rating down to Average and no surcharge applies."
                : "it is below the 10-reports-from-10-unique-buyers threshold, so it does not affect your account yet."
            } Worth watching.`
          );
        }
      }

      if (rows.some((r) => r.metric_type === "ITEM_NOT_AS_DESCRIBED" && r.rating !== "LOW")) {
        recommendations.push(
          "The INAD rate is driven almost entirely by condition and authenticity disputes in this category. The defenses are a numeric condition grade, a complete defect census, and photographs of every chip — describing damage honestly is a fee lever, not just good manners."
        );
      }
      if (level === "TOP_RATED") {
        recommendations.push(
          "You are Top Rated. Make sure every listing carries 1-day handling and 30-day free returns so it actually qualifies for Top Rated Plus — the 10% fee discount is per-listing, not automatic from account status."
        );
      } else if (level === "ABOVE_STANDARD") {
        recommendations.push(
          "Getting to Top Rated is worth 10% off every final value fee. Requirements: 100+ transactions and $1,000+ sales in 12 months, defect rate at or under 0.5%, cases closed without resolution at or under 0.3%, late shipment at or under 3%, and tracking uploaded on time for 95%+ of orders."
        );
      }

      recommendations.push(
        "Listing policy violations are no longer readable through any API — eBay decommissioned the Compliance API on 2026-03-30. Check Seller Hub → Seller Help and your eBay Messages manually for those."
      );

      const structured = {
        seller_standard: level,
        surcharge_risk: surchargeRisk,
        estimated_fee_impact_pct: feeImpact,
        metrics: rows,
        alerts,
        recommendations,
      };

      const md = [
        `# Account health`,
        ``,
        `Seller standard: **${level}** · Surcharge risk: **${surchargeRisk.toUpperCase()}**${
          feeImpact > 0 ? ` (+${feeImpact} percentage points on final value fees)` : ""
        }`,
        ``,
        rows.length > 0
          ? mdTable(
              ["Metric", "Category", "Your rate", "Peer avg", "Rating", "Txns"],
              rows.map((r) => [
                r.metric_type === "ITEM_NOT_AS_DESCRIBED" ? "INAD" : "INR",
                r.category,
                `${r.rate_pct}%`,
                `${r.peer_average_pct}%`,
                r.rating,
                r.transaction_count,
              ])
            )
          : "_No service metric data returned. This is normal for accounts with low recent transaction volume._",
        alerts.length > 0 ? `\n## Alerts\n\n` + alerts.map((a) => `- ${a}`).join("\n") : "\n_No alerts._",
        recommendations.length > 0 ? `\n## Recommendations\n\n` + recommendations.map((r) => `- ${r}`).join("\n") : "",
      ].join("\n");

      return toolResult(args.response_format, md, structured);
    })
  );

  server.registerTool(
    "ebay_list_payment_disputes",
    {
      title: "List Payment Disputes and Their Deadlines",
      description: `List payment disputes (buyer chargebacks) with amounts, reasons, status, and — critically — the date by which you must respond.

You get roughly 5 calendar days to respond to a dispute, and disputed funds can be held for up to 90 days. A missed deadline is an automatic loss. This tool surfaces the clock.

Note that a payment dispute is distinct from an eBay return or INAD case: disputes are filed with the buyer's payment provider and eBay charges a $20 dispute fee when you are found responsible.

Args:
  - days_back (number): 1-540, default 90. eBay allows an 18-month reach-back but a maximum 90-day span per query.
  - status (string, optional): OPEN, ACTION_NEEDED, CLOSED
  - limit (number): 1-200, default 50
  - offset (number): For paging
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "total": number, "count": number,
    "disputes": [ {
      "dispute_id": string, "order_id": string, "buyer": string,
      "amount": number, "reason": string, "status": string,
      "opened": string, "respond_by": string, "days_left": number,
      "seller_response": string
    } ],
    "action_needed": number, "urgent": number, "total_at_risk": number
  }

Examples:
  - Use when: "Do I have any disputes open?" or as part of a daily check-in
  - Don't use when: Looking at returns — use ebay_list_returns.`,
      inputSchema: {
        days_back: z.number().int().min(1).max(540).default(90),
        status: z.enum(["OPEN", "ACTION_NEEDED", "CLOSED"]).optional(),
        limit: limitField(200, 50),
        offset: offsetField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        days_back: number;
        status?: string;
        limit: number;
        offset: number;
        response_format: ResponseFormat;
      }) => {
        // eBay caps the queryable span at 90 days even though reach-back is 18 months.
        const span = Math.min(args.days_back, 90);
        const from = new Date(Date.now() - span * 86_400_000).toISOString().slice(0, 10);
        const to = new Date().toISOString().slice(0, 10);

        const data = await ebayRequest<{ paymentDisputeSummaries?: DisputeSummary[]; total?: number }>(
          "/sell/fulfillment/v1/payment_dispute_summary",
          {
            ...DISPUTE_OPTS,
            query: {
              open_date_from: from,
              open_date_to: to,
              payment_dispute_status: args.status,
              limit: args.limit,
              offset: args.offset,
            },
          }
        );

        const list = data.paymentDisputeSummaries ?? [];
        if (list.length === 0) {
          return toolResult(
            args.response_format,
            `# No payment disputes\n\nNothing open in the last ${span} days. That is the result you want.`,
            { total: 0, count: 0, disputes: [], action_needed: 0, urgent: 0, total_at_risk: 0 }
          );
        }

        const now = Date.now();
        const disputes = list.map((d) => {
          const respondBy = d.respondByDate ?? "";
          const daysLeft = respondBy
            ? Math.floor((new Date(respondBy).getTime() - now) / 86_400_000)
            : -999;
          return {
            dispute_id: d.paymentDisputeId ?? "",
            order_id: d.orderId ?? "",
            buyer: d.buyerUsername ?? "",
            amount: num(d.amount),
            reason: d.reason ?? "",
            status: d.paymentDisputeStatus ?? "",
            opened: shortDate(d.openDate),
            respond_by: shortDate(respondBy),
            days_left: daysLeft === -999 ? 0 : daysLeft,
            seller_response: d.sellerResponse ?? "",
          };
        });

        const actionNeeded = disputes.filter((d) => d.status === "ACTION_NEEDED").length;
        const urgent = disputes.filter((d) => d.status === "ACTION_NEEDED" && d.days_left <= 2).length;
        const atRisk = disputes.filter((d) => d.status !== "CLOSED").reduce((a, d) => a + d.amount, 0);

        const structured = {
          total: data.total ?? disputes.length,
          count: disputes.length,
          disputes,
          action_needed: actionNeeded,
          urgent,
          total_at_risk: Number(atRisk.toFixed(2)),
        };

        const md = [
          `# Payment disputes`,
          ``,
          `${disputes.length} in the last ${span} days · **${actionNeeded} need action**${
            urgent > 0 ? ` · **${urgent} due within 2 days**` : ""
          } · ${usd(atRisk)} at risk`,
          ``,
          mdTable(
            ["Dispute", "Amount", "Reason", "Status", "Respond by", "Days left"],
            disputes.map((d) => [
              d.dispute_id.slice(0, 16),
              usd(d.amount),
              d.reason,
              d.status,
              d.respond_by,
              d.status === "ACTION_NEEDED" ? (d.days_left <= 2 ? `**${d.days_left}**` : String(d.days_left)) : "—",
            ])
          ),
          urgent > 0
            ? `\n**${urgent} dispute(s) are due within 2 days.** Missing the deadline is an automatic loss plus a $20 dispute fee.`
            : "",
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_get_payment_dispute",
    {
      title: "Get Payment Dispute Detail and Evidence Requirements",
      description: `Retrieve the full detail of one payment dispute: the buyer's reason, the line items, the money at stake, exactly which evidence eBay is asking for, and the deadline for each.

Read this before contesting. eBay requests specific evidence types and each carries its own respond-by date.

One important quirk: PROOF_OF_DELIVERY cannot be supplied as an uploaded file. For an item-not-received dispute you supply tracking by creating a shipping fulfillment on the order instead, and eBay picks it up automatically.

Args:
  - dispute_id (string, required)
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "dispute_id": string, "order_id": string, "buyer": string,
    "amount": number, "reason": string, "status": string,
    "respond_by": string, "days_left": number, "revision": number,
    "evidence_requests": [ { "type": string, "respond_by": string } ],
    "line_items": [ { "title": string, "item_id": string } ],
    "guidance": string[]
  }

Examples:
  - Use when: A dispute needs action and you need to know what eBay wants
  - Don't use when: You just want the list — use ebay_list_payment_disputes.`,
      inputSchema: {
        dispute_id: z.string().min(1),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args: { dispute_id: string; response_format: ResponseFormat }) => {
      const d = await ebayRequest<
        DisputeSummary & {
          revision?: number;
          evidenceRequests?: Array<{ evidenceType?: string; respondByDate?: string }>;
          lineItems?: Array<{ itemId?: string; title?: string }>;
        }
      >(`/sell/fulfillment/v1/payment_dispute/${encodeURIComponent(args.dispute_id)}`, DISPUTE_OPTS);

      const daysLeft = d.respondByDate
        ? Math.floor((new Date(d.respondByDate).getTime() - Date.now()) / 86_400_000)
        : 0;

      const guidance: string[] = [];
      if (d.reason === "ITEM_NOT_RECEIVED") {
        guidance.push(
          "For item-not-received, do NOT upload tracking as a file — eBay explicitly does not accept PROOF_OF_DELIVERY that way. Instead create a shipping fulfillment on the order with the tracking number, and eBay attaches it to the dispute automatically."
        );
      }
      if (d.reason === "SIGNIFICANTLY_NOT_AS_DESCRIBED") {
        guidance.push(
          "For significantly-not-as-described, a return address is REQUIRED when you contest. Your strongest evidence is the listing's own photographs of the defects plus the written condition grade — which is exactly why photographing every chip matters."
        );
      }
      if (d.reason === "COUNTERFEIT") {
        guidance.push(
          "A counterfeit claim on a vintage sign is serious. Assemble your authentication evidence: raking-light photos showing layered enamel, grommet close-ups, the textured reverse, provenance records, and any AGS or TAC certification."
        );
      }
      guidance.push(
        "Order of operations matters: upload all evidence FIRST, then contest. Once you contest — through this API or through My eBay — the add and update evidence methods stop working."
      );
      guidance.push("Evidence files must be JPEG or PNG and no larger than 1.5 MB each.");

      const structured = {
        dispute_id: d.paymentDisputeId ?? args.dispute_id,
        order_id: d.orderId ?? "",
        buyer: d.buyerUsername ?? "",
        amount: num(d.amount),
        reason: d.reason ?? "",
        status: d.paymentDisputeStatus ?? "",
        respond_by: shortDate(d.respondByDate),
        days_left: daysLeft,
        revision: d.revision ?? 0,
        evidence_requests: (d.evidenceRequests ?? []).map((e) => ({
          type: e.evidenceType ?? "",
          respond_by: shortDate(e.respondByDate),
        })),
        line_items: (d.lineItems ?? []).map((l) => ({ title: l.title ?? "", item_id: l.itemId ?? "" })),
        guidance,
      };

      const md = [
        `# Dispute ${structured.dispute_id}`,
        ``,
        mdTable(
          ["Field", "Value"],
          [
            ["Amount", money(d.amount)],
            ["Reason", structured.reason],
            ["Status", structured.status],
            ["Buyer", structured.buyer],
            ["Respond by", `${structured.respond_by} (${daysLeft} days left)`],
            ["Order", structured.order_id],
          ]
        ),
        structured.evidence_requests.length > 0
          ? `\n## Evidence eBay is requesting\n\n` +
            mdTable(["Type", "Due"], structured.evidence_requests.map((e) => [e.type, e.respond_by]))
          : "",
        `\n## Guidance\n\n` + guidance.map((g) => `- ${g}`).join("\n"),
      ].join("\n");

      return toolResult(args.response_format, md, structured);
    })
  );

  server.registerTool(
    "ebay_respond_to_payment_dispute",
    {
      title: "Contest or Accept a Payment Dispute",
      description: `Formally respond to a payment dispute — either contest it with a written argument, or accept it and refund the buyer.

THIS IS IRREVERSIBLE. Once you contest, you cannot add further evidence. Once you accept, the money is refunded.

Upload any evidence files BEFORE calling this. eBay stops accepting evidence the moment a response is recorded.

The revision number must be current — read it fresh from ebay_get_payment_dispute immediately before responding, or eBay rejects the call as a conflict.

Args:
  - dispute_id (string, required)
  - action ('contest'|'accept', required)
  - note (string): Your written argument, max 1000 characters. Strongly recommended when contesting.
  - return_address (object): Required when contesting a SIGNIFICANTLY_NOT_AS_DESCRIBED dispute
  - dry_run (boolean): Default TRUE
  - response_format ('markdown'|'json')

Returns JSON with schema:
  { "dry_run": boolean, "applied": boolean, "dispute_id": string,
    "action": string, "message": string }

Examples:
  - Use when: The user has reviewed a dispute, evidence is uploaded, and they say contest it
  - Don't use when: Evidence has not been uploaded yet — you lose the ability afterward.`,
      inputSchema: {
        dispute_id: z.string().min(1),
        action: z.enum(["contest", "accept"]),
        note: z.string().max(1000).optional().describe("Written argument, max 1000 characters"),
        return_address: z
          .object({
            addressLine1: z.string(),
            city: z.string(),
            stateOrProvince: z.string(),
            postalCode: z.string(),
            countryCode: z.string().length(2),
            fullName: z.string().optional(),
          })
          .optional()
          .describe("Required when contesting a SIGNIFICANTLY_NOT_AS_DESCRIBED dispute"),
        dry_run: dryRunField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    guard(
      async (args: {
        dispute_id: string;
        action: "contest" | "accept";
        note?: string;
        return_address?: Record<string, string>;
        dry_run: boolean;
        response_format: ResponseFormat;
      }) => {
        if (!writesEnabled()) {
          throw new Error(
            "Refused: responding to a dispute is a write operation and this server is read-only. Set EBAY_ALLOW_WRITES=true in .env and restart."
          );
        }

        const current = await ebayRequest<DisputeSummary & { revision?: number }>(
          `/sell/fulfillment/v1/payment_dispute/${encodeURIComponent(args.dispute_id)}`,
          DISPUTE_OPTS
        );

        if (args.dry_run) {
          return toolResult(
            args.response_format,
            [
              `# Dry run — nothing sent`,
              ``,
              `Would **${args.action.toUpperCase()}** dispute ${args.dispute_id} for ${money(current.amount)} (reason: ${current.reason ?? "—"}).`,
              args.note ? `\nNote to eBay:\n\n> ${args.note}` : "",
              ``,
              args.action === "accept"
                ? `Accepting refunds the buyer. This cannot be undone.`
                : `Contesting locks out any further evidence. Make sure everything is uploaded first.`,
              ``,
              `Call again with \`dry_run: false\` once the user confirms.`,
            ].join("\n"),
            { dry_run: true, applied: false, dispute_id: args.dispute_id, action: args.action, message: "Not sent." }
          );
        }

        const body: Record<string, unknown> = { revision: current.revision ?? 1 };
        if (args.note) body.note = args.note;
        if (args.action === "contest" && args.return_address) body.returnAddress = args.return_address;

        await ebayRequest(
          `/sell/fulfillment/v1/payment_dispute/${encodeURIComponent(args.dispute_id)}/${args.action}`,
          { ...DISPUTE_OPTS, method: "POST", body }
        );

        return toolResult(
          args.response_format,
          `# Dispute ${args.action === "contest" ? "contested" : "accepted"}\n\nDispute ${args.dispute_id} for ${money(current.amount)}.${
            args.action === "contest" ? " No further evidence can be added." : " The buyer has been refunded."
          }`,
          {
            dry_run: false,
            applied: true,
            dispute_id: args.dispute_id,
            action: args.action,
            message: `Dispute ${args.action}ed.`,
          }
        );
      }
    )
  );

  server.registerTool(
    "ebay_list_returns",
    {
      title: "List Return Requests and Cases",
      description: `List open return requests and eBay cases (item not as described, item not received) from the Post-Order API.

Returns and cases are separate from payment disputes: these are filed inside eBay rather than with a payment provider, and cases closed without seller resolution damage your seller standard directly.

Note that this API uses a different authentication scheme internally and several of its methods were decommissioned across 2026. This tool uses only the surviving read paths.

Args:
  - state (string): Return state filter, e.g. 'RETURN_REQUESTED', 'RETURN_OPEN'. Optional.
  - limit (number): 1-100, default 25
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "count": number,
    "returns": [ { "return_id": string, "order_id": string, "state": string,
                   "reason": string, "creation_date": string, "buyer": string,
                   "amount": number } ],
    "guidance": string[]
  }

Examples:
  - Use when: "Do I have any open returns?" or during a daily check-in
  - Don't use when: Looking at chargebacks — use ebay_list_payment_disputes.`,
      inputSchema: {
        state: z.string().optional().describe("Return state filter"),
        limit: limitField(100, 25),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args: { state?: string; limit: number; response_format: ResponseFormat }) => {
      const data = await postOrderRequest<{
        members?: Array<{
          returnId?: string;
          orderId?: string;
          status?: { state?: string };
          creationInfo?: {
            reason?: string;
            creationDate?: { value?: string };
            item?: { itemTitle?: string };
            requestRefundAmount?: { value?: string };
          };
          buyerLoginName?: string;
        }>;
        total?: number;
      }>("/return/search", {
        query: { limit: args.limit, return_state: args.state, role: "SELLER" },
      });

      const members = data.members ?? [];
      if (members.length === 0) {
        return toolResult(
          args.response_format,
          `# No open returns\n\nNothing found${args.state ? ` in state ${args.state}` : ""}.`,
          { count: 0, returns: [], guidance: [] }
        );
      }

      const returns = members.map((m) => ({
        return_id: m.returnId ?? "",
        order_id: m.orderId ?? "",
        state: m.status?.state ?? "",
        reason: m.creationInfo?.reason ?? "",
        creation_date: shortDate(m.creationInfo?.creationDate?.value),
        buyer: m.buyerLoginName ?? "",
        item: m.creationInfo?.item?.itemTitle ?? "",
        amount: Number(m.creationInfo?.requestRefundAmount?.value ?? 0),
      }));

      const guidance = [
        "Cases closed WITHOUT seller resolution count against your seller standard directly. Resolving a return yourself is almost always cheaper than letting eBay decide it.",
        "Item-not-as-described returns are what drive the INAD rate, and a Very High INAD rate adds 5 percentage points to your final value fee in that category. Every avoided INAD return is worth more than the item.",
        "If eBay decided a case against you and you believe that was wrong, a case appeal endpoint does exist — but read the case detail first.",
      ];

      const structured = { count: returns.length, returns, guidance };
      const md = [
        `# Returns and cases`,
        ``,
        `${returns.length} open.`,
        ``,
        mdTable(
          ["Return", "Item", "Reason", "State", "Opened", "Amount"],
          returns.map((r) => [
            r.return_id,
            r.item.slice(0, 35),
            r.reason,
            r.state,
            r.creation_date,
            usd(r.amount),
          ])
        ),
        `\n## Guidance\n\n` + guidance.map((g) => `- ${g}`).join("\n"),
      ].join("\n");

      return toolResult(args.response_format, md, structured);
    })
  );

  server.registerTool(
    "ebay_assess_vero_risk",
    {
      title: "Screen a Listing for Intellectual Property Risk",
      description: `Assess a listing for VeRO (Verified Rights Owner) takedown risk before you publish it, and return specific required actions.

Why this is prevention-only: eBay provides NO seller-side VeRO API. You cannot see takedowns filed against you, cannot appeal one programmatically, and cannot query rights owners. Notices arrive by email. eBay states these removals "are not eBay's decision" and that it will honor a takedown "even if the item is genuine." The appeal path is emailing the rights owner directly. Since detection and appeal are both closed, screening before listing is the only lever available.

This runs entirely locally — no API call, no credentials needed.

It checks for brands with published rights-owner profiles and active enforcement (Harley-Davidson, John Deere, Ford and General Motors all publish profiles and are relevant to petroliana), for the reproduction-plus-live-trademark combination that is the core trigger, for language rights owners explicitly reject as a defense, and for the copied-image and copied-text violations that are separate and independently actionable.

Args:
  - title (string, required)
  - description (string, optional)
  - original_or_reproduction (string, optional): The item specific value
  - own_photos_only (boolean): Whether every photo is yours. Default true.
  - own_description_text (boolean): Whether the text is your own writing. Default true.
  - altered (boolean): Whether the item was repurposed or modified. Default false.
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "risk_level": "low"|"moderate"|"elevated"|"high", "score": number,
    "brands_detected": [ { "name": string, "has_profile": boolean, "severity": string, "note": string } ],
    "declared_reproduction": boolean, "declared_original": boolean,
    "language_flags": [ { "issue": string, "fix": string } ],
    "required_actions": string[], "recommendations": string[], "summary": string
  }

Examples:
  - Use when: Before publishing any listing, especially a reproduction
  - Use when: "Is this listing going to get me in trouble?"
  - Don't use when: Checking whether an existing listing was already reported — no API can tell you that.`,
      inputSchema: {
        title: z.string().min(1).max(200),
        description: z.string().max(50000).optional(),
        original_or_reproduction: z.string().optional(),
        own_photos_only: z.boolean().default(true),
        own_description_text: z.boolean().default(true),
        altered: z.boolean().default(false).describe("Has the item been repurposed or modified from its original form?"),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guard(
      async (args: {
        title: string;
        description?: string;
        original_or_reproduction?: string;
        own_photos_only: boolean;
        own_description_text: boolean;
        altered: boolean;
        response_format: ResponseFormat;
      }) => {
        const a = assessVeroRisk({
          title: args.title,
          description: args.description,
          originalOrReproduction: args.original_or_reproduction,
          ownPhotosOnly: args.own_photos_only,
          ownDescriptionText: args.own_description_text,
          altered: args.altered,
        });

        const structured = {
          risk_level: a.riskLevel,
          score: a.score,
          brands_detected: a.brandsDetected.map((b) => ({
            name: b.name,
            has_profile: b.hasProfile,
            severity: b.severity,
            note: b.note,
          })),
          declared_reproduction: a.declaredReproduction,
          declared_original: a.declaredOriginal,
          language_flags: a.languageFlags,
          required_actions: a.requiredActions,
          recommendations: a.recommendations,
          summary: a.summary,
        };

        const md = [
          `# VeRO risk: **${a.riskLevel.toUpperCase()}** (${a.score}/100)`,
          ``,
          a.summary,
          ``,
          a.brandsDetected.length > 0
            ? `## Brands detected\n\n` +
              mdTable(
                ["Brand", "Publishes VeRO profile", "Severity"],
                a.brandsDetected.map((b) => [b.name, b.hasProfile ? "**YES**" : "no", b.severity])
              ) +
              `\n\n` +
              a.brandsDetected.map((b) => `**${b.name}** — ${b.note}`).join("\n\n")
            : "_No trademarked brands detected in the title or description._",
          a.languageFlags.length > 0
            ? `\n## Language flags\n\n` + a.languageFlags.map((f) => `- **${f.issue}** ${f.fix}`).join("\n")
            : "",
          a.requiredActions.length > 0
            ? `\n## Required before listing\n\n` + a.requiredActions.map((r) => `- ${r}`).join("\n")
            : "",
          `\n## Recommendations\n\n` + a.recommendations.map((r) => `- ${r}`).join("\n"),
          ``,
          `---`,
          ``,
          `_Screening only. eBay provides no API to see VeRO takedowns against your listings or to appeal them — notices arrive by email and the appeal is to contact the rights owner directly. Absence of a published profile does not mean absence of enforcement._`,
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );
}
