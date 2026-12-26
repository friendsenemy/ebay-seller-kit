/**
 * VeRO (Verified Rights Owner) risk assessment.
 *
 * The hard constraint this module exists to work around: eBay provides NO
 * seller-side VeRO API. You cannot list takedowns filed against you, cannot
 * appeal one programmatically, and cannot query a listing against rights-owner
 * profiles. Notices arrive by email; the appeal path is "email the rights owner
 * directly." eBay states it will honor a takedown "even if the item is genuine"
 * and that these removals "are not eBay's decision."
 *
 * Since detection and appeal are both closed, prevention is the only lever.
 * This module encodes what actually triggers reports in the vintage advertising
 * sign market, drawn from eBay's policy pages and from published rights-owner
 * profiles — Harley-Davidson's is the most explicit document in this space.
 */

export interface VeroBrand {
  name: string;
  pattern: RegExp;
  /** Whether the brand publishes a VeRO participant profile. */
  hasProfile: boolean;
  severity: "high" | "medium" | "watch";
  note: string;
}

/**
 * Brands relevant to petroliana and vintage advertising.
 *
 * `hasProfile: true` means a published VeRO participant profile exists on
 * eBay's rights-owner list. Absence of a profile does NOT mean absence of
 * enforcement — profiles are voluntary and any rights owner can report.
 */
export const VERO_BRANDS: VeroBrand[] = [
  {
    name: "Harley-Davidson",
    pattern: /harley[\s-]?davidson|\bharley\b|bar\s*(&|and)\s*shield/i,
    hasProfile: true,
    severity: "high",
    note: "Publishes a VeRO profile and states it has DISCONTINUED contacting sellers before requesting takedowns — there is no warning shot. Explicitly bans repurposed items (sign turned into a clock or lamp), states disclaimers are not a defense, and says there is no percentage of design change that creates a safe harbor. Only two authorized neon Harley signs exist.",
  },
  {
    name: "John Deere",
    pattern: /john\s*deere|\bdeere\b/i,
    hasProfile: true,
    severity: "high",
    note: "Publishes a VeRO profile and actively enforces. Farm and feed signage is a common reproduction category, which raises scrutiny.",
  },
  {
    name: "Ford Motor Company",
    pattern: /\bford\b|mustang|thunderbird/i,
    hasProfile: true,
    severity: "high",
    note: "Publishes a VeRO profile. Dealership signage reproductions are heavily reported.",
  },
  {
    name: "General Motors",
    pattern: /\bgeneral\s*motors\b|\bgm\b|chevrolet|\bchevy\b|cadillac|buick|pontiac|oldsmobile/i,
    hasProfile: true,
    severity: "high",
    note: "Publishes a VeRO profile covering all GM marques. Dealer and parts signage is a frequent target.",
  },
  {
    name: "Coca-Cola",
    pattern: /coca[\s-]?cola|\bcoke\b/i,
    hasProfile: false,
    severity: "medium",
    note: "No published VeRO profile found, but Coca-Cola is a famously aggressive trademark enforcer and eBay's own counterfeit policy uses the Coke contour bottle as its worked example of protected trade dress. Treat as high risk despite the missing profile.",
  },
  {
    name: "Indian Motorcycle",
    pattern: /indian\s*motorcycle|indian\s*(motocycle|head)/i,
    hasProfile: false,
    severity: "medium",
    note: "Live trademark under Polaris. Indian reproduction signs are documented as one of the most common fakes in this category.",
  },
  {
    name: "Pepsi",
    pattern: /pepsi/i,
    hasProfile: false,
    severity: "medium",
    note: "Live trademark, active brand protection.",
  },
  {
    name: "Goodyear",
    pattern: /goodyear/i,
    hasProfile: false,
    severity: "medium",
    note: "Live trademark. Tire signage is a heavy reproduction category.",
  },
  { name: "Texaco", pattern: /texaco/i, hasProfile: false, severity: "watch", note: "Live trademark (Chevron). No published profile found." },
  { name: "Shell", pattern: /\bshell\b/i, hasProfile: false, severity: "watch", note: "Live trademark. No published profile found." },
  { name: "Mobil / Exxon", pattern: /mobil(oil|gas)?\b|exxon|pegasus/i, hasProfile: false, severity: "watch", note: "Live trademark (ExxonMobil). Pegasus is a protected mark." },
  { name: "Sinclair", pattern: /sinclair|dino\b/i, hasProfile: false, severity: "watch", note: "Live trademark. The Dino character is separately protected." },
  { name: "Chevron", pattern: /chevron/i, hasProfile: false, severity: "watch", note: "Live trademark." },
  { name: "Gulf", pattern: /\bgulf\s*(oil|gasoline|refining)/i, hasProfile: false, severity: "watch", note: "Live trademark." },
  { name: "Phillips 66", pattern: /phillips\s*66|conoco/i, hasProfile: false, severity: "watch", note: "Live trademark (Phillips 66 Company)." },
  { name: "Sunoco", pattern: /sunoco/i, hasProfile: false, severity: "watch", note: "Live trademark." },
  { name: "Route 66", pattern: /route\s*66/i, hasProfile: false, severity: "watch", note: "Widely reproduced. Some Route 66 designs carry state or licensor marks." },
];

/**
 * Description and title language that raises risk. These are drawn from eBay's
 * intellectual property and counterfeit policies, and from rights-owner
 * profiles that name them directly.
 */
export const RISKY_PHRASES: Array<{ pattern: RegExp; issue: string; fix: string }> = [
  {
    pattern: /\binspired\s*by\b|\bstyle\s*of\b|\btribute\b|\bhomage\b|\bdupe\b/i,
    issue: 'Language like "inspired by", "style of" or "tribute" implies brand association without authorization.',
    fix: 'Remove it. Rights owners state explicitly that there is no percentage of change that creates a safe harbor, so this phrasing offers no protection and flags the listing.',
  },
  {
    pattern: /not\s*affiliated|no\s*affiliation|disclaimer|not\s*endorsed/i,
    issue: "Disclaimer boilerplate is being used as a defense.",
    fix: 'Harley-Davidson\'s VeRO profile states directly: "Disclaimers are not an acceptable way to avoid this rule." A disclaimer does not make an infringing listing compliant, and its presence signals awareness.',
  },
  {
    pattern: /\bman\s*cave\b.*\b(sign|decor)\b|\bgarage\s*art\b/i,
    issue: "Decor framing on a branded reproduction.",
    fix: "Not itself a violation, but it is common phrasing on reproduction listings and adds no search value for original-seeking buyers. Consider dropping it.",
  },
  {
    pattern: /\breplica\b|\brepro\b|\breproduction\b|\bremake\b|\bmodern\s*copy\b/i,
    issue: "Item is declared a reproduction.",
    fix: 'Honest declaration is correct and required — but note that eBay\'s counterfeit policy prohibits "listing a fake, copied, or counterfeit item, EVEN IF labeled as a copy" where it bears a confusingly similar protected trademark. Declaring it protects you from buyer INAD claims; it does not protect you from a VeRO takedown.',
  },
  {
    pattern: /\bclock\b|\blamp\b|\bwind\s*chime\b|\bupcycl|\brepurpos/i,
    issue: "Possible repurposed or altered branded item.",
    fix: "Rights owners name this specifically: turning a branded sign into a clock or a license plate into a lamp is a violation even when the source item was genuine. Trademarked goods may only be resold in essentially the same form.",
  },
];

export interface VeroAssessment {
  riskLevel: "low" | "moderate" | "elevated" | "high";
  score: number;
  brandsDetected: Array<{ name: string; hasProfile: boolean; severity: string; note: string }>;
  declaredReproduction: boolean;
  declaredOriginal: boolean;
  languageFlags: Array<{ issue: string; fix: string }>;
  requiredActions: string[];
  recommendations: string[];
  summary: string;
}

export interface VeroInput {
  title: string;
  description?: string;
  /** The Original/Reproduction item specific, if set. */
  originalOrReproduction?: string;
  /** Whether every photo is the seller's own. */
  ownPhotosOnly?: boolean;
  /** Whether the description text is the seller's own writing. */
  ownDescriptionText?: boolean;
  /** Whether the item has been altered or repurposed from its original form. */
  altered?: boolean;
}

export function assessVeroRisk(input: VeroInput): VeroAssessment {
  const haystack = `${input.title} ${input.description ?? ""}`;
  const lowerSpecific = (input.originalOrReproduction ?? "").toLowerCase();

  const declaredReproduction =
    lowerSpecific.includes("repro") || /\brepro(duction)?\b|\breplica\b/i.test(input.title);
  const declaredOriginal = lowerSpecific.includes("original") && !declaredReproduction;

  const brandsDetected = VERO_BRANDS.filter((b) => b.pattern.test(haystack)).map((b) => ({
    name: b.name,
    hasProfile: b.hasProfile,
    severity: b.severity,
    note: b.note,
  }));

  const languageFlags = RISKY_PHRASES.filter((p) => p.pattern.test(haystack)).map((p) => ({
    issue: p.issue,
    fix: p.fix,
  }));

  let score = 0;
  for (const b of brandsDetected) {
    score += b.severity === "high" ? 30 : b.severity === "medium" ? 18 : 8;
  }
  // A reproduction carrying a live trademark is the core VeRO trigger.
  if (declaredReproduction && brandsDetected.length > 0) score += 35;
  if (input.altered) score += 30;
  if (input.ownPhotosOnly === false) score += 25;
  if (input.ownDescriptionText === false) score += 20;
  score += languageFlags.length * 8;
  // Documented, declared originals are protected by first sale and score lower.
  if (declaredOriginal && !input.altered) score -= 15;
  score = Math.max(0, Math.min(100, score));

  const riskLevel: VeroAssessment["riskLevel"] =
    score >= 70 ? "high" : score >= 45 ? "elevated" : score >= 22 ? "moderate" : "low";

  const requiredActions: string[] = [];
  const recommendations: string[] = [];

  if (input.ownPhotosOnly === false) {
    requiredActions.push(
      "Replace every photo with your own photography. eBay's policy prohibits manufacturer images \"even if it is publicly available.\" This is the single easiest violation to prove against you — and the easiest to fix, since image infringement can often be cured by revising the listing rather than losing it."
    );
  }
  if (input.ownDescriptionText === false) {
    requiredActions.push(
      "Rewrite the description in your own words. Copied catalog text, brand-site copy, and other sellers' descriptions are all named violations."
    );
  }
  if (input.altered) {
    requiredActions.push(
      "Do not list this as a branded item. Repurposing or altering a trademarked piece is named as a violation by rights owners, and trademarked goods may only be resold in essentially the same form."
    );
  }
  if (!input.originalOrReproduction) {
    requiredActions.push(
      'Set the Original/Reproduction item specific. Leaving it blank invites buyer INAD claims, and the "Item not as described" rate is what triggers eBay\'s +5 percentage point fee surcharge.'
    );
  }

  if (declaredReproduction && brandsDetected.length > 0) {
    recommendations.push(
      'This is a reproduction bearing a live trademark, which is the highest-risk combination in this category. Use "for" or "fits" phrasing rather than leading with the brand, and never place the brand as the first token of the title.'
    );
  }
  if (declaredOriginal) {
    recommendations.push(
      "For a genuine period original, document provenance, age and condition, and keep your purchase records. First-sale doctrine protects reselling genuine goods — Harley-Davidson's profile acknowledges this in writing — but it is a defense you assert to the rights owner, not something eBay adjudicates."
    );
  }
  if (brandsDetected.some((b) => b.hasProfile)) {
    recommendations.push(
      "One or more brands here publish a VeRO participant profile and run active brand-protection teams. Read their profile before listing; several state they will not contact you before requesting a takedown."
    );
  }
  recommendations.push(
    "Never put a brand name in your eBay Store name, username, or profile image, and never use a brand logo as listing decoration. Logos are fine where they appear on the product in your own photographs."
  );
  if (riskLevel === "high" || riskLevel === "elevated") {
    recommendations.push(
      "If this listing is removed, do NOT relist it. eBay states that relisting after a rights-owner takedown \"can result in suspension from eBay and, in some cases, legal action.\" Contact the rights owner using the email address in the takedown notice first."
    );
  }

  const summary =
    riskLevel === "high"
      ? "High VeRO exposure. Fix the required actions before listing, or don't list this item."
      : riskLevel === "elevated"
        ? "Elevated VeRO exposure. Address the required actions and reconsider the brand framing."
        : riskLevel === "moderate"
          ? "Moderate exposure, normal for branded vintage advertising. Work through the recommendations."
          : "Low exposure. Standard prevention practices apply.";

  return {
    riskLevel,
    score,
    brandsDetected,
    declaredReproduction,
    declaredOriginal,
    languageFlags,
    requiredActions,
    recommendations,
    summary,
  };
}
