# eBay Seller Kit

A Claude skill plus a small toolkit for running **your own** eBay store with
Claude: list items from photos, verify and publish them, check listings, add
items to a markdown sale, and handle routine buyer care.

It uses eBay's official developer APIs with keys **you** create. It never signs
in to eBay's website and never sees your password.

## Every account is kept separate

Each eBay account gets its own **profile**:

```
~/.ebay-seller-kit/profiles/<profile>/
    .env         your keys for this account only (private to your user)
    store.json   your prices, policies, wording and house rules
    cache/  work/  logs/
```

- There is no default profile and no command that lists profiles. You always
  name the one you mean.
- Keys load into the running program only. Leftover `EBAY_*` settings from your
  system are ignored, so one account's values cannot reach another.
- Before the first call (MCP server) or the first change (Python), the kit asks
  eBay which seller the token belongs to. If it is not the seller recorded for
  that profile, it stops.
- The skill tells Claude never to mention, compare or reuse anything from
  another profile, account or past chat.
- This kit ships with **no** account data of any kind.

## What is inside

| Folder | Purpose |
|---|---|
| `SKILL.md` | The Claude skill |
| `reference/` | Setup guide, listing playbook, eBay API notes |
| `scripts/ebaykit/` | Python command line - `python -m ebaykit <profile> <command>` |
| `mcp-server/` | Optional MCP server (43 tools) - one entry per profile in your Claude config |
| `templates/` | `store.example.json`, `batch.example.json` |

## Quick start

1. Get your own eBay developer keys and a RuName - see
   [`reference/setup-guide.md`](reference/setup-guide.md).
2. In a terminal, in the `scripts` folder:
   `python -m ebaykit myshop setup`
3. Fill in `~/.ebay-seller-kit/profiles/myshop/store.json`.
4. Add the skill to Claude (upload the kit as a skill, or copy the folder into
   your skills folder), then ask: *"Use my eBay seller kit, profile myshop -
   what's live in my store?"*

Writes are off until you set `EBAY_ALLOW_WRITES=true` in that profile's `.env`.

## Rules of use

- Use it only for eBay accounts you own or are authorized to manage, and within
  eBay's User Agreement and API License Agreement. Do not use it to work around
  a suspension or restriction on any account.
- Never share your `.env`, Cert ID or refresh token, and never paste them into a
  chat. If one leaks, reset the Cert ID on developer.ebay.com and run setup
  again.
- Each person who uses the kit creates their own developer keys.

## License

MIT - see `LICENSE`. Not affiliated with or endorsed by eBay Inc.
