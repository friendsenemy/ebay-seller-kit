"""Build, verify, publish and read back fixed-price listings for ONE profile.

A batch is a folder inside the profile:  work/<batch>/batch.json
Results are written beside it. Nothing is ever read from or written to another
profile's folder.

batch.json:
{
  "listings": [
    {
      "key": "1",                       # your own label for the item
      "sku": "A-101",                    # Custom label - where you store it
      "title": "...",                    # <= 80 characters
      "price": 49.99,                    # what the buyer should PAY
      "category_id": "12345",
      "secondary_category_id": "",       # optional
      "store_category_id": "",           # optional
      "condition_id": 3000,              # optional, else store default
      "condition_description": "",       # optional, else store default
      "lead": "2-3 sentences about the item",
      "details": ["Marked: ...", "Size: ..."],
      "specifics": {"Brand": ["Acme"], "Color": ["Red"]},
      "photos": ["C:/path/photo1.jpg", "..."],
      "weight": {"lbs": 1, "oz": 8},     # optional
      "quantity": 1
    }
  ]
}
"""
import html
import json
import re
import time
from pathlib import Path

from .client import ack, errors, tag, xe
from .photos import PhotoCache


def esc(t) -> str:
    return html.escape(str(t), quote=False)


# ---- content -----------------------------------------------------------------
def description_html(item: dict, store: dict) -> str:
    if item.get("description_html"):
        return item["description_html"]
    d = store.get("description", {})
    h3 = '<h3 style="margin:22px 0 8px;font-size:15px;font-weight:700;letter-spacing:.06em">'
    p = '<p style="margin:0 0 12px">'
    out = ['<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;'
           'line-height:1.55;max-width:900px">']
    out.append(f'{h3}{esc(d.get("about_heading", "ABOUT THIS ITEM"))}</h3>')
    if item.get("lead"):
        out.append(f"{p}{esc(item['lead'])}</p>")
    for line in item.get("details", []):
        out.append(f"{p}{esc(line)}</p>")
    cond = condition_text(item, store)
    if cond:
        out.append(f'{h3}CONDITION</h3>{p}{esc(cond)}</p>')
    for sec in d.get("sections", []):
        out.append(f'{h3}{esc(sec.get("heading", ""))}</h3>')
        if sec.get("bullets"):
            out.append('<ul style="margin:0 0 12px 20px;padding:0">')
            out += [f'<li style="margin:0 0 5px">{esc(b)}</li>' for b in sec["bullets"]]
            out.append("</ul>")
        if sec.get("text"):
            out.append(f"{p}{esc(sec['text'])}</p>")
    if d.get("closing"):
        out.append(f"{p}{esc(d['closing'])}</p>")
    out.append("</div>")
    return "".join(out)


def condition_text(item: dict, store: dict) -> str:
    return (item.get("condition_description") or store.get("condition_text_default") or "").strip()


def specifics_xml(spec: dict) -> str:
    x = ""
    for name, vals in spec.items():
        vals = vals if isinstance(vals, list) else [vals]
        vals = [v for v in vals if str(v).strip()]
        if not vals:
            continue
        x += "<NameValueList><Name>" + esc(name) + "</Name>"
        x += "".join("<Value>" + esc(v) + "</Value>" for v in vals) + "</NameValueList>"
    return f"<ItemSpecifics>{x}</ItemSpecifics>" if x else ""


def lint(item: dict, store: dict) -> list:
    """Problems that should stop a listing before it reaches eBay."""
    probs = []
    lim = store.get("listing", {}).get("title_max", 80)
    if len(item.get("title", "")) > lim:
        probs.append(f"title is {len(item['title'])} chars (max {lim})")
    for f in ("sku", "title", "price", "category_id", "photos"):
        if not item.get(f):
            probs.append(f"missing {f}")
    text = " ".join([item.get("title", ""), description_html(item, store), condition_text(item, store)])
    for phrase in store.get("banned_phrases", []):
        if phrase and phrase.lower() in text.lower():
            probs.append(f'contains banned phrase "{phrase}"')
    if len(condition_text(item, store)) > 1000:
        probs.append("condition description is over 1000 characters")
    return probs


def item_xml(item: dict, store: dict, urls: list) -> str:
    L = store.get("listing", {})
    loc = store.get("location", {})
    pol = store.get("policies", {})
    cur = store.get("currency", "USD")
    start = round(float(item["price"]) + float(L.get("markdown", 0) or 0), 2)
    cond_id = int(item.get("condition_id") or L.get("condition_id_default", 3000))
    cond = condition_text(item, store)
    parts = [
        "<Item>",
        f"<Title>{esc(item['title'])}</Title>",
        f"<Description><![CDATA[{description_html(item, store)}]]></Description>",
        f"<SKU>{esc(item['sku'])}</SKU>",
        f"<PrimaryCategory><CategoryID>{esc(item['category_id'])}</CategoryID></PrimaryCategory>",
    ]
    if item.get("secondary_category_id"):
        parts.append(f"<SecondaryCategory><CategoryID>{esc(item['secondary_category_id'])}"
                     "</CategoryID></SecondaryCategory>")
    parts += [
        f'<StartPrice currencyID="{cur}">{start:.2f}</StartPrice>',
        f"<ConditionID>{cond_id}</ConditionID>",
    ]
    # eBay refuses ConditionDescription on brand-new items.
    if cond and cond_id not in (1000, 1500):
        parts.append(f"<ConditionDescription>{esc(cond)}</ConditionDescription>")
    parts += [
        f"<Country>{esc(loc.get('country', 'US'))}</Country><Currency>{cur}</Currency>",
        f"<Location>{esc(loc.get('city_state', ''))}</Location>",
        f"<PostalCode>{esc(loc.get('postal_code', ''))}</PostalCode>",
        f"<DispatchTimeMax>{int(store.get('dispatch_days', 2))}</DispatchTimeMax>",
        f"<ListingDuration>{L.get('duration', 'GTC')}</ListingDuration>",
        "<ListingType>FixedPriceItem</ListingType>",
        f"<Quantity>{int(item.get('quantity', 1))}</Quantity>",
    ]
    if L.get("best_offer", False):
        parts.append("<BestOfferDetails><BestOfferEnabled>true</BestOfferEnabled></BestOfferDetails>")
    parts.append("<PictureDetails>" + "".join(f"<PictureURL>{esc(u)}</PictureURL>" for u in urls)
                 + "</PictureDetails>")
    w = item.get("weight")
    if w:
        parts.append("<ShippingPackageDetails>"
                     f'<WeightMajor unit="lbs">{int(w.get("lbs", 0))}</WeightMajor>'
                     f'<WeightMinor unit="oz">{int(w.get("oz", 0))}</WeightMinor>'
                     "</ShippingPackageDetails>")
    parts.append(specifics_xml(item.get("specifics", {})))
    if any(pol.get(k) for k in ("payment_profile_id", "shipping_profile_id", "return_profile_id")):
        parts.append("<SellerProfiles>")
        if pol.get("payment_profile_id"):
            parts.append(f"<SellerPaymentProfile><PaymentProfileID>{pol['payment_profile_id']}"
                         "</PaymentProfileID></SellerPaymentProfile>")
        if pol.get("return_profile_id"):
            parts.append(f"<SellerReturnProfile><ReturnProfileID>{pol['return_profile_id']}"
                         "</ReturnProfileID></SellerReturnProfile>")
        if pol.get("shipping_profile_id"):
            parts.append(f"<SellerShippingProfile><ShippingProfileID>{pol['shipping_profile_id']}"
                         "</ShippingProfileID></SellerShippingProfile>")
        parts.append("</SellerProfiles>")
    if item.get("store_category_id"):
        parts.append(f"<Storefront><StoreCategoryID>{esc(item['store_category_id'])}"
                     "</StoreCategoryID></Storefront>")
    parts.append("</Item>")
    return "".join(parts)


# ---- batch runner -----------------------------------------------------------
def batch_dir(profile, name: str) -> Path:
    if not re.match(r"^[A-Za-z0-9_.-]{1,60}$", name):
        raise ValueError("Batch names use letters, digits, . _ - only.")
    d = profile.path_in("work", name)
    d.mkdir(parents=True, exist_ok=True)
    return d


def load_batch(profile, name: str) -> tuple:
    d = batch_dir(profile, name)
    f = d / "batch.json"
    if not f.exists():
        raise FileNotFoundError(f"No batch.json in {d}")
    return d, json.loads(f.read_text(encoding="utf-8"))["listings"]


def run_batch(client, name: str, apply: bool, only=None) -> list:
    profile = client.profile
    store = profile.store()
    d, items = load_batch(profile, name)
    if only:
        items = [i for i in items if str(i.get("key")) in only]
    result_path = d / ("published.json" if apply else "verified.json")
    results = []
    if apply and result_path.exists():
        results = [r for r in json.loads(result_path.read_text()) if r.get("item_id")]
    done = {r["key"] for r in results}
    cache = PhotoCache(d)
    max_px = store.get("listing", {}).get("resize_px", 1600)
    call = "AddFixedPriceItem" if apply else "VerifyAddFixedPriceItem"
    for it in items:
        key = str(it.get("key", it.get("sku")))
        if key in done:
            continue
        probs = lint(it, store)
        if probs:
            print(f"[{key}] BLOCKED: {'; '.join(probs)}", flush=True)
            results.append({"key": key, "sku": it.get("sku"), "ack": "Blocked", "errors": probs})
            continue
        print(f"[{key}] {it['title']}", flush=True)
        urls = cache.urls_for(client, it["photos"][: store.get("listing", {}).get("photo_max", 24)],
                              max_px)
        out = client.trading(call, item_xml(it, store, urls), timeout=240)
        rec = {"key": key, "sku": it["sku"], "ack": ack(out), "photos": len(urls),
               "item_id": tag(out, "ItemID") or None, "errors": errors(out),
               "fees": tag(out, "Fee")}
        if apply and rec["item_id"]:
            rec["promoted"] = promote(client, store, rec["item_id"])
        print(f"    {rec['ack']} {rec['item_id'] or ''} {rec['errors'][:2]}", flush=True)
        results.append(rec)
        result_path.write_text(json.dumps(results, indent=1))
    bad = [r for r in results if r["ack"] in ("Failure", "Blocked")]
    print(f"\n{len(results) - len(bad)}/{len(results)} clean"
          + (f"; problems: {[b['key'] for b in bad]}" if bad else ""))
    return results


def promote(client, store: dict, item_id: str):
    pl = store.get("promoted_listings", {})
    if not pl.get("campaign_id"):
        return None
    code, body = client.rest("POST", f"/sell/marketing/v1/ad_campaign/{pl['campaign_id']}/ad",
                             {"listingId": str(item_id),
                              "bidPercentage": str(pl.get("ad_rate_percent", "2.0"))})
    return code in (200, 201)


def readback(client, item_ids: list) -> list:
    """Confirm what eBay actually stored. GetItem omits item specifics unless asked."""
    store = client.profile.store()
    rows = []
    for iid in item_ids:
        x = client.trading("GetItem", f"<ItemID>{xe(iid)}</ItemID><DetailLevel>ReturnAll</DetailLevel>"
                           "<IncludeItemSpecifics>true</IncludeItemSpecifics>")
        title = tag(x, "Title")
        cond = tag(x, "ConditionDescription")
        body = (tag(x, "Description") + " " + cond + " " + title).lower()
        rows.append({
            "item_id": iid, "status": tag(x, "ListingStatus"), "title": title,
            "sku": tag(x, "SKU"), "category": re.findall(r"<CategoryID>(\d+)</CategoryID>", x)[:2],
            "photos": len(re.findall(r"<PictureURL>", x)),
            "specifics": len(re.findall(r"<NameValueList>", x)),
            "condition_description": bool(cond),
            "banned_found": [p for p in store.get("banned_phrases", []) if p and p.lower() in body],
        })
        time.sleep(0.2)
    return rows


def active_listings(client) -> list:
    out, page = [], 1
    while True:
        x = client.trading("GetMyeBaySelling",
                           "<ActiveList><Include>true</Include><Pagination><EntriesPerPage>200"
                           f"</EntriesPerPage><PageNumber>{page}</PageNumber></Pagination></ActiveList>",
                           timeout=180)
        for it in re.findall(r"<Item>(.*?)</Item>", x, re.S):
            out.append({"item_id": tag(it, "ItemID"), "sku": tag(it, "SKU"), "title": tag(it, "Title"),
                        "price": tag(it, "CurrentPrice"), "type": tag(it, "ListingType"),
                        "watchers": tag(it, "WatchCount", "0"), "qty": tag(it, "QuantityAvailable")})
        pages = int(tag(x, "TotalNumberOfPages", "1") or 1)
        if page >= pages:
            break
        page += 1
    return out
