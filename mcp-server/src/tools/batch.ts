/**
 * Bulk intake pipeline.
 *
 * The bottleneck in listing 50 signs is not eBay's API — it is that somebody has
 * to look at each sign and decide what it is, how it grades, and what it's worth.
 * That step needs eyes. So this pipeline does everything around it and hands the
 * looking to the model as cheaply as possible:
 *
 *   ebay_scan_listing_folder      inventory the folder, group into listings, find problems
 *   ebay_preview_listing_photos   downsized photos returned as image content, so the
 *                                 model can actually see the signs without moving files
 *   ebay_batch_upload_images      paced upload of full-resolution photos to eBay
 *   ebay_batch_create_drafts      many staged offers in one call
 *   ebay_batch_publish            publish the approved subset, gated and dry-run first
 *
 * Previews are downsized hard on purpose. A 5 MB photo is roughly 6.7 MB of
 * base64; at 20 listings that is far more context than the decision needs. A
 * 700 px long edge is plenty to identify a sign, read its graphics, and judge
 * gloss and chipping.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { MARKETPLACE_ID, ResponseFormat } from "../constants.js";
import { dryRunField, responseFormatField } from "../schemas.js";
import { ebayRequest } from "../services/client.js";
import { getUserToken } from "../services/auth.js";
import { guard, mdTable, toolResult, usd } from "../services/format.js";
import type { ToolResult } from "../services/format.js";
import { IMAGE_EXTENSIONS, groupByCaptureTime, isBlocking, readCaptureTimes, scanFolder } from "../domain/folder.js";
import { HOSTS } from "../constants.js";
import { scoreTitle } from "../domain/title.js";
import { assessVeroRisk } from "../domain/vero.js";

const MAX_PREVIEW_IMAGES = 12;
const PREVIEW_LONG_EDGE = 700;
const PREVIEW_QUALITY = 68;

function writesEnabled(): boolean {
  return String(process.env.EBAY_ALLOW_WRITES ?? "false").toLowerCase() === "true";
}

function refuseIfDisabled(action: string): void {
  if (!writesEnabled()) {
    throw new Error(
      `Refused: ${action} is a write operation and this server is running read-only. Set EBAY_ALLOW_WRITES=true in .env and restart.`
    );
  }
}

function maxBulk(): number {
  const n = Number(process.env.EBAY_MAX_BULK_WRITES ?? 25);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 25) : 25;
}

/** Downsize an image to a small JPEG for visual inspection. */
async function makePreview(path: string): Promise<{ data: string; mimeType: string } | null> {
  try {
    const { default: sharp } = await import("sharp");
    const buf = await sharp(path)
      .rotate() // honor EXIF orientation, or phone photos arrive sideways
      .resize({ width: PREVIEW_LONG_EDGE, height: PREVIEW_LONG_EDGE, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: PREVIEW_QUALITY, mozjpeg: true })
      .toBuffer();
    return { data: buf.toString("base64"), mimeType: "image/jpeg" };
  } catch {
    // sharp missing or the file is unreadable — fall back to sending small files raw.
    try {
      const raw = await readFile(path);
      if (raw.byteLength <= 400_000) {
        const ext = path.toLowerCase();
        const mime = ext.endsWith(".png") ? "image/png" : ext.endsWith(".webp") ? "image/webp" : "image/jpeg";
        return { data: raw.toString("base64"), mimeType: mime };
      }
    } catch {
      /* fall through */
    }
    return null;
  }
}

/** Upload one file to eBay Picture Services. */
async function uploadToEbay(path: string): Promise<string> {
  const buffer = await readFile(path);
  const token = await getUserToken();
  const form = new FormData();
  form.append("image", new Blob([new Uint8Array(buffer)]), basename(path));

  const res = await fetch(`${HOSTS.apim}/commerce/media/v1_beta/image/create_image_from_file`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });

  const text = await res.text();
  if (!res.ok) throw new Error(`${basename(path)}: HTTP ${res.status} — ${text.slice(0, 200)}`);
  const data = JSON.parse(text) as { imageUrl?: string };
  if (!data.imageUrl) throw new Error(`${basename(path)}: eBay returned no image URL.`);
  return data.imageUrl;
}

export function registerBatchTools(server: McpServer): void {
  server.registerTool(
    "ebay_group_photos_by_capture_time",
    {
      title: "Auto-Group a Flat Photo Dump Into Listings",
      description: `Take a single folder containing every photo from a shoot — hundreds of files, no organization — and work out which photos belong to which sign, using the capture times already embedded in the files.

This removes the most tedious step in bulk listing. You do not have to sort anything or rename anything.

How it works: photographing one sign produces a burst of closely-spaced shots. Moving to the next sign leaves a longer gap while you reposition. So within-sign gaps cluster small and between-sign gaps cluster large, and the boundary between them is where the listings divide. The threshold is detected from your actual shooting rhythm rather than hardcoded, because a fixed number would be wrong for anyone who shoots faster or slower.

Reads EXIF DateTimeOriginal, falling back to file modification time. Reports a confidence level and flags any group whose photo count is far from typical, so a bad split gets caught before it becomes 30 wrong listings.

This tool only ANALYZES and proposes. Use ebay_organize_photos_into_folders to actually create the folders.

Runs locally. No credentials, nothing uploaded, nothing moved.

Args:
  - folder_path (string, required): Absolute path to the folder of unsorted photos
  - gap_seconds (number, optional): Override the auto-detected split. Only set this if the automatic grouping looks wrong.
  - expected_per_sign (number, optional): Roughly how many photos you take per sign. Used as a sanity check — mismatches get flagged.
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "folder": string, "total_photos": number,
    "group_count": number, "threshold_seconds": number,
    "threshold_source": "auto_detected"|"supplied"|"fallback",
    "confidence": "high"|"medium"|"low",
    "median_within_gap": number, "median_between_gap": number,
    "groups": [ { "index": number, "photo_count": number, "first_photo": string,
                  "start": string, "end": string, "span_seconds": number,
                  "gap_before_seconds": number, "photos": string[] } ],
    "undated": string[], "notes": string[], "warnings": string[]
  }

Examples:
  - Use when: "I have 420 photos of 30 signs all in one folder" -> folder_path='/Users/you/camera-roll'
  - Use when: The grouping looks wrong -> re-run with gap_seconds=120
  - Don't use when: The folder is already organized into per-sign subfolders — use ebay_scan_listing_folder.`,
      inputSchema: {
        folder_path: z.string().min(1).describe("Absolute path to the folder of unsorted photos"),
        gap_seconds: z
          .number()
          .int()
          .min(1)
          .max(3600)
          .optional()
          .describe("Manual override for the gap that separates one sign from the next"),
        expected_per_sign: z
          .number()
          .int()
          .min(1)
          .max(24)
          .optional()
          .describe("Roughly how many photos you shoot per sign, as a sanity check"),
        include_photo_paths: z
          .boolean()
          .default(false)
          .describe(
            "Include every photo's full path in the response. Off by default because hundreds of paths crowd out everything else; the grouping is what matters here, and the paths are recoverable from the organize tool."
          ),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guard(
      async (args: {
        folder_path: string;
        gap_seconds?: number;
        expected_per_sign?: number;
        include_photo_paths: boolean;
        response_format: ResponseFormat;
      }) => {
        const { readdir } = await import("node:fs/promises");
        const { join, extname } = await import("node:path");

        let names: string[];
        try {
          names = await readdir(args.folder_path);
        } catch {
          throw new Error(
            `Could not read "${args.folder_path}". Give an absolute path to a folder on the machine running this server.`
          );
        }

        const files = names
          .filter((n) => !n.startsWith("."))
          .filter((n) => IMAGE_EXTENSIONS.includes(extname(n).toLowerCase()))
          .map((n) => join(args.folder_path, n));

        if (files.length === 0) {
          throw new Error(`No image files found directly in "${args.folder_path}".`);
        }
        if (files.length > 2000) {
          throw new Error(
            `${files.length} images is more than this tool will process at once. Split the folder into batches of a few hundred.`
          );
        }

        const timed = await readCaptureTimes(files);
        const analysis = groupByCaptureTime(timed, args.gap_seconds);

        const warnings: string[] = [];
        if (analysis.groups.length === 0) {
          throw new Error(analysis.notes.join(" "));
        }

        if (args.expected_per_sign) {
          const off = analysis.groups.filter(
            (g) => Math.abs(g.photos.length - args.expected_per_sign!) > Math.max(3, args.expected_per_sign! * 0.5)
          );
          if (off.length > 0) {
            warnings.push(
              `${off.length} of ${analysis.groups.length} groups are far from your expected ${args.expected_per_sign} photos per sign. If the split looks wrong, re-run with a different gap_seconds — try ${Math.round(analysis.thresholdSeconds * 1.8)} to merge more, or ${Math.max(5, Math.round(analysis.thresholdSeconds * 0.55))} to split more.`
            );
          }
        }

        const singletons = analysis.groups.filter((g) => g.photos.length === 1).length;
        if (singletons > analysis.groups.length * 0.2) {
          warnings.push(
            `${singletons} group(s) contain only one photo, which usually means the gap threshold is too small and single signs are being split apart. Try a larger gap_seconds.`
          );
        }

        const groups = analysis.groups.map((g, i) => ({
          index: i + 1,
          photo_count: g.photos.length,
          first_photo: basename(g.photos[0] ?? ""),
          last_photo: basename(g.photos[g.photos.length - 1] ?? ""),
          start: g.start.toISOString(),
          end: g.end.toISOString(),
          span_seconds: g.spanSeconds,
          gap_before_seconds: g.gapBeforeSeconds,
          ...(args.include_photo_paths ? { photos: g.photos } : {}),
        }));

        const structured = {
          folder: args.folder_path,
          total_photos: files.length,
          group_count: groups.length,
          threshold_seconds: analysis.thresholdSeconds,
          threshold_source: analysis.thresholdSource,
          confidence: analysis.confidence,
          median_within_gap: analysis.medianWithinGap,
          median_between_gap: analysis.medianBetweenGap,
          groups,
          undated: analysis.undated,
          notes: analysis.notes,
          warnings,
        };

        const md = [
          `# Found **${groups.length} signs** in ${files.length} photos`,
          ``,
          `Confidence: **${analysis.confidence.toUpperCase()}** · split drawn at a **${analysis.thresholdSeconds}s** gap (${analysis.thresholdSource.replace(/_/g, " ")})`,
          ``,
          mdTable(
            ["#", "Photos", "From", "To", "Shot over", "Gap before"],
            groups.map((g) => [
              g.index,
              g.photo_count,
              g.first_photo,
              g.last_photo,
              `${g.span_seconds}s`,
              g.gap_before_seconds ? `${g.gap_before_seconds}s` : "—",
            ])
          ),
          warnings.length > 0 ? `\n## Check these\n\n` + warnings.map((w) => `- ${w}`).join("\n") : "",
          analysis.undated.length > 0
            ? `\n## No timestamp — place these by hand\n\n` +
              analysis.undated.slice(0, 20).map((u) => `- ${basename(u)}`).join("\n")
            : "",
          `\n## How this was worked out\n\n` + analysis.notes.map((n) => `- ${n}`).join("\n"),
          ``,
          `If the grouping looks right, \`ebay_organize_photos_into_folders\` will create one folder per sign and move the photos in.`,
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_organize_photos_into_folders",
    {
      title: "Sort a Flat Photo Dump Into Per-Listing Folders",
      description: `Create one folder per sign and move each sign's photos into it, using the capture-time grouping. This is the step that turns 420 loose files into a folder structure ready for listing.

Run ebay_group_photos_by_capture_time first and confirm the grouping looks right, because this MOVES files on disk.

Files are moved, not copied, so nothing is duplicated and no extra disk space is used. Original filenames are preserved. If a destination folder already exists, that group is skipped rather than merged, so re-running is safe.

Defaults to dry_run=true and prints the exact plan first.

Args:
  - folder_path (string, required): The folder of unsorted photos
  - prefix (string): Folder name prefix. Default 'sign'. Produces sign-01, sign-02, and so on.
  - start_number (number): First number to use. Default 1. Use this to continue a numbering series across sessions.
  - gap_seconds (number, optional): Same override as the grouping tool. Use the value you confirmed.
  - sku_names (string[], optional): Explicit folder names, one per group, in order. Overrides prefix numbering — use this when you already have real SKUs.
  - dry_run (boolean): Default TRUE
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "dry_run": boolean, "applied": boolean,
    "groups_planned": number, "folders_created": number, "photos_moved": number,
    "plan": [ { "folder_name": string, "photo_count": number, "photos": string[] } ],
    "skipped": [ { "folder_name": string, "reason": string } ],
    "errors": string[]
  }

Examples:
  - Use when: The grouping looked right and you want the folders made -> dry_run first, then dry_run=false
  - Use when: You have real SKUs -> sku_names=['PS-142','PS-143',...] in shooting order
  - Don't use when: You have not reviewed the grouping — a wrong split becomes 30 wrong listings.`,
      inputSchema: {
        folder_path: z.string().min(1),
        prefix: z.string().max(30).default("sign").describe("Folder name prefix, e.g. 'sign' gives sign-01"),
        start_number: z.number().int().min(1).default(1),
        gap_seconds: z.number().int().min(1).max(3600).optional(),
        sku_names: z
          .array(z.string().min(1).max(50))
          .max(200)
          .optional()
          .describe("Explicit folder names in shooting order, overriding prefix numbering"),
        dry_run: dryRunField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    guard(
      async (args: {
        folder_path: string;
        prefix: string;
        start_number: number;
        gap_seconds?: number;
        sku_names?: string[];
        dry_run: boolean;
        response_format: ResponseFormat;
      }) => {
        const { readdir, mkdir, rename, access } = await import("node:fs/promises");
        const { join, extname } = await import("node:path");

        let names: string[];
        try {
          names = await readdir(args.folder_path);
        } catch {
          throw new Error(`Could not read "${args.folder_path}".`);
        }

        const files = names
          .filter((n) => !n.startsWith("."))
          .filter((n) => IMAGE_EXTENSIONS.includes(extname(n).toLowerCase()))
          .map((n) => join(args.folder_path, n));

        if (files.length === 0) throw new Error(`No loose image files found in "${args.folder_path}".`);

        const timed = await readCaptureTimes(files);
        const analysis = groupByCaptureTime(timed, args.gap_seconds);
        if (analysis.groups.length === 0) throw new Error(analysis.notes.join(" "));

        if (args.sku_names && args.sku_names.length !== analysis.groups.length) {
          throw new Error(
            `You supplied ${args.sku_names.length} SKU names but ${analysis.groups.length} groups were detected. Either supply exactly ${analysis.groups.length} names in shooting order, or omit sku_names and let it number them.`
          );
        }

        const pad = String(args.start_number + analysis.groups.length - 1).length;
        const plan = analysis.groups.map((g, i) => ({
          folder_name:
            args.sku_names?.[i] ??
            `${args.prefix}-${String(args.start_number + i).padStart(Math.max(2, pad), "0")}`,
          photo_count: g.photos.length,
          photos: g.photos,
        }));

        if (args.dry_run) {
          return toolResult(
            args.response_format,
            [
              `# Organize plan — nothing moved`,
              ``,
              `Would create **${plan.length} folders** and move **${files.length} photos** into them.`,
              ``,
              mdTable(
                ["Folder", "Photos", "First photo"],
                plan.map((p) => [p.folder_name, p.photo_count, basename(p.photos[0] ?? "")])
              ),
              analysis.confidence !== "high"
                ? `\n**Grouping confidence is ${analysis.confidence.toUpperCase()}.** Review the counts above before applying — a wrong split here becomes wrong listings later.`
                : "",
              analysis.undated.length > 0
                ? `\n${analysis.undated.length} photo(s) have no timestamp and will be LEFT WHERE THEY ARE.`
                : "",
              ``,
              `Call again with \`dry_run: false\` to move the files.`,
            ].join("\n"),
            {
              dry_run: true,
              applied: false,
              groups_planned: plan.length,
              folders_created: 0,
              photos_moved: 0,
              plan,
              skipped: [],
              errors: [],
            }
          );
        }

        const skipped: Array<{ folder_name: string; reason: string }> = [];
        const errors: string[] = [];
        let created = 0;
        let moved = 0;

        for (const group of plan) {
          const dest = join(args.folder_path, group.folder_name);
          try {
            await access(dest);
            skipped.push({
              folder_name: group.folder_name,
              reason: "Folder already exists — skipped rather than merged, so nothing gets mixed up.",
            });
            continue;
          } catch {
            /* does not exist, which is what we want */
          }

          try {
            await mkdir(dest, { recursive: true });
            created++;
          } catch (err) {
            errors.push(`${group.folder_name}: could not create folder — ${err instanceof Error ? err.message : String(err)}`);
            continue;
          }

          for (const src of group.photos) {
            try {
              await rename(src, join(dest, basename(src)));
              moved++;
            } catch (err) {
              errors.push(`${basename(src)}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }

        const structured = {
          dry_run: false,
          applied: true,
          groups_planned: plan.length,
          folders_created: created,
          photos_moved: moved,
          plan,
          skipped,
          errors,
        };

        const md = [
          `# Organized ${moved} photos into ${created} folders`,
          ``,
          mdTable(
            ["Folder", "Photos"],
            plan.filter((p) => !skipped.some((s) => s.folder_name === p.folder_name)).map((p) => [p.folder_name, p.photo_count])
          ),
          skipped.length > 0
            ? `\n## Skipped\n\n` + skipped.map((s) => `- **${s.folder_name}**: ${s.reason}`).join("\n")
            : "",
          errors.length > 0 ? `\n## Errors\n\n` + errors.map((e) => `- ${e}`).join("\n") : "",
          ``,
          `Next: \`ebay_scan_listing_folder\` on this same path to validate the structure, then rename folders to real SKUs if you want.`,
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_scan_listing_folder",
    {
      title: "Scan a Photo Folder and Group It Into Listings",
      description: `Inventory a folder of sign photos, group the files into individual listings, detect each SKU, and report every problem before anything touches eBay.

Two folder layouts work:

  SUBFOLDER (recommended) — one directory per listing, directory name is the SKU:
    signs-to-list/PS-142/01-front.jpg, 02-back.jpg, 03-grommet.jpg
    signs-to-list/PS-143/...

  PREFIX — flat folder, filename prefix is the SKU:
    PS-142_01.jpg, PS-142_02.jpg, PS-143_01.jpg

A photo of a written SKU tag is also supported as a fallback and is automatically EXCLUDED from the listing images, since buyers should not see internal tags. But folder names are strictly better: handwriting gets misread, and a wrong SKU produces a listing that looks correct while being attached to the wrong item. If a SKU cannot be determined from names, this tool flags it and ebay_preview_listing_photos can show the label photo for reading.

Photos are ordered so anything named front/face/main leads, because eBay uses the first image as the gallery thumbnail. Numeric ordering is natural, so 2 sorts before 10.

Runs entirely locally. No credentials needed, nothing uploaded.

Args:
  - folder_path (string, required): Absolute path to the folder on the machine running this server
  - mode ('auto'|'subfolder'|'prefix'): Default 'auto', which picks subfolder mode if subdirectories exist
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "root": string, "mode": string,
    "listing_count": number, "total_photos": number,
    "ready_count": number, "needs_attention_count": number,
    "listings": [ {
      "sku": string, "sku_source": string, "folder": string,
      "photo_count": number, "photos": string[],
      "label_photos": string[], "issues": string[], "blocked": boolean
    } ],
    "skipped_files": string[]
  }

Examples:
  - Use when: "I put 30 signs in a folder, here's the path" -> folder_path='/Users/you/signs-to-list'
  - Use when: Starting any bulk listing session — always scan before uploading
  - Don't use when: Listing a single item — just use ebay_upload_listing_images.`,
      inputSchema: {
        folder_path: z.string().min(1).describe("Absolute path to the folder of photos"),
        mode: z
          .enum(["auto", "subfolder", "prefix"])
          .default("auto")
          .describe("Folder layout. 'auto' picks subfolder mode when subdirectories are present."),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guard(
      async (args: {
        folder_path: string;
        mode: "auto" | "subfolder" | "prefix";
        response_format: ResponseFormat;
      }) => {
        const scan = await scanFolder(args.folder_path, args.mode);

        if (scan.listings.length === 0) {
          throw new Error(
            `No listings found in "${args.folder_path}". Either create one subfolder per listing named after its SKU, or name files with a SKU prefix like PS-142_01.jpg. Files skipped as non-images: ${
              scan.skippedFiles.slice(0, 8).join(", ") || "none"
            }`
          );
        }

        const listings = scan.listings.map((l) => ({
          sku: l.sku,
          sku_source: l.skuSource,
          folder: l.folder,
          photo_count: l.photos.length,
          photos: l.photos,
          label_photos: l.labelPhotos,
          issues: l.issues,
          blocked: l.issues.some(isBlocking),
        }));

        const structured = {
          root: scan.root,
          mode: scan.mode,
          listing_count: listings.length,
          total_photos: scan.totalPhotos,
          ready_count: scan.readyCount,
          needs_attention_count: scan.needsAttentionCount,
          listings,
          skipped_files: scan.skippedFiles,
        };

        const problems = listings.filter((l) => l.issues.length > 0);

        const md = [
          `# Folder scan — ${listings.length} listings, ${scan.totalPhotos} photos`,
          ``,
          `Layout: **${scan.mode}** · **${scan.readyCount} ready** · ${scan.needsAttentionCount} need attention`,
          ``,
          mdTable(
            ["SKU", "Source", "Photos", "Label", "Status"],
            listings.map((l) => [
              l.sku || "_unknown_",
              l.sku_source.replace(/_/g, " "),
              l.photo_count,
              l.label_photos.length > 0 ? "yes" : "—",
              l.blocked ? "**BLOCKED**" : l.issues.length > 0 ? "warnings" : "ready",
            ])
          ),
          problems.length > 0
            ? `\n## Issues\n\n` +
              problems
                .map(
                  (l) =>
                    `**${l.sku || "unknown SKU"}**\n` + l.issues.map((i) => `  - ${i}`).join("\n")
                )
                .join("\n\n")
            : "\n_No issues found._",
          scan.skippedFiles.length > 0
            ? `\n_Skipped ${scan.skippedFiles.length} non-image file(s): ${scan.skippedFiles.slice(0, 10).join(", ")}_`
            : "",
          ``,
          `Next: call \`ebay_preview_listing_photos\` on a batch of SKUs to see the signs and write their listings.`,
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_preview_listing_photos",
    {
      title: "View Downsized Photos for One or More Listings",
      description: `Return heavily downsized versions of a listing's photos as viewable images, so the sign can actually be identified, graded, and written up.

This is the step that needs eyes and cannot be automated away. Everything else in the bulk pipeline exists to make this step cheap.

Photos are resized to a 700 px long edge and re-encoded, which keeps context cost manageable while staying more than sharp enough to read a sign's graphics, judge gloss, and see chipping. EXIF rotation is honored so phone photos are not sideways.

Include label photos when a SKU could not be determined from folder or filenames — the label can be read directly from the image.

Request ONE listing at a time when writing a listing properly, or a few SKUs at once for a quick triage pass. There is a hard cap of 12 images per call.

Runs locally. No credentials needed, nothing uploaded.

Args:
  - photo_paths (string[], optional): Explicit paths to preview, up to 12
  - folder_path (string, optional): Scan this folder and preview one SKU from it
  - sku (string, optional): Which SKU to preview when folder_path is given
  - include_labels (boolean): Include label/tag photos. Default false; set true to read an unknown SKU.
  - max_images (number): 1-12, default 6
  - response_format ('markdown'|'json') — affects the text summary only; images are always returned

Returns image content blocks plus a text summary listing which file each image came from.

Examples:
  - Use when: "Write listings for everything in this folder" -> preview each SKU in turn, then draft it
  - Use when: A SKU is unknown -> folder_path + sku='' + include_labels=true to read the tag
  - Don't use when: You only need file names and counts — ebay_scan_listing_folder is far cheaper.`,
      inputSchema: {
        photo_paths: z.array(z.string()).max(12).optional().describe("Explicit image paths to preview"),
        folder_path: z.string().optional().describe("Folder to scan, used with sku"),
        sku: z.string().optional().describe("Which SKU from folder_path to preview"),
        include_labels: z
          .boolean()
          .default(false)
          .describe("Include SKU tag photos, for reading an undetermined SKU"),
        max_images: z.number().int().min(1).max(12).default(6),
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guard(
      async (args: {
        photo_paths?: string[];
        folder_path?: string;
        sku?: string;
        include_labels: boolean;
        max_images: number;
        response_format: ResponseFormat;
      }): Promise<ToolResult> => {
        let paths: string[] = [];
        let label = "";

        if (args.photo_paths?.length) {
          paths = args.photo_paths;
          label = `${paths.length} explicit path(s)`;
        } else if (args.folder_path) {
          const scan = await scanFolder(args.folder_path);
          const match = args.sku
            ? scan.listings.find((l) => l.sku.toLowerCase() === args.sku!.toLowerCase())
            : scan.listings.find((l) => !l.sku) ?? scan.listings[0];
          if (!match) {
            throw new Error(
              `No listing matching SKU "${args.sku ?? ""}" in ${args.folder_path}. Run ebay_scan_listing_folder to see what is there.`
            );
          }
          paths = args.include_labels ? [...match.labelPhotos, ...match.photos] : match.photos;
          label = match.sku || "unknown SKU";
        } else {
          throw new Error("Supply either photo_paths, or folder_path (optionally with sku).");
        }

        paths = paths.slice(0, Math.min(args.max_images, MAX_PREVIEW_IMAGES));
        if (paths.length === 0) throw new Error("No photos to preview.");

        const content: ToolResult["content"] = [];
        const included: string[] = [];
        const failed: string[] = [];

        for (const p of paths) {
          const prev = await makePreview(p);
          if (prev) {
            content.push({ type: "image", data: prev.data, mimeType: prev.mimeType });
            included.push(basename(p));
          } else {
            failed.push(basename(p));
          }
        }

        const summary = [
          `# Previews — ${label}`,
          ``,
          `${included.length} image(s), downsized to ${PREVIEW_LONG_EDGE}px long edge.`,
          ``,
          included.map((f, i) => `${i + 1}. ${f}`).join("\n"),
          failed.length > 0
            ? `\n**Could not preview:** ${failed.join(", ")}. If this is every file, the sharp image library may have failed to install — reinstall with \`npm install sharp\`.`
            : "",
        ].join("\n");

        content.push({ type: "text", text: summary });

        return {
          content,
          structuredContent: {
            label,
            previewed: included,
            failed,
            count: included.length,
          },
        };
      }
    )
  );

  server.registerTool(
    "ebay_batch_upload_images",
    {
      title: "Upload Photos for Many Listings at Once",
      description: `Upload the full-resolution photos for multiple listings to eBay Picture Services in one paced operation, returning a SKU-to-URLs map ready for draft creation.

Paces itself to respect eBay's limit of 50 uploads per 5 seconds, and reports per-file failures without aborting the whole batch. Skips any listing the folder scan flagged as blocked.

Uploaded images expire if never attached to a listing, so create the drafts in the same session rather than uploading now and drafting next week.

Args:
  - folder_path (string, required): Folder to scan and upload from
  - skus (string[], optional): Only these SKUs. Omit to upload everything that is ready.
  - max_listings (number): Safety cap, 1-25, default 10
  - dry_run (boolean): Default TRUE — reports exactly what would upload without sending anything
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "dry_run": boolean,
    "listings_processed": number, "images_uploaded": number, "images_failed": number,
    "by_sku": { "<SKU>": { "image_urls": string[], "failed": string[] } },
    "skipped": [ { "sku": string, "reason": string } ]
  }

Examples:
  - Use when: The folder scan is clean and you are ready to stage a batch
  - Don't use when: You have not previewed the photos yet — you need the images to write titles anyway.`,
      inputSchema: {
        folder_path: z.string().min(1),
        skus: z.array(z.string()).max(25).optional().describe("Restrict to these SKUs"),
        max_listings: z.number().int().min(1).max(25).default(10),
        dry_run: dryRunField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    guard(
      async (args: {
        folder_path: string;
        skus?: string[];
        max_listings: number;
        dry_run: boolean;
        response_format: ResponseFormat;
      }) => {
        const scan = await scanFolder(args.folder_path);
        const wanted = args.skus?.map((s) => s.toLowerCase());

        const skipped: Array<{ sku: string; reason: string }> = [];
        const selected = scan.listings.filter((l) => {
          if (wanted && !wanted.includes(l.sku.toLowerCase())) return false;
          const blocking = l.issues.filter(isBlocking);
          if (blocking.length > 0) {
            skipped.push({ sku: l.sku || "unknown", reason: blocking[0] ?? "blocked" });
            return false;
          }
          if (l.photos.length === 0) {
            skipped.push({ sku: l.sku || "unknown", reason: "No photos." });
            return false;
          }
          return true;
        });

        const batch = selected.slice(0, Math.min(args.max_listings, maxBulk()));
        if (selected.length > batch.length) {
          skipped.push({
            sku: `${selected.length - batch.length} more`,
            reason: `Beyond the max_listings cap of ${args.max_listings}. Run again for the rest.`,
          });
        }

        if (batch.length === 0) {
          throw new Error(
            `Nothing to upload. ${skipped.length > 0 ? `Blocked: ${skipped.map((s) => `${s.sku} (${s.reason})`).join("; ")}` : "No matching SKUs."}`
          );
        }

        const plannedImages = batch.reduce((a, l) => a + Math.min(l.photos.length, 24), 0);

        if (args.dry_run) {
          return toolResult(
            args.response_format,
            [
              `# Upload preview — nothing sent`,
              ``,
              `Would upload **${plannedImages} photos** across **${batch.length} listings**.`,
              ``,
              mdTable(
                ["SKU", "Photos"],
                batch.map((l) => [l.sku, Math.min(l.photos.length, 24)])
              ),
              skipped.length > 0
                ? `\n## Skipped\n\n` + skipped.map((s) => `- **${s.sku}**: ${s.reason}`).join("\n")
                : "",
              ``,
              `Call again with \`dry_run: false\` to upload.`,
            ].join("\n"),
            {
              dry_run: true,
              listings_processed: 0,
              images_uploaded: 0,
              images_failed: 0,
              by_sku: {},
              skipped,
            }
          );
        }

        refuseIfDisabled("uploading images");

        const bySku: Record<string, { image_urls: string[]; failed: string[] }> = {};
        let uploaded = 0;
        let failedCount = 0;

        for (const listing of batch) {
          const urls: string[] = [];
          const failures: string[] = [];
          const files = listing.photos.slice(0, 24);

          for (let i = 0; i < files.length; i += 8) {
            const chunk = files.slice(i, i + 8);
            const results = await Promise.allSettled(chunk.map(uploadToEbay));
            results.forEach((r, j) => {
              if (r.status === "fulfilled") {
                urls.push(r.value);
                uploaded++;
              } else {
                failures.push(`${basename(chunk[j] ?? "")}: ${String(r.reason?.message ?? r.reason)}`);
                failedCount++;
              }
            });
            if (i + 8 < files.length) await new Promise((r) => setTimeout(r, 1000));
          }

          bySku[listing.sku] = { image_urls: urls, failed: failures };
        }

        const structured = {
          dry_run: false,
          listings_processed: batch.length,
          images_uploaded: uploaded,
          images_failed: failedCount,
          by_sku: bySku,
          skipped,
        };

        const md = [
          `# Uploaded ${uploaded} photos across ${batch.length} listings`,
          failedCount > 0 ? `\n${failedCount} file(s) failed.` : "",
          ``,
          mdTable(
            ["SKU", "Uploaded", "Failed"],
            Object.entries(bySku).map(([sku, v]) => [sku, v.image_urls.length, v.failed.length]))
          ,
          Object.entries(bySku).some(([, v]) => v.failed.length > 0)
            ? `\n## Failures\n\n` +
              Object.entries(bySku)
                .filter(([, v]) => v.failed.length > 0)
                .map(([sku, v]) => `**${sku}**\n` + v.failed.map((f) => `  - ${f}`).join("\n"))
                .join("\n\n")
            : "",
          ``,
          `_These URLs expire if not attached to a listing. Create the drafts now, in this session._`,
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_batch_create_drafts",
    {
      title: "Create Many Staged Listings at Once",
      description: `Create multiple UNPUBLISHED listings in one call, each with a title score and VeRO risk assessment, and return a consolidated review table.

Nothing goes live. Every draft is staged only, exactly like ebay_create_listing_draft — this is the same operation batched, and it carries the same rule: a human reviews before anything publishes.

Because eBay does not show unpublished offers in Seller Hub, the review has to happen outside eBay. The recommended flow is to take this tool's output, generate a single review sheet covering the whole batch, and get one approval for the set rather than twenty separate approvals.

Args:
  - listings (array, required): Up to 25 objects of
      { sku, title, description, category_id, price, image_urls, condition?, item_specifics? }
  - merchant_location_key, payment_policy_id, return_policy_id, fulfillment_policy_id (string, optional):
      Applied to every listing in the batch
  - dry_run (boolean): Default TRUE
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "dry_run": boolean, "requested": number, "created": number, "failed": number,
    "drafts": [ { "sku": string, "offer_id": string, "title": string, "price": number,
                  "title_score": number, "vero_risk": string, "photos": number,
                  "warnings": string[], "ok": boolean, "error": string } ],
    "batch_warnings": string[]
  }

Examples:
  - Use when: You have written titles and descriptions for a scanned batch and uploaded their photos
  - Don't use when: Any listing in the batch has an unresolved VeRO issue — fix it first.`,
      inputSchema: {
        listings: z
          .array(
            z.object({
              sku: z.string().min(1).max(50),
              title: z.string().min(1).max(80),
              description: z.string().min(1).max(500000),
              category_id: z.string().min(1),
              price: z.number().min(0.01),
              image_urls: z.array(z.string().url()).min(1).max(24),
              condition: z.string().default("USED_EXCELLENT"),
              item_specifics: z.record(z.string()).default({}),
              quantity: z.number().int().min(1).default(1),
            })
          )
          .min(1)
          .max(25),
        merchant_location_key: z.string().optional(),
        payment_policy_id: z.string().optional(),
        return_policy_id: z.string().optional(),
        fulfillment_policy_id: z.string().optional(),
        dry_run: dryRunField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(
      async (args: {
        listings: Array<{
          sku: string;
          title: string;
          description: string;
          category_id: string;
          price: number;
          image_urls: string[];
          condition: string;
          item_specifics: Record<string, string>;
          quantity: number;
        }>;
        merchant_location_key?: string;
        payment_policy_id?: string;
        return_policy_id?: string;
        fulfillment_policy_id?: string;
        dry_run: boolean;
        response_format: ResponseFormat;
      }) => {
        const cap = maxBulk();
        if (args.listings.length > cap) {
          throw new Error(`Refused: ${args.listings.length} listings requested but the safety cap is ${cap}.`);
        }

        const seen = new Set<string>();
        const batchWarnings: string[] = [];
        for (const l of args.listings) {
          const key = l.sku.toLowerCase();
          if (seen.has(key)) batchWarnings.push(`Duplicate SKU "${l.sku}" in this batch — eBay requires unique SKUs.`);
          seen.add(key);
        }

        const drafts: Array<{
          sku: string;
          offer_id: string;
          title: string;
          price: number;
          title_score: number;
          vero_risk: string;
          photos: number;
          warnings: string[];
          ok: boolean;
          error: string;
        }> = [];

        for (const l of args.listings) {
          const warnings: string[] = [];
          const ts = scoreTitle(l.title);
          const vero = assessVeroRisk({
            title: l.title,
            description: l.description,
            originalOrReproduction: l.item_specifics["Original/Reproduction"],
            ownPhotosOnly: true,
            ownDescriptionText: true,
          });

          if (ts.score < 60) warnings.push(`Title scores ${ts.score}/100.`);
          if (vero.riskLevel === "high" || vero.riskLevel === "elevated") {
            warnings.push(`VeRO risk ${vero.riskLevel.toUpperCase()}: ${vero.requiredActions[0] ?? vero.summary}`);
          }
          if (!l.item_specifics["Original/Reproduction"]) {
            warnings.push('"Original/Reproduction" not set — the most important field in this category.');
          }
          if (l.image_urls.length < 8) warnings.push(`Only ${l.image_urls.length} photos of 24 allowed.`);

          if (args.dry_run) {
            drafts.push({
              sku: l.sku,
              offer_id: "",
              title: l.title,
              price: l.price,
              title_score: ts.score,
              vero_risk: vero.riskLevel,
              photos: l.image_urls.length,
              warnings,
              ok: true,
              error: "",
            });
            continue;
          }

          refuseIfDisabled("creating listing drafts");

          try {
            const aspects: Record<string, string[]> = {};
            for (const [k, v] of Object.entries(l.item_specifics)) if (k && v) aspects[k] = [v];

            await ebayRequest(`/sell/inventory/v1/inventory_item/${encodeURIComponent(l.sku)}`, {
              method: "PUT",
              contentLanguage: true,
              body: {
                condition: l.condition,
                availability: { shipToLocationAvailability: { quantity: l.quantity } },
                product: {
                  title: l.title,
                  description: l.description,
                  aspects,
                  imageUrls: l.image_urls,
                },
              },
            });

            const offerBody: Record<string, unknown> = {
              sku: l.sku,
              marketplaceId: MARKETPLACE_ID,
              format: "FIXED_PRICE",
              listingDuration: "GTC",
              categoryId: l.category_id,
              availableQuantity: l.quantity,
              listingDescription: l.description,
              pricingSummary: { price: { currency: "USD", value: l.price.toFixed(2) } },
            };
            if (args.merchant_location_key) offerBody.merchantLocationKey = args.merchant_location_key;
            const policies: Record<string, string> = {};
            if (args.payment_policy_id) policies.paymentPolicyId = args.payment_policy_id;
            if (args.return_policy_id) policies.returnPolicyId = args.return_policy_id;
            if (args.fulfillment_policy_id) policies.fulfillmentPolicyId = args.fulfillment_policy_id;
            if (Object.keys(policies).length > 0) offerBody.listingPolicies = policies;

            const offer = await ebayRequest<{ offerId?: string; warnings?: Array<{ message?: string }> }>(
              "/sell/inventory/v1/offer",
              { method: "POST", body: offerBody, contentLanguage: true }
            );
            for (const w of offer.warnings ?? []) if (w.message) warnings.push(`eBay: ${w.message}`);

            drafts.push({
              sku: l.sku,
              offer_id: offer.offerId ?? "",
              title: l.title,
              price: l.price,
              title_score: ts.score,
              vero_risk: vero.riskLevel,
              photos: l.image_urls.length,
              warnings,
              ok: true,
              error: "",
            });
          } catch (err) {
            drafts.push({
              sku: l.sku,
              offer_id: "",
              title: l.title,
              price: l.price,
              title_score: ts.score,
              vero_risk: vero.riskLevel,
              photos: l.image_urls.length,
              warnings,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        const created = args.dry_run ? 0 : drafts.filter((d) => d.ok).length;
        const structured = {
          dry_run: args.dry_run,
          requested: args.listings.length,
          created,
          failed: args.dry_run ? 0 : drafts.length - created,
          drafts,
          batch_warnings: batchWarnings,
        };

        const md = [
          args.dry_run ? `# Batch preview — NOT created` : `# Batch staged — NOT live`,
          ``,
          args.dry_run
            ? `${drafts.length} listing(s) would be staged. Nothing has been sent to eBay.`
            : `**${created} staged**, ${drafts.length - created} failed. None are live.`,
          ``,
          mdTable(
            ["SKU", "Title", "Price", "Photos", "Title", "VeRO", args.dry_run ? "Flags" : "Status"],
            drafts.map((d) => [
              d.sku,
              d.title.slice(0, 40) + (d.title.length > 40 ? "…" : ""),
              usd(d.price),
              d.photos,
              `${d.title_score}`,
              d.vero_risk,
              args.dry_run ? String(d.warnings.length) : d.ok ? "staged" : `FAILED`,
            ])
          ),
          drafts.some((d) => d.warnings.length > 0)
            ? `\n## Warnings\n\n` +
              drafts
                .filter((d) => d.warnings.length > 0)
                .map((d) => `**${d.sku}**\n` + d.warnings.map((w) => `  - ${w}`).join("\n"))
                .join("\n\n")
            : "",
          drafts.some((d) => !d.ok)
            ? `\n## Failures\n\n` +
              drafts.filter((d) => !d.ok).map((d) => `- **${d.sku}**: ${d.error}`).join("\n")
            : "",
          batchWarnings.length > 0 ? `\n## Batch issues\n\n` + batchWarnings.map((w) => `- ${w}`).join("\n") : "",
          ``,
          args.dry_run
            ? `Call again with \`dry_run: false\` to stage these.`
            : `**Nothing is live.** Build a review sheet from this table, get one approval for the batch, then call \`ebay_batch_publish\` with the approved offer IDs.`,
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );

  server.registerTool(
    "ebay_batch_publish",
    {
      title: "Publish an Approved Batch of Staged Listings",
      description: `Publish multiple staged offers, making them live and purchasable.

THIS IS THE POINT OF NO RETURN, multiplied. Only call with dry_run=false after the human has reviewed the specific batch and approved it. Never publish a batch on your own initiative, and never publish offers the human has not seen.

Failures are reported per offer rather than aborting the batch, so a partial publish is possible — the response says exactly which went live.

Args:
  - offer_ids (string[], required): Up to 25 offer IDs from ebay_batch_create_drafts
  - dry_run (boolean): Default TRUE
  - response_format ('markdown'|'json')

Returns JSON with schema:
  {
    "dry_run": boolean, "requested": number, "published": number, "failed": number,
    "results": [ { "offer_id": string, "listing_id": string, "listing_url": string,
                   "ok": boolean, "error": string } ]
  }

Examples:
  - Use when: The user has reviewed the batch review sheet and said publish the approved ones
  - Don't use when: Any listing still has an unresolved VeRO or title warning.`,
      inputSchema: {
        offer_ids: z.array(z.string().min(1)).min(1).max(25),
        dry_run: dryRunField,
        response_format: responseFormatField,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    guard(
      async (args: { offer_ids: string[]; dry_run: boolean; response_format: ResponseFormat }) => {
        refuseIfDisabled("publishing listings");

        const cap = maxBulk();
        if (args.offer_ids.length > cap) {
          throw new Error(`Refused: ${args.offer_ids.length} offers requested but the safety cap is ${cap}.`);
        }

        if (args.dry_run) {
          return toolResult(
            args.response_format,
            [
              `# Publish preview — nothing published`,
              ``,
              `Would make **${args.offer_ids.length} listing(s) live** and purchasable:`,
              ``,
              args.offer_ids.map((id) => `- ${id}`).join("\n"),
              ``,
              `Confirm the user has reviewed this exact batch, then call again with \`dry_run: false\`.`,
            ].join("\n"),
            { dry_run: true, requested: args.offer_ids.length, published: 0, failed: 0, results: [] }
          );
        }

        const results: Array<{
          offer_id: string;
          listing_id: string;
          listing_url: string;
          ok: boolean;
          error: string;
        }> = [];

        for (const id of args.offer_ids) {
          try {
            const r = await ebayRequest<{ listingId?: string }>(
              `/sell/inventory/v1/offer/${encodeURIComponent(id)}/publish`,
              { method: "POST", contentLanguage: true }
            );
            const listingId = r.listingId ?? "";
            results.push({
              offer_id: id,
              listing_id: listingId,
              listing_url: listingId ? `https://www.ebay.com/itm/${listingId}` : "",
              ok: true,
              error: "",
            });
          } catch (err) {
            results.push({
              offer_id: id,
              listing_id: "",
              listing_url: "",
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        const published = results.filter((r) => r.ok).length;
        const structured = {
          dry_run: false,
          requested: args.offer_ids.length,
          published,
          failed: results.length - published,
          results,
        };

        const md = [
          `# ${published} listing(s) live`,
          results.length - published > 0 ? `\n${results.length - published} failed.` : "",
          ``,
          mdTable(
            ["Offer", "Item ID", "Status"],
            results.map((r) => [r.offer_id, r.listing_id || "—", r.ok ? "LIVE" : `FAILED: ${r.error.slice(0, 50)}`])
          ),
          published > 0
            ? `\n` + results.filter((r) => r.ok && r.listing_url).map((r) => `- ${r.listing_url}`).join("\n")
            : "",
        ].join("\n");

        return toolResult(args.response_format, md, structured);
      }
    )
  );
}
