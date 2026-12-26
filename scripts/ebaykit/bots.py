"""Optional buyer-care helpers for ONE profile. Dry run unless apply=True.

  thanks     - one thank-you message per order (eBay messaging only), with a
               per-buyer cooldown so repeat buyers are not spammed
  feedback   - public reply to positive feedback that has no reply yet;
               neutral and negative feedback are never auto-answered
  questions  - lists unanswered buyer questions; never auto-replies

All wording comes from this profile's store.json. State lives in this
profile's work/bots folder.

Messages stay on eBay: never put a phone number, email address or outside
website in them - eBay treats that as offering to trade off-platform.
"""
import datetime as dt
import json
import random
import re
import time

from .client import ack, errors, tag, xe

OFF_PLATFORM = re.compile(r"(https?://|www\.|@[a-z0-9-]+\.[a-z]{2,}|\(\d{3}\)|\d{3}[-. ]\d{3}[-. ]\d{4})", re.I)


def _state(profile):
    p = profile.path_in("work", "bots", "state.json")
    p.parent.mkdir(parents=True, exist_ok=True)
    try:
        return p, json.loads(p.read_text())
    except Exception:
        return p, {"orders": [], "buyers": {}}


def _check_text(t: str) -> None:
    if OFF_PLATFORM.search(t):
        raise ValueError("Bot text contains a link, email address or phone number. eBay does not "
                         "allow off-platform contact details in member messages - remove it.")


def recent_orders(client, days: int) -> list:
    end = dt.datetime.utcnow()
    start = end - dt.timedelta(days=days)
    out, page = [], 1
    while True:
        x = client.trading("GetOrders",
                           f"<CreateTimeFrom>{start:%Y-%m-%dT%H:%M:%S}.000Z</CreateTimeFrom>"
                           f"<CreateTimeTo>{end:%Y-%m-%dT%H:%M:%S}.000Z</CreateTimeTo>"
                           "<OrderStatus>Completed</OrderStatus><DetailLevel>ReturnAll</DetailLevel>"
                           f"<Pagination><EntriesPerPage>100</EntriesPerPage><PageNumber>{page}"
                           "</PageNumber></Pagination>", timeout=150)
        for o in re.findall(r"<Order>(.*?)</Order>", x, re.S):
            items = re.findall(r"<Item>.*?<ItemID>(.*?)</ItemID>.*?<Title>(.*?)</Title>", o, re.S)
            out.append({"order": tag(o, "OrderID"), "buyer": tag(o, "BuyerUserID"),
                        "created": tag(o, "CreatedTime"), "items": items})
        if page >= int(tag(x, "TotalNumberOfPages", "1") or 1):
            break
        page += 1
    return out


def thanks(client, apply=False) -> dict:
    cfg = client.profile.store().get("bots", {}).get("thanks", {})
    if not cfg.get("enabled"):
        return {"skipped": "bots.thanks.enabled is false"}
    _check_text(cfg["body"])
    path, st = _state(client.profile)
    cooldown = dt.timedelta(days=int(cfg.get("buyer_cooldown_days", 30)))
    now = dt.datetime.utcnow()
    sent = would = 0
    for o in sorted(recent_orders(client, int(cfg.get("lookback_days", 3))), key=lambda r: r["created"]):
        if o["order"] in st["orders"] or not o["items"] or not o["buyer"]:
            continue
        last = st["buyers"].get(o["buyer"])
        if last and now - dt.datetime.fromisoformat(last) < cooldown:
            st["orders"].append(o["order"])
            continue
        item_id, title = o["items"][0]
        text = cfg["body"].replace("{title}", title)
        if not apply:
            would += 1
            print(f"  would thank order {o['order']} ({title[:50]})")
            continue
        x = client.trading("AddMemberMessageAAQToPartner",
                           f"<ItemID>{xe(item_id)}</ItemID><MemberMessage>"
                           f"<Subject>{xe(cfg.get('subject', 'Thank you for your order'))}</Subject>"
                           f"<Body>{xe(text)}</Body><RecipientID>{xe(o['buyer'])}</RecipientID>"
                           "<QuestionType>General</QuestionType>"
                           "<EmailCopyToSender>false</EmailCopyToSender></MemberMessage>")
        if ack(x) in ("Success", "Warning"):
            sent += 1
            st["orders"].append(o["order"])
            st["buyers"][o["buyer"]] = now.isoformat()
            path.write_text(json.dumps(st))
        else:
            print(f"  !! order {o['order']}: {errors(x)[:1]}")
        time.sleep(0.5)
    path.write_text(json.dumps(st))
    return {"sent": sent} if apply else {"would_send": would}


def feedback(client, apply=False) -> dict:
    cfg = client.profile.store().get("bots", {}).get("feedback_replies", {})
    if not cfg.get("enabled") or not cfg.get("replies"):
        return {"skipped": "bots.feedback_replies is off or has no replies"}
    for r in cfg["replies"]:
        _check_text(r)
    todo, page = [], 1
    while page <= 10:
        x = client.trading("GetFeedback", "<DetailLevel>ReturnAll</DetailLevel>"
                           "<FeedbackType>FeedbackReceivedAsSeller</FeedbackType>"
                           f"<Pagination><EntriesPerPage>100</EntriesPerPage><PageNumber>{page}"
                           "</PageNumber></Pagination>")
        for d in re.findall(r"<FeedbackDetail>(.*?)</FeedbackDetail>", x, re.S):
            if (tag(d, "CommentType") == "Positive" and "<FeedbackResponse>" not in d
                    and "***" not in tag(d, "CommentingUser")
                    and not tag(d, "CommentText").lower().startswith("order completed")):
                todo.append((tag(d, "FeedbackID"), tag(d, "ItemID"), tag(d, "CommentingUser")))
        if page >= int(tag(x, "TotalNumberOfPages", "1") or 1):
            break
        page += 1
    if not apply:
        return {"would_reply": len(todo)}
    sent = 0
    for fid, iid, user in todo:
        x = client.trading("RespondToFeedback",
                           f"<FeedbackID>{xe(fid)}</FeedbackID><ItemID>{xe(iid)}</ItemID>"
                           f"<TargetUserID>{xe(user)}</TargetUserID><ResponseType>Reply</ResponseType>"
                           f"<ResponseText>{xe(random.choice(cfg['replies'])[:80])}</ResponseText>")
        sent += ack(x) in ("Success", "Warning")
        time.sleep(0.4)
    return {"replied": sent, "of": len(todo)}


def questions(client) -> list:
    """Unanswered buyer questions, for the seller to answer personally."""
    x = client.trading("GetMyMessages", "<DetailLevel>ReturnHeaders</DetailLevel>", timeout=110)
    out = []
    for m in re.findall(r"<Message>(.*?)</Message>", x, re.S):
        sender = tag(m, "Sender")
        if sender and sender.lower() != "ebay" and tag(m, "Replied") != "true" and tag(m, "ItemID"):
            out.append({"message_id": tag(m, "MessageID"), "item_id": tag(m, "ItemID"),
                        "subject": tag(m, "Subject"), "received": tag(m, "ReceiveDate")})
    return out
