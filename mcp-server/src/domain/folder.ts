/**
 * Folder scanning for bulk listing intake.
 *
 * Two layouts are supported, because sellers organize differently:
 *
 *   SUBFOLDER (recommended) — one directory per listing, the directory name is
 *   the SKU. Unambiguous and impossible to misread.
 *
 *     signs-to-list/
 *       PS-142/  01-front.jpg  02-back.jpg  03-grommet.jpg  _label.jpg
 *       PS-143/  ...
 *
 *   PREFIX — a flat folder where the filename prefix before the first separator
 *   is the SKU: PS-142_01.jpg, PS-142_02.jpg, PS-143_01.jpg.
 *
 * A photograph of a written SKU tag is supported as a fallback, but folder names
 * are strictly better: OCR on handwriting misreads, and a wrong SKU produces a
 * listing that looks fine and is silently attached to the wrong item.
 */

import { readdir, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";

export const IMAGE_EXTENSIONS = [
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".bmp",
  ".tif",
  ".tiff",
  ".avif",
  ".heic",
  ".webp",
];

/** Filenames that suggest a photo of a SKU tag rather than the item itself. */
const LABEL_HINTS = /^[_\-.]?(label|sku|tag|barcode|id|custom[_\-]?label)\b|[_\-](label|sku|tag)\b/i;

export interface ScannedListing {
  /** SKU as detected. Empty when it could not be determined. */
  sku: string;
  skuSource: "folder_name" | "filename_prefix" | "label_photo_unread" | "unknown";
  folder: string;
  photos: string[];
  /** Paths that look like photographs of a SKU tag, excluded from `photos`. */
  labelPhotos: string[];
  issues: string[];
}

export interface ScanResult {
  root: string;
  mode: "subfolder" | "prefix";
  listings: ScannedListing[];
  skippedFiles: string[];
  totalPhotos: number;
  readyCount: number;
  needsAttentionCount: number;
}

function isImage(name: string): boolean {
  return IMAGE_EXTENSIONS.includes(extname(name).toLowerCase());
}

/**
 * Sort photos so numeric prefixes order naturally (2 before 10) and any file
 * whose name suggests the front of the sign leads, since eBay uses the first
 * image as the gallery thumbnail.
 */
function sortPhotos(paths: string[]): string[] {
  const rank = (p: string): number => {
    const n = basename(p).toLowerCase();
    if (/front|face|main|hero|primary/.test(n)) return 0;
    return 1;
  };
  return [...paths].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    return basename(a).localeCompare(basename(b), undefined, { numeric: true, sensitivity: "base" });
  });
}

/** Derive a SKU from a flat filename: "PS-142_01.jpg" -> "PS-142". */
export function skuFromFilename(name: string): string {
  const stem = basename(name, extname(name));
  // Split on the last separator followed by a short numeric-ish suffix.
  const m = stem.match(/^(.*?)[_\-\s]+(\d{1,3}[a-z]?)$/i);
  if (m && m[1]) return m[1].trim();
  return stem.trim();
}

export async function scanFolder(root: string, mode: "auto" | "subfolder" | "prefix" = "auto"): Promise<ScanResult> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    throw new Error(
      `Could not read the folder "${root}". Give an absolute path to a folder on the machine running this server.`
    );
  }

  const subdirs: string[] = [];
  const looseFiles: string[] = [];
  const skippedFiles: string[] = [];

  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const full = join(root, name);
    let s;
    try {
      s = await stat(full);
    } catch {
      continue;
    }
    if (s.isDirectory()) subdirs.push(full);
    else if (isImage(name)) looseFiles.push(full);
    else skippedFiles.push(name);
  }

  const resolvedMode: "subfolder" | "prefix" =
    mode === "auto" ? (subdirs.length > 0 ? "subfolder" : "prefix") : mode;

  const listings: ScannedListing[] = [];

  if (resolvedMode === "subfolder") {
    for (const dir of subdirs) {
      let files: string[];
      try {
        files = (await readdir(dir)).filter((f) => !f.startsWith(".") && isImage(f));
      } catch {
        continue;
      }
      const full = files.map((f) => join(dir, f));
      const labelPhotos = full.filter((p) => LABEL_HINTS.test(basename(p)));
      const photos = sortPhotos(full.filter((p) => !labelPhotos.includes(p)));
      listings.push({
        sku: basename(dir),
        skuSource: "folder_name",
        folder: dir,
        photos,
        labelPhotos,
        issues: [],
      });
    }

    // Loose images sitting alongside subfolders are almost always a mistake.
    if (looseFiles.length > 0) {
      listings.push({
        sku: "",
        skuSource: "unknown",
        folder: root,
        photos: sortPhotos(looseFiles.filter((p) => !LABEL_HINTS.test(basename(p)))),
        labelPhotos: looseFiles.filter((p) => LABEL_HINTS.test(basename(p))),
        issues: [
          `${looseFiles.length} image(s) sit loose in the root alongside per-listing subfolders, so they belong to no listing. Move them into the right subfolder or delete them.`,
        ],
      });
    }
  } else {
    const groups = new Map<string, string[]>();
    for (const p of looseFiles) {
      const sku = skuFromFilename(basename(p));
      const list = groups.get(sku) ?? [];
      list.push(p);
      groups.set(sku, list);
    }
    for (const [sku, paths] of groups) {
      const labelPhotos = paths.filter((p) => LABEL_HINTS.test(basename(p)));
      const photos = sortPhotos(paths.filter((p) => !labelPhotos.includes(p)));
      listings.push({
        sku,
        skuSource: "filename_prefix",
        folder: root,
        photos,
        labelPhotos,
        issues:
          paths.length === 1
            ? [
                "Only one file matched this prefix, which usually means the filename convention is inconsistent rather than that the listing has one photo.",
              ]
            : [],
      });
    }
  }

  // Validate.
  const seen = new Map<string, number>();
  for (const l of listings) {
    if (l.sku) seen.set(l.sku.toLowerCase(), (seen.get(l.sku.toLowerCase()) ?? 0) + 1);
  }

  for (const l of listings) {
    if (!l.sku) {
      if (l.labelPhotos.length > 0) {
        l.skuSource = "label_photo_unread";
        l.issues.push(
          "No SKU in the folder or filename, but a label photo is present. Claude can read it with ebay_preview_listing_photos — but naming the folder is more reliable than trusting handwriting."
        );
      } else {
        l.issues.push("No SKU could be determined and there is no label photo. Name the folder after the SKU.");
      }
    }
    if (l.sku && (seen.get(l.sku.toLowerCase()) ?? 0) > 1) {
      l.issues.push(`Duplicate SKU "${l.sku}" appears more than once. eBay requires SKUs to be unique.`);
    }
    if (l.sku.length > 50) {
      l.issues.push(`SKU is ${l.sku.length} characters; eBay's limit is 50.`);
    }
    if (/[^\w.\-]/.test(l.sku) && l.sku) {
      l.issues.push(`SKU "${l.sku}" contains spaces or punctuation. Stick to letters, numbers, hyphens and underscores.`);
    }
    if (l.photos.length === 0) {
      l.issues.push("No item photos found — only a label photo, or nothing usable.");
    } else if (l.photos.length < 4) {
      l.issues.push(
        `Only ${l.photos.length} photo(s). eBay allows 24 free, and porcelain sign buyers expect the front, the back, the grommets and every chip. Thin photo sets drive item-not-as-described claims, which is the one metric that carries a fee surcharge.`
      );
    }
    if (l.photos.length > 24) {
      l.issues.push(`${l.photos.length} photos exceeds eBay's limit of 24; the extras will be dropped.`);
    }
    if (l.labelPhotos.length > 0 && l.skuSource === "folder_name") {
      l.issues.push(
        `Label photo detected and excluded from the listing images — buyers should not see your internal SKU tag. SKU came from the folder name, which is the reliable source.`
      );
    }
  }

  listings.sort((a, b) => a.sku.localeCompare(b.sku, undefined, { numeric: true }));

  const readyCount = listings.filter((l) => l.sku && l.photos.length > 0 && !l.issues.some(isBlocking)).length;

  return {
    root,
    mode: resolvedMode,
    listings,
    skippedFiles,
    totalPhotos: listings.reduce((a, l) => a + l.photos.length, 0),
    readyCount,
    needsAttentionCount: listings.length - readyCount,
  };
}

/* ============================================================
   Automatic grouping by capture time
   ============================================================

   The realistic starting state is not a tidy folder tree — it is 420 photos
   dumped in one directory from a camera roll. Sorting those into 30 folders by
   hand is the single most tedious step in the whole process.

   But the photos already carry the answer. Shooting a sign takes a minute or
   two of closely-spaced exposures; moving to the next sign leaves a gap while
   you reposition. So the within-sign gaps cluster small and the between-sign
   gaps cluster large, and the boundary between those two clusters is where the
   listings divide. That is detectable without asking the seller for anything.
*/

export interface TimedPhoto {
  path: string;
  captured: Date | null;
}

/** Read EXIF capture time, falling back to file mtime when EXIF is absent. */
export async function readCaptureTimes(paths: string[]): Promise<TimedPhoto[]> {
  const out: TimedPhoto[] = [];
  for (const p of paths) {
    let captured: Date | null = null;
    try {
      const { default: exifr } = await import("exifr");
      const meta = (await exifr.parse(p, ["DateTimeOriginal", "CreateDate", "ModifyDate"])) as
        | { DateTimeOriginal?: Date; CreateDate?: Date; ModifyDate?: Date }
        | undefined;
      captured = meta?.DateTimeOriginal ?? meta?.CreateDate ?? meta?.ModifyDate ?? null;
    } catch {
      /* no EXIF — fall through to mtime */
    }
    if (!captured) {
      try {
        const s = await stat(p);
        captured = s.mtime;
      } catch {
        captured = null;
      }
    }
    out.push({ path: p, captured });
  }
  return out;
}

export interface TimeGroup {
  photos: string[];
  start: Date;
  end: Date;
  spanSeconds: number;
  /** Gap in seconds between this group and the previous one. */
  gapBeforeSeconds: number;
}

export interface GroupingAnalysis {
  groups: TimeGroup[];
  thresholdSeconds: number;
  thresholdSource: "auto_detected" | "supplied" | "fallback";
  /** Photos with no readable timestamp; these cannot be grouped by time. */
  undated: string[];
  medianWithinGap: number;
  medianBetweenGap: number;
  confidence: "high" | "medium" | "low";
  notes: string[];
}

const median = (nums: number[]): number => {
  if (nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
};

/**
 * Find the natural split between "same sign" gaps and "next sign" gaps by
 * locating the largest proportional jump in the sorted list of gaps. Using a
 * fixed threshold would break for anyone who shoots faster or slower than
 * whatever number got hardcoded.
 */
function detectThreshold(gaps: number[]): { threshold: number; source: GroupingAnalysis["thresholdSource"] } {
  const usable = gaps.filter((g) => g > 0);
  if (usable.length < 4) return { threshold: 90, source: "fallback" };

  const sorted = [...usable].sort((a, b) => a - b);
  let bestRatio = 0;
  let bestIdx = -1;

  // Ignore the extreme tails so one long lunch break doesn't define the split.
  const lo = Math.max(1, Math.floor(sorted.length * 0.2));
  const hi = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95));

  for (let i = lo; i < hi; i++) {
    const prev = sorted[i - 1] ?? 1;
    const cur = sorted[i] ?? 1;
    const ratio = cur / Math.max(1, prev);
    if (ratio > bestRatio) {
      bestRatio = ratio;
      bestIdx = i;
    }
  }

  if (bestIdx < 0 || bestRatio < 2.2) {
    // No clear separation — the shoot was probably continuous.
    return { threshold: 90, source: "fallback" };
  }

  const below = sorted[bestIdx - 1] ?? 1;
  const above = sorted[bestIdx] ?? 1;
  return { threshold: Math.round((below + above) / 2), source: "auto_detected" };
}

export function groupByCaptureTime(
  timed: TimedPhoto[],
  suppliedThresholdSeconds?: number
): GroupingAnalysis {
  const dated = timed.filter((t): t is TimedPhoto & { captured: Date } => t.captured !== null);
  const undated = timed.filter((t) => t.captured === null).map((t) => t.path);
  const notes: string[] = [];

  if (dated.length === 0) {
    return {
      groups: [],
      thresholdSeconds: 0,
      thresholdSource: "fallback",
      undated,
      medianWithinGap: 0,
      medianBetweenGap: 0,
      confidence: "low",
      notes: [
        "None of these photos carry a readable capture time, so they cannot be grouped automatically. This usually means they were exported or edited in a way that stripped EXIF. You will need to sort them into folders manually, or re-export the originals.",
      ],
    };
  }

  dated.sort((a, b) => a.captured.getTime() - b.captured.getTime());

  const gaps: number[] = [];
  for (let i = 1; i < dated.length; i++) {
    const prev = dated[i - 1]!.captured.getTime();
    const cur = dated[i]!.captured.getTime();
    gaps.push(Math.round((cur - prev) / 1000));
  }

  const detected = suppliedThresholdSeconds
    ? { threshold: suppliedThresholdSeconds, source: "supplied" as const }
    : detectThreshold(gaps);

  const groups: TimeGroup[] = [];
  let current: TimedPhoto[] = [dated[0]!];
  let gapBefore = 0;

  for (let i = 1; i < dated.length; i++) {
    const gap = gaps[i - 1] ?? 0;
    if (gap > detected.threshold) {
      groups.push(makeGroup(current, gapBefore));
      current = [dated[i]!];
      gapBefore = gap;
    } else {
      current.push(dated[i]!);
    }
  }
  groups.push(makeGroup(current, gapBefore));

  const withinGaps: number[] = [];
  const betweenGaps: number[] = [];
  for (const g of gaps) (g > detected.threshold ? betweenGaps : withinGaps).push(g);

  const counts = groups.map((g) => g.photos.length);
  const med = median(counts);
  const outliers = counts.filter((c) => med > 0 && (c < med * 0.5 || c > med * 2)).length;

  let confidence: GroupingAnalysis["confidence"];
  if (detected.source === "fallback") {
    confidence = "low";
    notes.push(
      "No clear separation between within-sign and between-sign gaps was found, so a 90-second default was used. Check the group sizes below carefully — if they look wrong, set gap_seconds manually."
    );
  } else if (outliers > groups.length * 0.25) {
    confidence = "medium";
    notes.push(
      `${outliers} group(s) have a photo count far from the typical ${med}. Either some signs genuinely got more shots, or the split is wrong in places. Review before organizing.`
    );
  } else {
    confidence = "high";
  }

  if (undated.length > 0) {
    notes.push(
      `${undated.length} photo(s) have no readable timestamp and were left out of the grouping. They are listed separately and will need placing by hand.`
    );
  }

  notes.push(
    `Typical gap between shots of the same sign: ${median(withinGaps)}s. Typical gap when moving to the next sign: ${median(betweenGaps)}s. The split was drawn at ${detected.threshold}s.`
  );

  return {
    groups,
    thresholdSeconds: detected.threshold,
    thresholdSource: detected.source,
    undated,
    medianWithinGap: median(withinGaps),
    medianBetweenGap: median(betweenGaps),
    confidence,
    notes,
  };
}

function makeGroup(items: Array<TimedPhoto & { captured?: Date | null }>, gapBefore: number): TimeGroup {
  const times = items.map((i) => (i.captured as Date).getTime());
  const start = new Date(Math.min(...times));
  const end = new Date(Math.max(...times));
  return {
    photos: sortPhotos(items.map((i) => i.path)),
    start,
    end,
    spanSeconds: Math.round((end.getTime() - start.getTime()) / 1000),
    gapBeforeSeconds: gapBefore,
  };
}

/** Issues that must be resolved before a listing can be created at all. */
export function isBlocking(issue: string): boolean {
  return (
    /No SKU could be determined/i.test(issue) ||
    /Duplicate SKU/i.test(issue) ||
    /No item photos found/i.test(issue) ||
    /belong to no listing/i.test(issue) ||
    /limit is 50/i.test(issue)
  );
}
