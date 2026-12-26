"""Add listings to this profile's markdown sale (item_price_markdown promotion).

Brand-new listings are usually refused for ~2 hours with errorId 38227
"The listing ID is invalid" while eBay indexes them. That is normal: retry later.

Body-shape gotchas learned the hard way:
  * listing ids live in selectedInventoryDiscounts[0].inventoryCriterion.listingIds
    (a top-level discountRules shape returns HTTP 500)
  * description is required on PUT even though GET never returns it; max 50 chars
  * send promotionStatus RUNNING and leave promotionId out of the body
"""
import json


def add_to_sale(client, item_ids: list) -> dict:
    store = client.profile.store()
    pid = store.get("markdown_sale", {}).get("promotion_id", "")
    if not pid:
        raise ValueError("Set markdown_sale.promotion_id in this profile's store.json first.")
    if "@" not in pid:
        pid = f"{pid}@{client.marketplace}"
    base = "/sell/marketing/v1/item_price_markdown/" + pid
    code, p = client.rest("GET", base)
    if code != 200:
        return {"ok": False, "step": "GET", "code": code, "detail": json.dumps(p)[:500]}
    sid = p["selectedInventoryDiscounts"][0]
    crit = sid.setdefault("inventoryCriterion", {})
    if crit.get("inventoryCriterionType") == "INVENTORY_ANY":
        return {"ok": True, "note": "This sale already covers all inventory - nothing to add."}
    cur = list(crit.get("listingIds") or [])
    before = len(cur)
    cur += [i for i in item_ids if i not in cur]
    crit["listingIds"] = cur
    body = {k: v for k, v in {
        "name": p["name"], "promotionImageUrl": p.get("promotionImageUrl"),
        "description": (p.get("description") or p["name"])[:50],
        "marketplaceId": p["marketplaceId"], "startDate": p.get("startDate"),
        "endDate": p.get("endDate"), "promotionStatus": "RUNNING",
        "applyFreeShipping": p.get("applyFreeShipping"),
        "blockPriceIncreaseInItemRevision": p.get("blockPriceIncreaseInItemRevision"),
        "autoSelectFutureInventory": p.get("autoSelectFutureInventory"),
        "selectedInventoryDiscounts": [sid]}.items() if v is not None}
    code, out = client.rest("PUT", base, body)
    _, p2 = client.rest("GET", base)
    now = p2.get("selectedInventoryDiscounts", [{}])[0].get("inventoryCriterion", {}).get("listingIds") or []
    missing = [i for i in item_ids if i not in now]
    return {"ok": not missing, "put_code": code, "before": before, "after": len(now),
            "missing": missing, "detail": "" if code in (200, 204) else json.dumps(out)[:500]}
