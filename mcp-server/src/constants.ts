/**
 * Shared constants. API hosts are deliberately split: eBay serves the Finances
 * API from apiz.ebay.com, not api.ebay.com. Using the wrong host returns 404.
 */

export const IS_SANDBOX = process.env.EBAY_ENV === "sandbox";

export const HOSTS = {
  /** Most APIs. */
  api: IS_SANDBOX ? "https://api.sandbox.ebay.com" : "https://api.ebay.com",
  /** Sell Finances, and the payment_dispute resource of Sell Fulfillment. */
  apiz: IS_SANDBOX ? "https://apiz.sandbox.ebay.com" : "https://apiz.ebay.com",
  /** Commerce Media API (image upload). */
  apim: IS_SANDBOX ? "https://apim.sandbox.ebay.com" : "https://apim.ebay.com",
  /** OAuth token exchange + consent. */
  auth: IS_SANDBOX ? "https://auth.sandbox.ebay.com" : "https://auth.ebay.com",
} as const;

/** Legacy XML Trading API endpoint — the only path to edit pre-Inventory-API listings. */
export const TRADING_ENDPOINT = IS_SANDBOX
  ? "https://api.sandbox.ebay.com/ws/api.dll"
  : "https://api.ebay.com/ws/api.dll";

/** Post-Order API v2 — returns, cases, inquiries, cancellations. Uses IAF auth, not Bearer. */
export const POSTORDER_BASE = IS_SANDBOX
  ? "https://api.sandbox.ebay.com/post-order/v2"
  : "https://api.ebay.com/post-order/v2";

export const TRADING_COMPATIBILITY_LEVEL = "1449";
export const TRADING_SITE_ID = "0"; // 0 = eBay US

export const MARKETPLACE_ID = process.env.EBAY_MARKETPLACE_ID || "EBAY_US";

/** Truncate any single tool response beyond this many characters. */
export const CHARACTER_LIMIT = 25_000;

export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Every scope this server can use. Request all of them during the consent flow —
 * adding a scope later invalidates the refresh token and forces you to redo it.
 *
 * This list must contain ONLY scopes the keyset is actually granted. eBay rejects
 * the entire authorization request with invalid_scope if you ask for even one it
 * has not granted, which surfaces as "the login failed" and sends you hunting in
 * the wrong place.
 *
 * Three scopes were removed because this keyset is not granted them. Do not add
 * them back without first confirming they appear in the Select OAuth Scopes
 * dialog for the production keyset: the two commerce feedback scopes, and the
 * finances earnings-read scope that covers the order-earnings endpoints.
 * The order-earnings endpoints are therefore unavailable; the per-order fee math
 * is reconstructed from the transaction ledger instead, which is what
 * ebay_get_order_earnings already does.
 */
export const SCOPES = [
  "https://api.ebay.com/oauth/api_scope",
  "https://api.ebay.com/oauth/api_scope/sell.inventory",
  "https://api.ebay.com/oauth/api_scope/sell.inventory.readonly",
  "https://api.ebay.com/oauth/api_scope/sell.fulfillment",
  "https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly",
  "https://api.ebay.com/oauth/api_scope/sell.finances",
  "https://api.ebay.com/oauth/api_scope/sell.marketing",
  "https://api.ebay.com/oauth/api_scope/sell.marketing.readonly",
  "https://api.ebay.com/oauth/api_scope/sell.analytics.readonly",
  "https://api.ebay.com/oauth/api_scope/sell.account",
  "https://api.ebay.com/oauth/api_scope/sell.account.readonly",
  // Payment disputes live under their own scope, separate from sell.fulfillment.
  "https://api.ebay.com/oauth/api_scope/sell.payment.dispute",
] as const;

/**
 * Documented default daily call limits for a new production application.
 * Surfaced in tool descriptions so the agent budgets calls instead of
 * discovering the ceiling by hitting a 429.
 */
export const RATE_LIMITS: Record<string, number> = {
  "sell.analytics.traffic_report": 100,
  "sell.finances": 15_000,
  "sell.fulfillment.order": 100_000,
  "sell.marketing.ads": 10_000,
  "sell.inventory": 2_000_000,
  "buy.browse": 5_000,
  "commerce.taxonomy": 5_000,
};

export enum ResponseFormat {
  MARKDOWN = "markdown",
  JSON = "json",
}
