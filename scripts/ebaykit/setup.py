"""Interactive one-time setup for one profile (one eBay account).

Run it yourself in a terminal window:   python -m ebaykit <profile> setup

Secrets are typed into THIS terminal only. Never paste them into a chat.
"""
import getpass
import json
import shutil
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from .client import SCOPES, Client
from .profile import Profile, read_env_file, write_env_file

TEMPLATES = Path(__file__).resolve().parents[2] / "templates"


def _line(t=""):
    print(t)


def _head(t):
    print("\n" + "-" * 70 + f"\n{t}\n" + "-" * 70)


def _ask(q, default=""):
    shown = f" [{default}]" if default and len(default) < 40 else (" [keep current]" if default else "")
    a = input(f"{q}{shown}: ").strip()
    return a or default


def _code_from(pasted: str) -> str:
    raw = pasted.strip()
    if "code=" in raw:
        q = urllib.parse.urlparse(raw).query or raw.split("?", 1)[-1]
        code = urllib.parse.parse_qs(q).get("code", [""])[0]
        if code:
            return code
    return urllib.parse.unquote(raw)


def run(profile: Profile) -> int:
    profile.create()
    old = read_env_file(profile.env_path) if profile.env_path.exists() else {}
    sandbox = old.get("EBAY_ENV") == "sandbox"
    auth_host = "https://auth.sandbox.ebay.com" if sandbox else "https://auth.ebay.com"
    api_host = "https://api.sandbox.ebay.com" if sandbox else "https://api.ebay.com"

    _head(f"eBay Seller Kit - setup for profile '{profile.name}'")
    _line("Everything you type here is saved ONLY in this profile's private folder:")
    _line(f"  {profile.dir}")
    _line("Type secrets into this window only. Never paste them into a chat with Claude.")

    _head("Step 1 of 4 - your eBay developer keys")
    _line("developer.ebay.com -> Hi <you> -> Application Keys -> Production keyset.")
    client_id = _ask("App ID (Client ID)", old.get("EBAY_CLIENT_ID", ""))
    secret = getpass.getpass("Cert ID (Client Secret) - hidden as you type, Enter to keep current: ").strip() \
        or old.get("EBAY_CLIENT_SECRET", "")
    if not client_id or not secret:
        print("App ID and Cert ID are both required.")
        return 1

    _head("Step 2 of 4 - RuName")
    _line("Application Keys -> User Tokens -> 'Get a Token from eBay via Your Application'.")
    _line("Add an eBay Redirect URL; eBay shows a RuName (looks like Your_Name-YourApp-PRD-abc).")
    runame = _ask("RuName", old.get("EBAY_RUNAME", ""))
    market = _ask("Marketplace", old.get("EBAY_MARKETPLACE_ID", "EBAY_US"))

    _head("Step 3 of 4 - approve access in your browser")
    url = (f"{auth_host}/oauth2/authorize?" + urllib.parse.urlencode({
        "client_id": client_id, "response_type": "code", "redirect_uri": runame,
        "scope": " ".join(SCOPES), "prompt": "login"}))
    _line("Open this link, sign in to the eBay SELLER account this profile is for, click Agree:\n")
    _line(url + "\n")
    _line("eBay then opens a page whose address contains ?code=...  Copy the WHOLE address")
    _line("from the address bar and paste it here within 5 minutes.")
    code = _code_from(input("Paste the address: "))

    basic = __import__("base64").b64encode(f"{client_id}:{secret}".encode()).decode()
    req = urllib.request.Request(
        api_host + "/identity/v1/oauth2/token",
        data=urllib.parse.urlencode({"grant_type": "authorization_code", "code": code,
                                     "redirect_uri": runame}).encode(),
        headers={"Authorization": "Basic " + basic,
                 "Content-Type": "application/x-www-form-urlencoded"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            tok = json.load(r)
    except urllib.error.HTTPError as e:
        print("eBay refused the code:", e.read().decode("utf-8", "replace")[:300])
        print("Codes expire fast - run setup again and paste sooner.")
        return 1

    values = {
        "EBAY_CLIENT_ID": client_id,
        "EBAY_CLIENT_SECRET": secret,
        "EBAY_REFRESH_TOKEN": tok["refresh_token"],
        "EBAY_RUNAME": runame,
        "EBAY_SELLER_USERNAME": "",
        "EBAY_MARKETPLACE_ID": market,
        "EBAY_SITE_ID": old.get("EBAY_SITE_ID", "0"),
        "EBAY_ALLOW_WRITES": old.get("EBAY_ALLOW_WRITES", "false"),
        "EBAY_MAX_BULK_WRITES": old.get("EBAY_MAX_BULK_WRITES", "25"),
        "EBAY_ENV": old.get("EBAY_ENV", "production"),
    }
    write_env_file(profile.env_path, values)
    for p in profile.cache.glob("*-token-*.json"):
        p.unlink()

    # Record the seller the token ACTUALLY belongs to - not what anyone typed.
    who = Client(profile).whoami()["user_id"]
    if not who:
        print("Could not read the seller ID back from eBay. Run setup again.")
        return 1
    values["EBAY_SELLER_USERNAME"] = who
    write_env_file(profile.env_path, values)

    _head("Step 4 of 4 - store settings")
    if not profile.store_path.exists():
        shutil.copy(TEMPLATES / "store.example.json", profile.store_path)
        _line(f"Created {profile.store_path}")
        _line("Open it and fill in your business policies, location, prices and wording.")
    else:
        _line("store.json already exists - left unchanged.")
    _line(f"\nConnected. This profile is linked to seller: {who}")
    _line("Writes are OFF. When you are ready for changes to go live, set")
    _line(f"EBAY_ALLOW_WRITES=true in {profile.env_path}")

    entry = Path(__file__).resolve().parents[2] / "mcp-server" / "dist" / "index.js"
    _head("Optional - connect the MCP server to Claude Desktop")
    _line("Settings -> Developer -> Edit Config, then add inside \"mcpServers\":")
    _line(json.dumps({f"ebay-{profile.name}": {
        "command": "node", "args": [str(entry)], "env": {"EBAY_PROFILE": profile.name}}}, indent=2))
    _line("Add one entry per profile. Each runs separately and sees only its own account.")
    return 0
