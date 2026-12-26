"""eBay Seller Kit command line.  Always name the profile first:

    python -m ebaykit <profile> setup                  one-time connect (run it yourself)
    python -m ebaykit <profile> whoami                 which seller this profile is linked to
    python -m ebaykit <profile> listings [--sku S ...] active listings (saved to work/active.json)
    python -m ebaykit <profile> verify <batch> [--only k1,k2]   validate a batch, creates nothing
    python -m ebaykit <profile> publish <batch> [--only k1,k2]  create the listings for real
    python -m ebaykit <profile> readback <item_id> ...  confirm what eBay stored
    python -m ebaykit <profile> sale-add <item_id> ...  add listings to the markdown sale
    python -m ebaykit <profile> bots [--apply]          thank-yous, feedback replies, open questions
    python -m ebaykit <profile> calls                   API calls used today

Run from the kit's scripts/ folder, or put that folder on PYTHONPATH.
"""
import json
import sys

from .profile import Profile, ProfileError


def main(argv) -> int:
    if len(argv) < 2 or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    profile, cmd, rest = Profile(argv[0]), argv[1], argv[2:]
    if cmd == "setup":
        from . import setup
        return setup.run(profile)

    from .client import Client
    c = Client(profile)

    def only():
        if "--only" in rest:
            return set(rest[rest.index("--only") + 1].split(","))
        return None

    if cmd == "whoami":
        print(json.dumps({"profile": profile.name, **c.whoami()}, indent=1))
    elif cmd == "listings":
        from .listing import active_listings
        rows = active_listings(c)
        (profile.work / "active.json").write_text(json.dumps(rows, indent=1))
        skus = [rest[i + 1] for i, a in enumerate(rest) if a == "--sku"]
        if skus:
            rows = [r for r in rows if r["sku"] in skus]
        print(f"{len(rows)} listings" + (" matching" if skus else " active"))
        for r in rows[:200]:
            print(f"  {r['item_id']}  {r['sku']:<14} {r['price']:>9}  {r['title'][:60]}")
    elif cmd in ("verify", "publish"):
        from .listing import run_batch
        if not rest:
            print("Name the batch folder (inside this profile's work folder).")
            return 1
        res = run_batch(c, rest[0], apply=(cmd == "publish"), only=only())
        return 0 if all(r["ack"] in ("Success", "Warning") for r in res) else 2
    elif cmd == "readback":
        from .listing import readback
        print(json.dumps(readback(c, rest), indent=1))
    elif cmd == "sale-add":
        from .promo import add_to_sale
        print(json.dumps(add_to_sale(c, rest), indent=1))
    elif cmd == "bots":
        from . import bots
        apply = "--apply" in rest
        print("thanks:", bots.thanks(c, apply))
        print("feedback:", bots.feedback(c, apply))
        q = bots.questions(c)
        print(f"unanswered buyer questions: {len(q)}")
        for m in q:
            print(f"  item {m['item_id']}  {m['received'][:10]}  {m['subject'][:70]}")
    elif cmd == "calls":
        print(json.dumps(c.calls_today()))
    else:
        print(f"Unknown command '{cmd}'.\n{__doc__}")
        return 1
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except ProfileError as e:
        print(e)
        sys.exit(3)
