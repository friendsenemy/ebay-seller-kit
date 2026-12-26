#!/usr/bin/env node
import "./bootstrap.js";
/**
 * Interactive OAuth setup wizard.
 *
 * The awkward part of eBay's OAuth is that they will not accept localhost or
 * plain HTTP as a redirect URL, so the usual "spin up a local callback server"
 * trick does not work. The reliable path for a solo seller is: open the consent
 * URL in a browser, log in, then copy the `code` parameter out of the address
 * bar and paste it here. That code expires in about five minutes.
 *
 * Run with: npm run setup
 */

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { writeFileSync, existsSync, readFileSync, chmodSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildConsentUrl, exchangeAuthorizationCode, sellerForToken } from "./services/auth.js";
import { profileNameFromArgs, ensureProfileDir } from "./profile.js";
import { SCOPES } from "./constants.js";

const here = dirname(fileURLToPath(import.meta.url));
const PROFILE = profileNameFromArgs();
const ENV_PATH = join(ensureProfileDir(PROFILE), ".env");
// Never let another account's values leak in from the shell.
for (const k of Object.keys(process.env)) if (k.startsWith("EBAY_") && k !== "EBAY_PROFILE" && k !== "EBAY_KIT_HOME") delete process.env[k];

function heading(text: string): void {
  stdout.write(`\n${"─".repeat(72)}\n${text}\n${"─".repeat(72)}\n\n`);
}

/**
 * Accept either a bare code or a full redirect URL, and URL-decode it.
 * Pasting the whole address bar is what people actually do, so handle it.
 */
function extractCode(input: string): string {
  const raw = input.trim();
  if (!raw) throw new Error("Nothing pasted.");

  if (raw.includes("code=")) {
    try {
      const url = new URL(raw);
      const code = url.searchParams.get("code");
      if (code) return code;
    } catch {
      // Not a full URL; fall through to regex.
    }
    const match = raw.match(/[?&]code=([^&\s]+)/);
    if (match && match[1]) return decodeURIComponent(match[1]);
  }

  return decodeURIComponent(raw);
}

function readExistingEnv(): Record<string, string> {
  if (!existsSync(ENV_PATH)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(ENV_PATH, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m && m[1]) out[m[1]] = (m[2] ?? "").trim();
  }
  return out;
}

async function main(): Promise<void> {
  const rl = createInterface({ input: stdin, output: stdout });
  const existing = readExistingEnv();

  const ask = async (question: string, fallback = ""): Promise<string> => {
    const suffix = fallback ? ` [${fallback.length > 24 ? fallback.slice(0, 21) + "..." : fallback}]` : "";
    const answer = (await rl.question(`${question}${suffix}: `)).trim();
    return answer || fallback;
  };

  const askHidden = async (question: string): Promise<string> => {
    const out = rl as unknown as { _writeToOutput?: (s: string) => void; output: NodeJS.WriteStream };
    const original = out._writeToOutput;
    stdout.write(`${question}: `);
    out._writeToOutput = (s: string) => {
      if (s.includes("\n") || s.includes("\r")) stdout.write("\n");
    };
    try {
      return (await rl.question("")).trim();
    } finally {
      out._writeToOutput = original;
    }
  };

  try {
    heading(`eBay Seller Kit — setup for profile "${PROFILE}"`);

    stdout.write(
      [
        "This wizard collects your eBay API credentials and completes the one-time",
        `OAuth consent flow, then writes everything to ${ENV_PATH}.`,
        "Type secrets into THIS window only — never paste them into a chat.",
        "",
        "Before you start, you need a Production keyset from developer.ebay.com.",
        "",
        "IMPORTANT: a new production keyset arrives DISABLED. eBay requires you to",
        "resolve the Marketplace Account Deletion notification requirement first.",
        "Since this is a personal tool that does not store other eBay users' data,",
        "choose the OPT-OUT path — toggle 'Not persisting eBay data' and write a",
        "one-line justification. That activates your key immediately.",
        "",
      ].join("\n")
    );

    // Step 1 — credentials
    heading("Step 1 of 4 — Application keys");
    stdout.write("Find these at developer.ebay.com -> Application Keys -> Production.\n\n");

    const clientId = await ask("App ID (Client ID)", existing.EBAY_CLIENT_ID ?? "");
    if (!clientId) throw new Error("App ID is required.");
    const clientSecret = (await askHidden("Cert ID (Client Secret) — hidden, Enter keeps current")) || existing.EBAY_CLIENT_SECRET || "";
    if (!clientSecret) throw new Error("Cert ID is required.");

    // The auth module reads these from the environment.
    process.env.EBAY_CLIENT_ID = clientId;
    process.env.EBAY_CLIENT_SECRET = clientSecret;

    // Step 2 — RuName
    heading("Step 2 of 4 — RuName (redirect URL name)");
    stdout.write(
      [
        "In the developer portal, click 'User Tokens' next to your Client ID, confirm",
        "your legal address, and configure a redirect. eBay will not accept localhost",
        "or plain HTTP — the Auth Accepted URL must be HTTPS. Any HTTPS page you",
        "control works; you are only going to read the code out of the address bar.",
        "",
        "eBay then shows you a RuName that looks like: Your-App-Name-abc123",
        "",
      ].join("\n")
    );

    const ruName = await ask("RuName", existing.EBAY_RUNAME ?? "");
    if (!ruName) throw new Error("RuName is required.");

    const marketplace = await ask("Marketplace ID", existing.EBAY_MARKETPLACE_ID || "EBAY_US");

    // Step 3 — consent
    heading("Step 3 of 4 — Authorize in your browser");
    const consentUrl = buildConsentUrl(clientId, ruName);

    stdout.write(
      [
        "Open this URL in a browser and sign in as the seller account:",
        "",
        consentUrl,
        "",
        `It requests ${SCOPES.length} scopes. Grant them all — adding a scope later`,
        "invalidates the refresh token and forces you to redo this whole flow.",
        "",
        "After you approve, eBay redirects to your Auth Accepted URL with a long",
        "?code=v^1.1... parameter in the address bar. Copy the ENTIRE address bar",
        "contents (or just the code) and paste it below.",
        "",
        "The code expires in about 5 minutes, so do this promptly.",
        "",
      ].join("\n")
    );

    const pasted = await ask("Paste the redirect URL or the code");
    const code = extractCode(pasted);

    stdout.write("\nExchanging the code for a refresh token...\n");
    const tokens = await exchangeAuthorizationCode(code, ruName);

    // Record the seller the token ACTUALLY belongs to, not what anyone typed.
    const sellerUsername = await sellerForToken(tokens.access_token);
    if (!sellerUsername) throw new Error("Could not read the seller ID back from eBay.");
    stdout.write(`Linked to seller: ${sellerUsername}\n`);
    const months = Math.round(tokens.refresh_token_expires_in / 2_592_000);
    stdout.write(`Success. Refresh token obtained, valid for about ${months} months.\n`);

    // Step 4 — write .env
    heading("Step 4 of 4 — Write configuration");

    const allowWrites = (await ask("Allow write access to live listings? (y/N)", "N")).toLowerCase();
    const writesEnabled = allowWrites.startsWith("y");

    if (writesEnabled) {
      stdout.write(
        "\nWrites enabled. Note that every write tool still defaults to dry-run and\n" +
          "requires an explicit dry_run=false to actually change anything.\n"
      );
    } else {
      stdout.write(
        "\nRead-only mode. Analytics, research and pricing tools all work normally.\n" +
          "You can switch this later by setting EBAY_ALLOW_WRITES=true in .env.\n"
      );
    }

    const envBody = [
      `# eBay Seller Kit credentials for profile "${PROFILE}" (ONE account). Secret — never share or commit.`,
      `EBAY_CLIENT_ID=${clientId}`,
      `EBAY_CLIENT_SECRET=${clientSecret}`,
      `EBAY_REFRESH_TOKEN=${tokens.refresh_token}`,
      `EBAY_RUNAME=${ruName}`,
      `EBAY_SELLER_USERNAME=${sellerUsername}`,
      `EBAY_MARKETPLACE_ID=${marketplace}`,
      `EBAY_ALLOW_WRITES=${writesEnabled ? "true" : "false"}`,
      `EBAY_MAX_BULK_WRITES=${existing.EBAY_MAX_BULK_WRITES || "25"}`,
      `EBAY_ENV=${existing.EBAY_ENV || "production"}`,
      "",
    ].join("\n");

    writeFileSync(ENV_PATH, envBody, { mode: 0o600 });
    try {
      chmodSync(ENV_PATH, 0o600);
    } catch {
      // Windows and some filesystems do not support this; not fatal.
    }

    stdout.write(`\nWrote ${ENV_PATH} with permissions 600 (owner read/write only).\n`);

    // Client configuration snippet
    heading("Done — add this to your MCP client");

    const entryPoint = resolve(here, "index.js");
    stdout.write(
      [
        "Claude Desktop: open Settings -> Developer -> Edit Config and add this",
        'inside the "mcpServers" object:',
        "",
        JSON.stringify(
          { mcpServers: { [`ebay-${PROFILE}`]: { command: "node", args: [entryPoint], env: { EBAY_PROFILE: PROFILE } } } },
          null,
          2
        ),
        "",
        "Add one entry per eBay account, each with its own EBAY_PROFILE. Then restart Claude Desktop.",
        "",
        "Try asking: \"What's my seller standard, and what did I actually net last quarter?\"",
        "",
      ].join("\n")
    );
  } catch (error) {
    stdout.write(`\nSetup failed: ${error instanceof Error ? error.message : String(error)}\n\n`);
    process.exitCode = 1;
  } finally {
    rl.close();
  }
}

void main();
