/**
 * Title scoring for vintage porcelain advertising sign listings.
 *
 * eBay gives 80 title characters and states that Best Match weighs "how closely
 * the listing matches the buyer's search terms" and "how complete the listing
 * is." In this category the words that earn their space are the material
 * ("porcelain"), the noun ("sign"), the trust word ("original"), the brand, the
 * size, the SSP/DSP format, and the decade. Everything else is overhead.
 */

export const BANNED_PHRASES = [
  "l@@k",
  "l00k",
  "look!",
  "wow",
  "must see",
  "htf",
  "amazing",
  "free shipping",
  "!!!",
  "***",
  "~~~",
];

export const STOP_WORDS = [" and ", " the ", " for ", " with ", " a "];

export const BRAND_PATTERN =
  /texaco|sinclair|mobil(oil)?|pegasus|shell|gulf|polly|richfield|phillips\s*66|red crown|musgo|flying a|wadhams|frontier|standard oil|harley|indian|coca[- ]?cola|pepsi|kendall|pure oil|conoco|sunoco|esso|amoco|dx\b|skelly|hudson|marathon/i;

export interface TitleCheck {
  label: string;
  passed: boolean;
  guidance: string;
}

export interface TitleScore {
  title: string;
  length: number;
  score: number;
  checks: TitleCheck[];
  bannedPhrasesFound: string[];
  stopWordsFound: string[];
  repeatedWords: string[];
  isAllCaps: boolean;
  suggestions: string[];
}

export function scoreTitle(title: string): TitleScore {
  const t = title.trim();
  const lower = t.toLowerCase();
  const length = t.length;

  const checks: TitleCheck[] = [
    {
      label: "Uses 65–80 characters",
      passed: length >= 65 && length <= 80,
      guidance:
        length > 80
          ? `${length} characters — over the 80-character limit, so eBay will truncate it.`
          : `${length} characters — ${80 - length} characters of free search real estate unused.`,
    },
    {
      label: 'Contains "porcelain"',
      passed: lower.includes("porcelain"),
      guidance: "The material is the search term in this category. Non-negotiable.",
    },
    {
      label: 'Contains "sign"',
      passed: lower.includes("sign"),
      guidance: "Buyers search the noun.",
    },
    {
      label: "Brand name present",
      passed: BRAND_PATTERN.test(t),
      guidance: 'Use the period spelling — "Mobiloil" rather than "Mobil Oil", "Polly Gas", "Red Crown".',
    },
    {
      label: 'Says "Original"',
      passed: lower.includes("original"),
      guidance:
        "The highest-trust word available. eBay's own Gas & Oil sign facets show roughly 40% of listings self-declared as reproductions — only claim this when you can prove it.",
    },
    {
      label: "Size included",
      passed: /\d+\s*(in\b|"|inch)/i.test(t),
      guidance: "Size is a real buyer filter and a fast reproduction tell.",
    },
    {
      label: "SSP / DSP noted",
      passed: /\b(ssp|dsp)\b|double.?sided|single.?sided/i.test(t),
      guidance: "The compact insider form. Double-sided carries a genuine premium.",
    },
    {
      label: "Decade included",
      passed: /\b19\d0s\b/.test(t),
      guidance: 'Era terms get searched directly ("1930s gas sign").',
    },
  ];

  const bannedPhrasesFound = BANNED_PHRASES.filter((p) => lower.includes(p));
  const stopWordsFound = STOP_WORDS.filter((w) => lower.includes(w)).map((w) => w.trim());
  const isAllCaps = length > 10 && t === t.toUpperCase();

  const words = lower.replace(/[^a-z0-9 ]/g, "").split(/\s+/).filter((w) => w.length > 3);
  const repeatedWords = [...new Set(words.filter((w, i) => words.indexOf(w) !== i))];

  let score = (checks.filter((c) => c.passed).length / checks.length) * 100;
  score -= bannedPhrasesFound.length * 12;
  score -= stopWordsFound.length * 5;
  score -= repeatedWords.length * 8;
  score -= isAllCaps ? 10 : 0;
  score = Math.max(0, Math.min(100, Math.round(score)));

  const suggestions: string[] = [];
  for (const c of checks) if (!c.passed) suggestions.push(`${c.label}: ${c.guidance}`);
  if (bannedPhrasesFound.length > 0) {
    suggestions.push(
      `Remove wasted words (${bannedPhrasesFound.join(", ")}) — no ranking benefit, and they read as amateur to a four-figure buyer.`
    );
  }
  if (stopWordsFound.length > 0) {
    suggestions.push(`Strip stop-words (${stopWordsFound.join(", ")}) — Cassini ignores them and they cost characters.`);
  }
  if (repeatedWords.length > 0) {
    suggestions.push(`Remove repeated words (${repeatedWords.join(", ")}) — duplication is not rewarded.`);
  }
  if (isAllCaps) {
    suggestions.push("Drop the all-caps. No ranking benefit, worse readability, and it is the signature of the volume reproduction sellers.");
  }

  return {
    title: t,
    length,
    score,
    checks,
    bannedPhrasesFound,
    stopWordsFound,
    repeatedWords,
    isAllCaps,
    suggestions,
  };
}

/** Compose a title from structured parts, clipped to the 80-character budget. */
export function composeTitle(parts: {
  brand?: string;
  productLine?: string;
  form?: string;
  sides?: string;
  size?: string;
  original?: boolean;
  decade?: string;
  theme?: string;
}): string {
  const segments = [
    parts.brand,
    parts.productLine,
    `Porcelain ${parts.form || "Sign"}`,
    parts.sides,
    parts.size,
    parts.original ? "Original" : undefined,
    parts.decade,
    parts.theme,
  ]
    .map((s) => (s ?? "").trim())
    .filter(Boolean);

  const joined = segments.join(" ").replace(/\s+/g, " ").trim();
  if (joined.length <= 80) return joined;

  // Drop trailing segments until it fits rather than cutting mid-word.
  const kept: string[] = [];
  for (const seg of segments) {
    const candidate = [...kept, seg].join(" ");
    if (candidate.length > 80) break;
    kept.push(seg);
  }
  return kept.join(" ");
}
