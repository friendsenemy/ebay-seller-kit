# eBay API notes - behaviour that is easy to get wrong

## Auth
- User access tokens last about 2 hours; refresh tokens about 18 months. The kit
  caches access tokens in the profile's `cache/` folder.
- Refresh requests must ask for the same scopes (or fewer) that the owner
  approved. Asking for one more scope fails with `invalid_scope`.
- `invalid_grant` means the refresh token is dead (expired, revoked, or the Cert
  ID was reset). Run setup again for that profile.
- Trading API calls take the OAuth token in `X-EBAY-API-IAF-TOKEN`. Do not send
  `RequesterCredentials`.

## Trading API
- **Daily call limit.** Error 518 means the app's calls for the day are used up.
  A full-store sweep of GetItem is one call per listing - budget for it.
- **ReviseFixedPriceItem replaces the whole ItemSpecifics set.** Always GetItem
  first and send the complete merged set, or every specific you left out is
  deleted. Description, photos and policies are left alone by a revise.
- GetItem returns item specifics only with `<IncludeItemSpecifics>true</IncludeItemSpecifics>`.
- GetMyeBaySelling does not return the store category; GetItem does.
- Auctions are revised with `ReviseItem`; fixed price with
  `ReviseFixedPriceItem`. The wrong one says "Unsupported ListingType".
- Changing a listing's category also needs a `ConditionID` valid in the new
  category, and drops specifics the new category does not have.
- Error 10007 "System error" is temporary - retry once (the kit does).
- A revise can return `Warning` and quietly ignore a price change. Read prices
  back.
- While a markdown sale is running, GetItem's price fields show the SALE price,
  not the list price.
- `ConditionDescription` is plain text, 1000 characters, not allowed on new items.
- `UploadSiteHostedPictures` is retired. Photos go through the Media API
  (`/commerce/media/v1_beta/image/create_image_from_file`).
- Relisting restores the listing as it was when it ended (old price, old
  specifics, default store category) - fix those right after.

## Marketing API
- Markdown sales: listing ids sit in
  `selectedInventoryDiscounts[0].inventoryCriterion.listingIds`. PUT needs a
  `description` (max 50 characters) even though GET does not return it.
- Raising an item's price while it is in a running sale can remove it from the
  sale, or be blocked if the sale blocks price increases.
- Sale events run at most 45 days and must be relaunched.
- Promoted Listings only promote what you add to a campaign, unless the campaign
  is rule-based.

## Analytics and Browse
- The traffic report allows very few calls per day. Batch listing ids into one
  call. Metric names come in the response header and match `metricValues` by
  position.
- To see what a buyer in another country pays, call Buy Browse item with
  `X-EBAY-C-ENDUSERCTX: contextualLocation=country%3DGB` (or another code).
- Sold prices are not available through the public APIs. Use Terapeak in Seller
  Hub for sold comps; never present asking prices as sold prices.

## Messages
- Keep buyer messages on eBay. Do not include phone numbers, email addresses or
  outside website links - eBay treats that as offering to trade off-platform.
  The kit's bots refuse text that contains them.
