/**
 * Profile isolation. One server process = one eBay account.
 *
 * The profile is chosen ONLY by EBAY_PROFILE (or --profile <name>), set in the
 * MCP client config for that server entry. Credentials load from
 *   ~/.ebay-seller-kit/profiles/<name>/.env     (EBAY_KIT_HOME overrides the root)
 * and nowhere else: not the package folder, not the current directory. Any
 * EBAY_* variables inherited from the parent environment are wiped first, so a
 * value meant for another account can never leak into this process.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, chmodSync } from "node:fs";
import { config as loadEnv } from "dotenv";

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export function kitHome(): string {
  return process.env.EBAY_KIT_HOME || join(homedir(), ".ebay-seller-kit");
}

export function profileNameFromArgs(argv: string[] = process.argv): string {
  const i = argv.indexOf("--profile");
  const name = (i >= 0 ? argv[i + 1] : process.env.EBAY_PROFILE) || "";
  if (!name) {
    throw new Error(
      "No profile named. Set EBAY_PROFILE in this server's MCP config (one server entry per eBay account), " +
        "or pass --profile <name>."
    );
  }
  if (!NAME_RE.test(name)) {
    throw new Error("Profile names use lowercase letters, digits, - and _ (max 40 characters).");
  }
  return name;
}

export function profileDir(name: string): string {
  return join(kitHome(), "profiles", name);
}

export function ensureProfileDir(name: string): string {
  const dir = profileDir(name);
  for (const d of [dir, join(dir, "cache"), join(dir, "work"), join(dir, "logs")]) {
    mkdirSync(d, { recursive: true });
    try {
      chmodSync(d, 0o700);
    } catch {
      /* Windows */
    }
  }
  return dir;
}

/** Wipe inherited EBAY_* values, then load this profile's .env. Returns the profile name. */
export function activateProfile(): { name: string; envPath: string; found: boolean } {
  const name = profileNameFromArgs();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("EBAY_") && key !== "EBAY_PROFILE" && key !== "EBAY_KIT_HOME") {
      delete process.env[key];
    }
  }
  const envPath = join(profileDir(name), ".env");
  const found = existsSync(envPath);
  if (found) loadEnv({ path: envPath, override: true });
  process.env.EBAY_PROFILE = name;
  return { name, envPath, found };
}
