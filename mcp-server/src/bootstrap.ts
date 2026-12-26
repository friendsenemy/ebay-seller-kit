/**
 * Imported FIRST by index.ts. ES modules evaluate imports in order, and
 * constants.ts reads process.env at import time, so the profile has to be
 * activated before any other module loads.
 */
import { activateProfile } from "./profile.js";

const wantsHelp = process.argv.includes("--help") || process.argv.includes("-h");

export const PROFILE = wantsHelp
  ? { name: "help", envPath: "", found: false }
  : activateProfile();
