# ebay-mcp-server

An MCP server that connects Claude directly to your eBay seller store. Built for a vintage porcelain advertising sign business, but the fee math and API coverage work for any US eBay seller.

Runs locally on your machine. Your eBay credentials never leave your computer.

---

## Why this exists

I surveyed what already exists before building this. The findings, briefly:

- **There is one serious open-source eBay MCP server** ([YosefHayim/ebay-mcp](https://github.com/YosefHayim/ebay-mcp), 108 stars, MIT, actively maintained). It is well engineered. It also has **zero coverage of the Sell Finances API** and **effectively zero coverage of Buy Browse** — which are the two things a seller most needs: what you actually netted per order, and what competitors are listing. It ships 298 tools that cost roughly **52,000 tokens** to load into context on every request.
- **No open-source eBay fee calculator is correct for 2026.** Every one I checked either models eBay UK, still includes PayPal fees that managed payments eliminated, omits sales tax from the fee base, or skips the seller-standard surcharges entirely.
- **No open-source eBay seller analytics tool has meaningful traction.** The state of the art in this market is $15 Google Sheets templates sold on Gumroad.

So: 43 workflow-shaped tools at **29,365 tokens** — less than half the context cost for coverage the alternative doesn't have. The fee engine is tested against eBay's own published worked example.

---

## What it does

43 tools, 29,365 tokens of definitions.

**Money — the part nobody else covers**

| Tool | What it answers |
|---|---|
| `ebay_get_order_earnings` | What you *actually* netted per order, after every fee and refund |
| `ebay_list_transactions` | Itemized ledger — ad fees, shipping labels, refunds, disputes |
| `ebay_get_funds_summary` | Current balance, and what's on hold |
| `ebay_reconcile_fee_model` | Checks this server's fee math against your real eBay charges |

**Bulk intake** — a folder of photos in, a batch of reviewed listings out

`ebay_group_photos_by_capture_time` · `ebay_organize_photos_into_folders` · `ebay_scan_listing_folder` · `ebay_preview_listing_photos` · `ebay_batch_upload_images` · `ebay_batch_create_drafts` · `ebay_batch_publish`

**Creating a single listing** — photos in, live listing out, with a mandatory human review step

`ebay_upload_listing_images` · `ebay_check_listing_prerequisites` · `ebay_optin_business_policies` · `ebay_create_inventory_location` · `ebay_create_listing_draft` · `ebay_publish_listing`

**Revising listings** — handles both eBay listing systems

`ebay_revise_listing_content` · `ebay_bulk_revise_titles` · `ebay_end_and_relist` · `ebay_revise_offer_price` · `ebay_bulk_update_prices`

**Account protection**

| Tool | What it does |
|---|---|
| `ebay_check_account_health` | INAD/INR rates vs peer benchmarks, with fee-surcharge early warning |
| `ebay_assess_vero_risk` | Screens a listing for IP takedown risk before you publish |
| `ebay_list_payment_disputes` | Chargebacks with the response deadline clock |
| `ebay_get_payment_dispute` | Full detail plus exactly which evidence eBay wants |
| `ebay_respond_to_payment_dispute` | Contest or accept |
| `ebay_list_returns` | Open returns and INAD/INR cases |

**Listings and performance**

`ebay_list_my_listings` · `ebay_list_inventory_items` · `ebay_get_offers` · `ebay_get_traffic_report` · `ebay_get_seller_standards` · `ebay_list_orders` · `ebay_list_ad_campaigns`

**Research**

`ebay_search_marketplace` · `ebay_get_category_aspects` · `ebay_suggest_category` · `ebay_import_terapeak_csv`

**Pricing and listing quality** — run locally, need no credentials, work before OAuth setup

`ebay_calculate_profit_floor` · `ebay_analyze_price` · `ebay_score_listing_title` · `ebay_assess_shipping`

---

## The two listing systems

This trips up every eBay integration, so it's worth stating plainly.

Listings created through **eBay's website** are *legacy* — they live in the old Trading API and are completely invisible to the modern Sell Inventory API. Listings created through the **Inventory API** are *modern*. eBay's spec is blunt: "any eBay listing created using the Inventory API cannot be revised or relisted using the Trading API calls."

An established seller's existing inventory is essentially all legacy. So `ebay_revise_listing_content` and `ebay_bulk_revise_titles` take a `listing_system` argument and speak whichever dialect is needed — XML for legacy, JSON for modern. You don't have to migrate anything.

One limit worth knowing: **eBay locks the title once a fixed-price listing has had a sale.** Category and duration lock at the same moment. After that, ending and relisting is the only way to change a title, which is what `ebay_end_and_relist` is for.

---

## Creating a listing

```
ebay_upload_listing_images   → eBay-hosted image URLs
ebay_create_listing_draft    → staged offer + full preview (NOT live)
   ↓ human reads the preview and approves
ebay_publish_listing         → live
```

The draft returns a title quality score and a VeRO risk assessment alongside the listing itself, so problems surface before they become policy violations.

**An unpublished offer is invisible in Seller Hub.** eBay confirms Inventory-API listings "cannot be edited through Seller Hub," and there's no native staging area. So the preview this server returns *is* the review surface — which is why the tool descriptions instruct the model to present it in full and wait.

Photo upload uses the Commerce Media API. Note that the Trading API's `UploadSiteHostedPictures`, which most eBay tutorials still reference, is **decommissioned on 2026-09-30** — anything built on it is already dead code.

---

## Bulk intake

### Start from an unsorted camera roll

The realistic starting point is 400+ photos dumped in one folder. You don't have to sort them.

```
ebay_group_photos_by_capture_time    works out which photos belong to which sign
ebay_organize_photos_into_folders    creates the folders and moves the files
```

Photographing one sign produces a burst of closely-spaced shots; moving to the next leaves a gap. So within-sign gaps cluster small and between-sign gaps cluster large, and the boundary is where listings divide. The threshold is **detected from your actual shooting rhythm** rather than hardcoded — a fixed number would be wrong for anyone who shoots faster or slower.

Tested against a simulated 414-photo, 30-sign shoot with camera-roll filenames carrying no grouping hints: **all 30 groups identified exactly**, including three irregular signs that got 9, 9, and 18 shots instead of 14. Reads EXIF `DateTimeOriginal`, falls back to file mtime, reports a confidence level, and flags any group whose count is far from typical.

Files are moved, not copied. Re-running is safe — existing folders are skipped rather than merged.

### Or organize it yourself

One folder per sign, folder name is the SKU:

```
signs-to-list/
  PS-142/  01-front.jpg  02-back.jpg  03-grommet.jpg  _label.jpg
  PS-143/  ...
```

```
ebay_scan_listing_folder      group the folder, detect SKUs, flag every problem
ebay_preview_listing_photos   downsized photos returned as image content
   ↓ the model sees each sign and writes its listing
ebay_batch_upload_images      paced full-resolution upload to eBay
ebay_batch_create_drafts      many staged offers in one call
   ↓ one review sheet, one approval for the whole batch
ebay_batch_publish            publish only the approved subset
```

A flat folder with `PS-142_01.jpg` naming also works. Photographing a SKU tag is supported as a fallback and label photos are automatically excluded from buyer-facing images — but the folder name is the source of truth, because a misread SKU produces a listing that looks correct while being attached to the wrong physical item.

**The one step that can't be automated** is looking at each sign to decide what it is and how it grades. So previews are optimized hard: a 4.7 MB photo comes back as a 9 KB JPEG at 700 px, sharp enough to read graphics and judge gloss and chipping. EXIF rotation is honored so phone photos aren't sideways. That makes **ten listings per batch** comfortable.

The scanner catches, before anything touches eBay: duplicate SKUs, SKUs with illegal characters or over 50 chars, folders with only a label photo, thin photo sets, stray files sitting in the root that belong to no listing, and non-image junk. Photos are ordered so anything named `front` leads, since eBay uses the first image as the gallery thumbnail, and numeric sorting is natural so `2` precedes `10`.

### Review sheet

```bash
node scripts/make-review-sheet.mjs drafts.json batch-review.html
```

Turns the `ebay_batch_create_drafts` output into one page: every listing with its title score, VeRO risk, photo count and flags, plus checkboxes. High-VeRO and failed listings are unchecked by default. Copy the approved offer IDs and pass them to `ebay_batch_publish`.

---

## Install

Requires Node 18 or later.

```bash
npm install
npm run build
npm run setup -- --profile myshop   # writes ~/.ebay-seller-kit/profiles/myshop/.env
```

One **profile** per eBay account. If you already ran `python -m ebaykit myshop setup`, skip this — both tools read the same profile.

The wizard walks through the whole flow. Two things about it are worth knowing in advance:

**Your production keyset arrives disabled.** eBay requires you to resolve the Marketplace Account Deletion notification requirement before any production call works. Since this is a personal tool that doesn't store other eBay users' data, take the **opt-out** path — toggle "Not persisting eBay data" and write a one-line justification. That activates your key immediately. Most people lose an hour here not realizing this is the blocker.

**eBay won't accept `localhost` as an OAuth redirect.** It must be HTTPS, so the usual local-callback-server trick doesn't work. The wizard uses the reliable path instead: it prints a consent URL, you approve it in a browser, and you paste the `code` back from your address bar. That code expires in about five minutes, so don't wander off mid-flow. You only do this once — the resulting refresh token lasts 18 months.

Then add to Claude Desktop (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "ebay-myshop": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-server/dist/index.js"],
      "env": { "EBAY_PROFILE": "myshop" }
    }
  }
}
```

Restart Claude Desktop. For a second account add a second entry (`ebay-othershop`, `EBAY_PROFILE: othershop`). Each entry is a separate process that loads only its own profile, wipes any inherited `EBAY_*` variables first, and checks on its first call that the token really belongs to the seller recorded for that profile.

---

## Write safety

Three independent gates, because these tools modify a live storefront:

1. **`EBAY_ALLOW_WRITES` must be `true` in the profile's `.env`.** Defaults to `false`. This switch lives in a file only you can edit — the model cannot change it.
2. **Every write tool defaults to `dry_run: true`.** In that mode it reads the current state, computes the change, and returns the exact diff without contacting eBay.
3. **`EBAY_MAX_BULK_WRITES` caps batch size** at 25, which is also eBay's own per-call limit.

The intended flow is always: dry run → show the diff to a human → apply only after explicit approval.

One implementation detail that matters: eBay's `updateOffer` is a **complete replacement** of the offer object — their docs state that all fields are required "regardless of whether their values changed." A naive partial update silently wipes fields. Every write here does read-modify-write.

---

## What this cannot do

Three genuine walls. I'd rather name them than let you discover them later.

**Competitor sold prices.** eBay's Buy Marketplace Insights API is a Limited Release for approved partners and individual sellers are routinely denied. Terapeak has no API. The Finding and Shopping APIs were decommissioned in February 2025.

So `ebay_search_marketplace` returns **active listings only** — asking prices. The workaround is `ebay_import_terapeak_csv`: export from Seller Hub → Research, and the tool turns it into real sold statistics. Terapeak is free, covers three years, and uniquely shows the price actually accepted on Best Offers, which public sold search hides. It also strips reproductions from the comp set by default, because in this category their ~$115 cluster wrecks a median.

**Listing policy violations.** eBay **decommissioned the Sell Compliance API on 2026-03-30** with no replacement. There is no programmatic way to read which of your listings are non-compliant. Seller Hub → Seller Help and your eBay Messages, manually.

**VeRO, entirely.** There is no seller-side VeRO API. You cannot list takedowns filed against you, cannot appeal one programmatically, and cannot query rights-owner profiles. Notices arrive by email only. eBay states these removals "are not eBay's decision" and that it will honor one "even if the item is genuine." The appeal path is emailing the rights owner directly.

Since detection and appeal are both closed, prevention is the only lever — which is what `ebay_assess_vero_risk` does. It screens for the reproduction-plus-live-trademark combination that is the core trigger, for brands that publish participant profiles and enforce actively (Harley-Davidson, John Deere, Ford and GM are all relevant to petroliana, and Harley-Davidson's profile states outright that they no longer contact sellers before requesting a takedown), and for language rights owners explicitly reject as a defense — "inspired by," "tribute," and disclaimer boilerplate all fail.

Also UI-only, for completeness: blocking buyers, account-level buyer requirements, and feedback removal requests.

---

## Rate limits

Documented daily limits, per application:

| API | Calls/day |
|---|---|
| **Sell Analytics traffic report** | **100** |
| Buy Browse | 5,000 |
| Commerce Taxonomy | 5,000 |
| Sell Marketing (ads) | 10,000 |
| Sell Finances | 15,000 |
| Sell Fulfillment | 100,000 |
| Sell Inventory | 2,000,000 |

The traffic report is 20× to 20,000× tighter than everything else. `ebay_get_traffic_report` accepts up to 200 listing IDs per call for exactly this reason — never loop it per listing. If you outgrow 100 calls/day, apply for eBay's free Application Growth Check.

---

## The fee engine

This is the part that took the most care, because it's the part everyone gets wrong.

eBay charges the final value fee on the **total amount of the sale** — which their fee pages define as "the item price, any handling charges, any shipping costs collected from the buyer, **sales tax**, and any other applicable fees." Sales tax that eBay collects and remits, money you never touch, still inflates your fee base.

Implemented, verified against eBay's official 2026 help pages:

- Tiered FVF: 12.7% up to $2,500 then 2.35% (Basic Store or higher); 13.6% up to $7,500 then 2.35% (no store or Starter)
- Per-order fee: $0.30 at or under $10, $0.40 above
- Top Rated Plus: −10% on the FVF, not applied to the per-order fee
- Below Standard: +6 percentage points
- Very High item-not-as-described rate: +5 percentage points
- International: +1.65%, waived with eBay International Shipping
- Promoted Listings charged on the same total-sale base

The minimum-price solver bisects rather than doing algebra, so it stays correct when eBay moves a bracket. Insurance is recomputed per iteration because it scales with declared value — holding it fixed makes the solver miss the target by several dollars, which is a bug this project's test suite caught.

`ebay_reconcile_fee_model` pulls your real order earnings and compares them against the model order by order. Run it after connecting. If the model diverges consistently, it tells you which input is wrong.

---

## Testing

```bash
npm run build
node test-mcp.mjs
node test-v2.mjs
```

**test-mcp.mjs** — 34 assertions on the fee math (including eBay's own published worked example: an $800 item with $35 shipping and 7% tax on a Basic Store with Top Rated Plus produces a $893.45 fee base and a $102.12 final value fee), the tiered brackets, all four seller standards, the shipping decision tree, title scoring, write gating, auth error messaging, and input validation.

**test-v2.mjs** — 26 assertions on VeRO scoring (a Harley reproduction rates HIGH, a documented Sinclair original rates LOW), write gating across all eight new write tools, dry-run-by-default even with writes enabled, and the dry-run preview correctly flagging listings it could not read rather than showing a blank diff.

Both suites caught real bugs during development: the price solver was optimizing against a stale insurance figure and landing $6 under target, and a dry run was rendering unreadable listings as if they had empty titles.

---

## Design notes

**Why 20 tools instead of 300.** A tool list is a tax on every single request. The alternative approach — generate one tool per REST endpoint — produces a 52,000-token preamble and a namespace full of near-collisions (`ebay_get_ads` vs `ebay_get_ads_by_inventory_reference`) that the model must disambiguate from ~47-character descriptions. Every tool here maps to a decision a seller actually makes, and its description has room to explain when *not* to use it.

**Why no `ebay-api` dependency.** [hendt/ebay-api](https://github.com/hendt/ebay-api) is excellent and was the leading candidate, largely because it implements ED25519 digital signatures. But eBay's own documentation states signatures are required only "when the call is made for EU- or UK-domiciled sellers." For a US seller they're unnecessary, which removes the main argument for the dependency. Plain `fetch` against endpoints verified from eBay's OpenAPI specs is fewer moving parts and no exposure to breaking changes in a library that went 9.5.2 → 10.0.0 mid-project. If you ever register in the EU or UK, switch to `ebay-api` — don't hand-roll signatures.

**Host and filter quirks handled for you.** The Finances API is served from `apiz.ebay.com`, not `api.ebay.com`, and requires the `sell.finances.earnings.read` scope separately from `sell.finances`. Filter concatenation differs by API: Finances repeats `&filter=`, while Fulfillment, Browse, and Analytics use one comma-joined parameter. All four of these are silent-failure traps.

---

## Layout

```
src/
├── index.ts              stdio entry point, server instructions
├── setup.ts              interactive OAuth wizard
├── constants.ts          hosts, scopes, rate limits
├── schemas.ts            shared Zod fragments
├── types.ts              API payload types
├── services/
│   ├── auth.ts           token cache, refresh, code exchange
│   ├── client.ts         one HTTP client, error translation
│   └── format.ts         money/date rendering, pagination, truncation
├── domain/
│   ├── fees.ts           2026 fee engine, price solver, shipping assessment
│   └── title.ts          porcelain-sign title scoring
└── tools/
    ├── pricing.ts        local math, no credentials needed
    ├── listings.ts       Browse + Inventory views
    ├── finances.ts       true per-order net, ledger, reconciliation
    ├── performance.ts    traffic, standards, orders, ads
    ├── research.ts       competitor search, category aspects
    └── writes.ts         gated price revisions
```

---

## Sources

Fees: [selling fees](https://www.ebay.com/help/selling/fees-credits-invoices/selling-fees?id=4822) · [store selling fees](https://www.ebay.com/help/selling/fees-credits-invoices/store-selling-fees?id=4809) · [seller standards](https://www.ebay.com/help/policies/selling-policies/seller-standards-policy?id=4347)

API: [developer program signup](https://developer.ebay.com/api-docs/static/gs_join-the-ebay-developers-program.html) · [marketplace account deletion](https://developer.ebay.com/marketplace-account-deletion) · [OAuth tokens](https://developer.ebay.com/api-docs/static/oauth-tokens.html) · [call limits](https://developer.ebay.com/develop/get-started/api-call-limits) · [digital signatures](https://developer.ebay.com/develop/guides/digital-signatures-for-apis) · [Finances](https://developer.ebay.com/api-docs/sell/finances/overview.html) · [Analytics](https://developer.ebay.com/api-docs/sell/analytics/overview.html) · [Browse](https://developer.ebay.com/api-docs/buy/browse/overview.html) · [Taxonomy](https://developer.ebay.com/api-docs/commerce/taxonomy/overview.html)

## License

MIT
