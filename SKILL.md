---
name: ebay-seller-kit
description: Run one eBay seller account through eBay's official API with its own private profile - list items from photos, verify and publish, check listings, sales, markdowns and buyer messages. Use for any eBay store work done with this kit.
---

# eBay Seller Kit

This kit connects Claude to **one eBay seller account at a time** through eBay's
official developer APIs, using keys the account owner created on
developer.ebay.com. It never signs in to eBay's website and never handles a
password.

Kit folder layout (the folder this SKILL.md sits in):

- `scripts/ebaykit/` - Python command line (`python -m ebaykit <profile> <command>`)
- `mcp-server/` - optional MCP server, one entry per profile in the Claude config
- `templates/` - `store.example.json`, `batch.example.json`
- `reference/` - `setup-guide.md`, `listing-playbook.md`, `api-notes.md`

## Rule zero: one account, nothing shared

Every eBay account is a **profile** with its own private folder:
`~/.ebay-seller-kit/profiles/<profile>/` (`.env`, `store.json`, `cache/`, `work/`, `logs/`).

1. **Find out the profile name before anything else.** If the user has not said
   it, ask for it. Do not list, search or open the `profiles` folder to find it,
   and never guess.
2. **Never mention any other profile, account, store, seller name, listing,
   price, buyer or result** - not from another profile's folder, not from
   earlier chats, not from memory, not as an example or a comparison. If you
   know something about another account, act as if you do not.
3. **Only touch the active profile's folder.** Read and write inside
   `profiles/<profile>/` and the kit folder only. Do not copy files, IDs,
   wording or settings from one profile to another, even if the user owns both.
4. **One profile per task.** If the user switches accounts, finish or stop the
   current work, then start fresh with the new profile name. Do not carry
   batches, item IDs or notes across.
5. If a command says the token belongs to a different seller than the profile
   expects, **stop**. Tell the user that profile needs setup again. Do not try
   another profile's credentials.

## Rule one: secrets stay with the owner

- Never ask for, accept, repeat or store an App ID secret (Cert ID), refresh
  token or password in chat. If the user pastes one, tell them to rotate it
  (developer.ebay.com -> Application Keys -> reset Cert ID) and run setup again.
- The owner runs setup **themselves** in a terminal:
  `python -m ebaykit <profile> setup`. Walk them through it with
  `reference/setup-guide.md`, one step at a time.
- Never copy a profile's `.env` anywhere - not into a chat, a cloud workspace, a
  repository, or another profile.
- Run the kit on the computer where the profile lives (in Cowork, use the
  linked computer's shell). Credentials never leave that machine.
- Only use the kit on an account the user owns or is authorized to manage, and
  within eBay's User Agreement and API License Agreement. Do not use it to run
  an account for someone whose own account is suspended or restricted, or to
  get around any eBay restriction.

## Start of every task

```
cd <kit folder>/scripts
python -m ebaykit <profile> whoami        # confirms the linked seller
```

Then read `profiles/<profile>/store.json` and follow its `house_rules`, prices,
policies and wording. Those are the owner's standing instructions for this
account. If a setting you need is blank, ask the user for it once rather than
inventing a value.

Writes are blocked until `EBAY_ALLOW_WRITES=true` is set in that profile's
`.env`. That switch belongs to the owner - tell them where it is, do not flip it
without being asked.

## Commands

| Command | What it does |
|---|---|
| `whoami` | Seller ID, site and feedback for the profile |
| `listings [--sku X ...]` | Active listings (saved to `work/active.json`), or only those SKUs |
| `verify <batch> [--only k1,k2]` | Sends the batch to eBay's Verify call. Creates nothing, shows fees and errors |
| `publish <batch> [--only k1,k2]` | Creates the listings. Skips any already published from that batch |
| `readback <item_id> ...` | What eBay actually stored: category, photos, specifics, condition note |
| `sale-add <item_id> ...` | Adds listings to the markdown sale in `store.json` |
| `bots [--apply]` | Thank-you messages, replies to positive feedback, list of unanswered questions |
| `calls` | API calls used today (eBay caps calls per day) |

## Listing items from photos

Follow `reference/listing-playbook.md`. In short:

1. Group the photos into items and **look at them** - you cannot write a
   listing for something you have not seen.
2. Write `profiles/<profile>/work/<batch>/batch.json` (format in
   `templates/batch.example.json`): title of 80 characters or fewer, the item's
   real details, category, item specifics, photos, weight, SKU.
3. Check for SKU collisions with `listings --sku`.
4. `verify <batch>` and fix every error until it is clean.
5. Show the user a short review (titles, prices, categories, photo counts).
   Publish only when they have approved this batch, or have told you in this
   conversation to publish without asking.
6. `publish <batch>`, then `readback` every new item ID and report the real
   counts, not assumptions.
7. If the profile runs a markdown sale, `sale-add` the new IDs. Brand-new
   listings are usually refused for about two hours (errorId 38227); that is
   normal - try again later.

## Changing live listings

Revising, ending, relisting or repricing live listings changes a real store.
Before doing it, say exactly which listings and what will change, and get a
clear yes unless the user already gave that instruction for those listings.
Read each listing first and send the complete set of item specifics on revise
(a revise **replaces** the whole set). Read back afterwards.

## Using the MCP server instead

If the user added an `ebay-<profile>` server to their Claude config, its tools
work on that profile only. Check the server name matches the profile the user
named before using any of its tools. If several `ebay-*` servers are connected,
use only the one for the active profile and never mention the others.

## Honesty in listings

Describe only what the photos and the owner show. Do not claim authenticity,
age, rarity or condition that is not visible or stated by the owner. Note damage
plainly. If an item could carry someone else's trademark or character, flag it
to the owner before publishing.

See `reference/api-notes.md` for eBay API behaviour that is easy to get wrong.
