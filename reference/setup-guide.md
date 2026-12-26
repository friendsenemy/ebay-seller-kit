# Setup guide - one eBay account

Do this once per eBay account. Give each account its own short profile name
(lowercase, e.g. `myshop`). Everything for that account stays in
`~/.ebay-seller-kit/profiles/myshop/`.

You type every secret into your own terminal window. Never paste them into a
chat.

## 1. Install

- Python 3.9 or newer (python.org). Optional, for faster photo uploads:
  `pip install pillow`
- Optional MCP server: Node 18 or newer (nodejs.org)
- Download this kit and unzip it anywhere.

## 2. Get your own eBay developer keys

1. Go to developer.ebay.com and click **Register**. Use your own details.
2. After you sign in, open **Hi <name> -> Application Keys**.
3. Under **Production**, click **Create a keyset**. Give it any name.
4. eBay shows a notice about **Marketplace Account Deletion**. Choose the option
   saying you do **not** persist eBay data, and write one line, for example:
   "Personal tool for my own store; no eBay user data is stored." The keyset
   switches on.
5. Note your **App ID (Client ID)**. The **Cert ID (Client Secret)** stays
   hidden until setup asks for it.

## 3. Make a RuName (redirect name)

1. On the Application Keys page, click **User Tokens** next to the Production
   App ID.
2. Choose **Get a Token from eBay via Your Application**, then
   **Add eBay Redirect URL**.
3. Fill the form (any HTTPS address you like works for the accepted and declined
   URLs, such as your shop page) and save.
4. Copy the **RuName** shown - it looks like `Your_Name-YourApp-PRD-abcdef`.

## 4. Run setup

Open a terminal in the kit's `scripts` folder:

```
python -m ebaykit myshop setup
```

1. Enter the App ID.
2. Enter the Cert ID. It does not show as you type - that is normal.
3. Enter the RuName and press Enter for the marketplace (EBAY_US).
4. Open the link it prints, sign in to the **seller account this profile is
   for**, and click **Agree**.
5. Copy the whole address from the browser's address bar and paste it into the
   terminal. Do this within 5 minutes.
6. Setup prints the seller it linked to. Check it is the right account.

## 5. Fill in your store settings

Open `~/.ebay-seller-kit/profiles/myshop/store.json` and fill in your location,
business policy IDs (Seller Hub -> Account -> Business policies; the number is in
each policy's address), wording and house rules.

## 6. Allow changes when ready

Setup leaves the profile read-only. When you want Claude to be able to create or
change listings, open `profiles/myshop/.env` and change
`EBAY_ALLOW_WRITES=false` to `EBAY_ALLOW_WRITES=true`.

## 7. Optional - connect the MCP server

```
cd mcp-server
npm install
npm run build
```

Then in Claude Desktop: **Settings -> Developer -> Edit Config**, and add inside
`"mcpServers"` (setup prints this for you):

```json
"ebay-myshop": {
  "command": "node",
  "args": ["C:/path/to/ebay-seller-kit/mcp-server/dist/index.js"],
  "env": { "EBAY_PROFILE": "myshop" }
}
```

Restart Claude Desktop.

## A second account

Repeat steps 2-7 with a new profile name. The two never share keys, tokens,
settings, caches or results.

## If something leaks - the kill switch

developer.ebay.com -> Application Keys -> **reset the Cert ID**. Every token made
with the old one stops working at once. Then run setup again.
