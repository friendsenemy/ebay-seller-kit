# Listing playbook

Works for any item type. The active profile's `store.json` supplies the
account's own prices, categories, policies, wording and house rules; nothing in
this file overrides them.

## 1. Group the photos

Sellers usually shoot each item as a burst, then pause to set up the next one.

- Remove duplicate copies first (files like `photo - Copy.jpg`).
- If the photo count divides evenly by the number of items, split by count and
  check each split starts after a long pause. Otherwise split on the long gaps
  in capture time (a gap of 15+ seconds is a good first guess) and break up any
  group that is far bigger than the rest at its widest internal gap.
- **Check by eye.** Make a contact sheet of the first frame of every group and
  look at it. If the owner shoots a label card first (a storage number, a bin),
  every group must start with one - if not, the split is wrong.
- If the first frame is a label card, it is the SKU and is not uploaded.

## 2. Identify each item

Make a contact sheet of one clear frame per item and read it. Items shot
sideways need rotating. Zoom into small print (dates, makers' marks, model
numbers) - it is where the facts are. Record only what is visible: maker or
brand, model, date if actually marked, colour, size if measured or shown,
damage.

## 3. Write the batch

`profiles/<profile>/work/<batch>/batch.json`, one entry per item:

- **Title**: 80 characters or fewer. Lead with the words buyers search for:
  brand, item type, key feature, size, era if known.
- **Price**: what the buyer pays. If the store runs a markdown sale, set
  `listing.markdown` in `store.json`; the kit lists at price + markdown so the
  sale brings it back to your price.
- **Category**: use the category the store normally uses for that kind of item.
  If unsure, the MCP tool `ebay_suggest_category` or the Taxonomy API can
  suggest one. Required item specifics differ by category - the MCP tool
  `ebay_get_category_aspects` lists them.
- **Item specifics**: fill everything you can support from the photos.
- **Condition**: two fields. The description's CONDITION section, and the short
  `condition_description` that eBay shows right under "Condition" near the top
  of the page. Fill both (the store default covers the second if it is set).
  eBay rejects a condition note on brand-new items.
- **Weight**: set it if the shipping policy uses calculated postage.

## 4. Verify, review, publish

1. `python -m ebaykit <profile> listings --sku <sku>` for each new SKU. If an
   old listing already uses it, ask the owner what to do.
2. `python -m ebaykit <profile> verify <batch>` - fix every error and run again
   until it is clean. Photo uploads are cached, so retries cost nothing.
3. Show the owner the batch: titles, prices, categories, photo counts.
4. After approval: `python -m ebaykit <profile> publish <batch>`.
5. `python -m ebaykit <profile> readback <ids...>` and check category, photo
   count, specifics count and the condition note on every item.
6. Markdown sale: `sale-add <ids...>`. New listings are usually refused for about
   two hours (errorId 38227) while eBay indexes them; try again later. A listing
   that still refuses may have sold - check it before calling it a failure.

## 5. Report

Give the owner real numbers from the readback: how many are live, their item
IDs, anything that failed and why. Do not report a step as done unless the
readback shows it.
