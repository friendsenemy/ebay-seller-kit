/**
 * OAuth token management.
 *
 * Two token kinds:
 *   - USER token  (authorization_code -> refresh_token grant) for every Sell API
 *   - APP  token  (client_credentials grant) for Buy Browse and Commerce Taxonomy
 *
 * Both access tokens live ~2 hours, so they are cached in memory and refreshed
 * 5 minutes before expiry. The refresh token itself lasts ~18 months.
 */

import { HOSTS, SCOPES, TRADING_ENDPOINT, TRADING_SITE_ID } from "../constants.js";

interface CachedToken {
  token: string;
  expiresAt: number;
}

let userToken: CachedToken | null = null;
let appToken: CachedToken | null = null;

const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

function credentials(): { clientId: string; clientSecret: string } {
  const clientId = process.env.EBAY_CLIENT_ID;
  const clientSecret = process.env.EBAY_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new AuthError(
      "Missing EBAY_CLIENT_ID or EBAY_CLIENT_SECRET. Run `npm run setup` to create a .env file, " +
        "or copy .env.example to .env and fill in your Production keyset from " +
        "developer.ebay.com -> Application Keys."
    );
  }
  return { clientId, clientSecret };
}

function basicAuthHeader(): string {
  const { clientId, clientSecret } = credentials();
  return "Basic " + Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
}

async function requestToken(body: URLSearchParams): Promise<{ access_token: string; expires_in: number }> {
  const res = await fetch(`${HOSTS.api}/identity/v1/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: basicAuthHeader(),
    },
    body: body.toString(),
  });

  const text = await res.text();
  if (!res.ok) {
    let detail = text;
    try {
      const parsed = JSON.parse(text) as { error?: string; error_description?: string };
      detail = parsed.error_description || parsed.error || text;
    } catch {
      /* keep raw text */
    }
    if (res.status === 400 && /invalid_grant/i.test(text)) {
      throw new AuthError(
        `eBay rejected the refresh token (invalid_grant). This usually means the refresh token has ` +
          `expired (they last 18 months) or the scopes changed. Re-run \`npm run setup\` to get a new one. ` +
          `eBay said: ${detail}`
      );
    }
    throw new AuthError(`OAuth token request failed (HTTP ${res.status}): ${detail}`);
  }

  return JSON.parse(text) as { access_token: string; expires_in: number };
}

/** Access token representing YOU as an eBay seller. Required by every Sell API. */
export async function getUserToken(): Promise<string> {
  if (userToken && Date.now() < userToken.expiresAt - EXPIRY_MARGIN_MS) {
    return userToken.token;
  }

  const refreshToken = process.env.EBAY_REFRESH_TOKEN;
  if (!refreshToken) {
    throw new AuthError(
      "Missing EBAY_REFRESH_TOKEN. The Sell APIs (your listings, orders, fees, traffic) need a user " +
        "token, which requires a one-time browser consent flow. Run `npm run setup` — it walks you " +
        "through it and writes the token to .env."
    );
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    scope: SCOPES.join(" "),
  });

  const data = await requestToken(body);
  if (!identityChecked) {
    await assertIdentity(data.access_token);
    identityChecked = true;
  }
  userToken = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return userToken.token;
}

let identityChecked = false;

/** Ask eBay which seller a user token belongs to. */
export async function sellerForToken(accessToken: string): Promise<string> {
  const res = await fetch(TRADING_ENDPOINT, {
    method: "POST",
    headers: {
      "X-EBAY-API-COMPATIBILITY-LEVEL": "1193",
      "X-EBAY-API-CALL-NAME": "GetUser",
      "X-EBAY-API-SITEID": TRADING_SITE_ID,
      "X-EBAY-API-IAF-TOKEN": accessToken,
      "Content-Type": "text/xml",
    },
    body:
      '<?xml version="1.0" encoding="utf-8"?><GetUserRequest xmlns="urn:ebay:apis:eBLBaseComponents">' +
      "<DetailLevel>ReturnSummary</DetailLevel></GetUserRequest>",
  });
  const xml = await res.text();
  return (xml.match(/<UserID>([^<]+)<\/UserID>/) || [])[1] || "";
}

/**
 * Refuse to run if this profile's token belongs to a different seller than the
 * one recorded at setup — the "credentials copied into the wrong profile" case.
 */
async function assertIdentity(accessToken: string): Promise<void> {
  const expected = (process.env.EBAY_SELLER_USERNAME || "").toLowerCase();
  if (!expected) {
    throw new AuthError("EBAY_SELLER_USERNAME is missing from this profile. Re-run setup for it.");
  }
  const actual = (await sellerForToken(accessToken)).toLowerCase();
  if (actual !== expected) {
    throw new AuthError(
      `STOPPED: this profile's token belongs to a different seller than the one this profile was set up ` +
        `for. No call was made. Re-run setup for profile "${process.env.EBAY_PROFILE}" while signed in to ` +
        `the correct eBay account.`
    );
  }
}

/** Application token for public data (Buy Browse, Commerce Taxonomy). No consent needed. */
export async function getAppToken(): Promise<string> {
  if (appToken && Date.now() < appToken.expiresAt - EXPIRY_MARGIN_MS) {
    return appToken.token;
  }

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    scope: "https://api.ebay.com/oauth/api_scope",
  });

  const data = await requestToken(body);
  appToken = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return appToken.token;
}

/**
 * Exchange a one-time authorization code for a refresh token.
 * Used only by the setup wizard. The code expires ~5 minutes after issue.
 */
export async function exchangeAuthorizationCode(
  code: string,
  ruName: string
): Promise<{ refresh_token: string; refresh_token_expires_in: number; access_token: string }> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: ruName,
  });

  const res = await fetch(`${HOSTS.api}/identity/v1/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: basicAuthHeader(),
    },
    body: body.toString(),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new AuthError(
      `Could not exchange the authorization code (HTTP ${res.status}). ` +
        `The most common causes are: the code expired (they last about 5 minutes — restart the flow), ` +
        `the code was not fully URL-decoded, or the RuName does not match the one the consent URL used. ` +
        `eBay said: ${text}`
    );
  }

  return JSON.parse(text) as {
    refresh_token: string;
    refresh_token_expires_in: number;
    access_token: string;
  };
}

/** Build the browser consent URL the seller opens once to authorize this app. */
export function buildConsentUrl(clientId: string, ruName: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: ruName,
    scope: SCOPES.join(" "),
    prompt: "login",
  });
  return `${HOSTS.auth}/oauth2/authorize?${params.toString()}`;
}

/** Test-only: clear cached access tokens. */
export function resetTokenCache(): void {
  userToken = null;
  appToken = null;
  identityChecked = false;
}
