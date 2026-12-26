"""eBay API client bound to exactly one profile.

Uses only eBay's official developer APIs (OAuth user token, Trading XML API,
Sell/Buy REST APIs) with the credentials the account owner created on
developer.ebay.com. Nothing here logs in to eBay's website or touches
passwords.
"""
import base64
import datetime as dt
import hashlib
import html
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request

from .profile import Profile, ProfileError

# Must match mcp-server/src/constants.ts exactly: one refresh token serves both
# tools, and eBay rejects a refresh that asks for a scope the user never granted.
SCOPES = [
    "https://api.ebay.com/oauth/api_scope",
    "https://api.ebay.com/oauth/api_scope/sell.inventory",
    "https://api.ebay.com/oauth/api_scope/sell.inventory.readonly",
    "https://api.ebay.com/oauth/api_scope/sell.fulfillment",
    "https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly",
    "https://api.ebay.com/oauth/api_scope/sell.finances",
    "https://api.ebay.com/oauth/api_scope/sell.marketing",
    "https://api.ebay.com/oauth/api_scope/sell.marketing.readonly",
    "https://api.ebay.com/oauth/api_scope/sell.analytics.readonly",
    "https://api.ebay.com/oauth/api_scope/sell.account",
    "https://api.ebay.com/oauth/api_scope/sell.account.readonly",
    "https://api.ebay.com/oauth/api_scope/sell.payment.dispute",
]

COMPAT = "1193"
WRITE_PREFIXES = ("Add", "Revise", "End", "Relist", "Respond", "Set", "Complete",
                  "Leave", "Delete", "Upload", "Reply")


def xe(text) -> str:
    """Escape text for an XML element body."""
    return html.escape(str(text), quote=False)


def tag(xml: str, name: str, default: str = "") -> str:
    m = re.search(rf"<{name}[^>]*>(.*?)</{name}>", xml, re.S)
    return html.unescape(m.group(1)) if m else default


class EbayError(RuntimeError):
    pass


class Client:
    def __init__(self, profile: Profile):
        self.profile = profile
        self._env = profile.env()           # private copy; never exported
        for k in ("EBAY_CLIENT_ID", "EBAY_CLIENT_SECRET", "EBAY_REFRESH_TOKEN"):
            if not self._env.get(k):
                raise ProfileError(f"{k} missing from profile '{profile.name}'. Run setup again.")
        sandbox = self._env.get("EBAY_ENV", "production") == "sandbox"
        self.api = "https://api.sandbox.ebay.com" if sandbox else "https://api.ebay.com"
        self.apim = "https://apim.sandbox.ebay.com" if sandbox else "https://apim.ebay.com"
        self.apiz = "https://apiz.sandbox.ebay.com" if sandbox else "https://apiz.ebay.com"
        self.marketplace = self._env.get("EBAY_MARKETPLACE_ID", "EBAY_US")
        self.site_id = self._env.get("EBAY_SITE_ID", "0")
        self.seller = self._env.get("EBAY_SELLER_USERNAME", "")
        self.writes_allowed = self._env.get("EBAY_ALLOW_WRITES", "false").lower() == "true"
        self._identity_ok = False
        key = hashlib.sha256(self._env["EBAY_CLIENT_ID"].encode()).hexdigest()[:12]
        self._tok_path = profile.cache / f"user-token-{key}.json"
        self._app_path = profile.cache / f"app-token-{key}.json"

    # ---- tokens -----------------------------------------------------------
    def _basic(self) -> str:
        raw = f"{self._env['EBAY_CLIENT_ID']}:{self._env['EBAY_CLIENT_SECRET']}"
        return "Basic " + base64.b64encode(raw.encode()).decode()

    def _mint(self, body: dict) -> dict:
        req = urllib.request.Request(
            self.api + "/identity/v1/oauth2/token",
            data=urllib.parse.urlencode(body).encode(),
            headers={"Authorization": self._basic(),
                     "Content-Type": "application/x-www-form-urlencoded"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")
            if "invalid_grant" in detail:
                raise EbayError("eBay rejected the refresh token (expired, revoked or the Cert ID "
                                f"was rotated). Run:  python -m ebaykit {self.profile.name} setup")
            raise EbayError(f"Token request failed ({e.code}): {detail[:300]}")

    def _cached(self, path, minter) -> str:
        try:
            c = json.loads(path.read_text())
            if c["exp"] > time.time() + 300:
                return c["tok"]
        except Exception:
            pass
        d = minter()
        path.write_text(json.dumps({"tok": d["access_token"],
                                    "exp": time.time() + int(d["expires_in"])}))
        try:
            path.chmod(0o600)
        except OSError:
            pass
        return d["access_token"]

    def token(self) -> str:
        return self._cached(self._tok_path, lambda: self._mint({
            "grant_type": "refresh_token",
            "refresh_token": self._env["EBAY_REFRESH_TOKEN"],
            "scope": " ".join(SCOPES)}))

    def app_token(self) -> str:
        """Application token for Buy Browse / Taxonomy (public data)."""
        return self._cached(self._app_path, lambda: self._mint({
            "grant_type": "client_credentials",
            "scope": "https://api.ebay.com/oauth/api_scope"}))

    # ---- bookkeeping ----------------------------------------------------
    def _count(self, kind: str) -> None:
        p = self.profile.cache / f"calls-{dt.date.today():%Y%m%d}.json"
        try:
            c = json.loads(p.read_text())
        except Exception:
            c = {}
        c[kind] = c.get(kind, 0) + 1
        p.write_text(json.dumps(c))

    def calls_today(self) -> dict:
        p = self.profile.cache / f"calls-{dt.date.today():%Y%m%d}.json"
        try:
            return json.loads(p.read_text())
        except Exception:
            return {}

    # ---- identity guard -----------------------------------------------------
    def whoami(self) -> dict:
        out = self.trading("GetUser", "<DetailLevel>ReturnSummary</DetailLevel>", _guard=False)
        return {"user_id": tag(out, "UserID"), "site": tag(out, "Site"),
                "store_owner": tag(out, "StoreOwner"), "feedback": tag(out, "FeedbackScore")}

    def assert_identity(self) -> None:
        """Refuse to write unless the token belongs to this profile's seller.

        Catches the dangerous mix-up: credentials from one account sitting in
        another account's profile folder."""
        if self._identity_ok:
            return
        if not self.seller:
            raise ProfileError("EBAY_SELLER_USERNAME is not set for this profile; run setup again.")
        who = self.whoami()["user_id"]
        if who.lower() != self.seller.lower():
            raise ProfileError(
                f"STOPPED: profile '{self.profile.name}' is configured for a different seller "
                "than the account its token belongs to. Nothing was changed. Re-run setup for "
                "this profile while signed in to the correct eBay account.")
        self._identity_ok = True

    def _guard_write(self) -> None:
        if not self.writes_allowed:
            raise ProfileError(
                f"Writes are switched off for profile '{self.profile.name}'. Set "
                "EBAY_ALLOW_WRITES=true in that profile's .env to allow changes.")
        self.assert_identity()

    # ---- APIs -----------------------------------------------------------
    def trading(self, call: str, inner_xml: str, timeout: int = 120, _guard: bool = True) -> str:
        if _guard and call.startswith(WRITE_PREFIXES) and not call.startswith("Verify"):
            self._guard_write()
        xml = ('<?xml version="1.0" encoding="utf-8"?>'
               f'<{call}Request xmlns="urn:ebay:apis:eBLBaseComponents">'
               '<ErrorLanguage>en_US</ErrorLanguage><WarningLevel>High</WarningLevel>'
               f'{inner_xml}</{call}Request>')
        req = urllib.request.Request(self.api + "/ws/api.dll", data=xml.encode("utf-8"), headers={
            "X-EBAY-API-COMPATIBILITY-LEVEL": COMPAT,
            "X-EBAY-API-CALL-NAME": call,
            "X-EBAY-API-SITEID": self.site_id,
            "X-EBAY-API-IAF-TOKEN": self.token(),
            "Content-Type": "text/xml"})
        self._count("trading")
        for attempt in range(3):
            try:
                with urllib.request.urlopen(req, timeout=timeout) as r:
                    out = r.read().decode("utf-8", "replace")
            except urllib.error.HTTPError as e:
                out = e.read().decode("utf-8", "replace")
            except (urllib.error.URLError, TimeoutError) as e:
                if attempt == 2:
                    raise EbayError(f"{call}: network error {e}")
                time.sleep(3 * (attempt + 1))
                continue
            # 10007 = eBay internal "System error": transient, retry.
            if "<ErrorCode>10007</ErrorCode>" in out and attempt < 2:
                time.sleep(4)
                continue
            if "<ErrorCode>518</ErrorCode>" in out:
                raise EbayError("eBay's daily Trading API call limit for this app is used up. "
                                "It resets daily; try again tomorrow.")
            return out
        return out

    def rest(self, method: str, path: str, body=None, base: str = None,
             headers: dict = None, app: bool = False, timeout: int = 90):
        if method.upper() in ("POST", "PUT", "DELETE") and not app:
            self._guard_write()
        data = json.dumps(body).encode() if body is not None else None
        h = {"Authorization": "Bearer " + (self.app_token() if app else self.token()),
             "Content-Type": "application/json", "Accept": "application/json",
             "Content-Language": "en-US", "X-EBAY-C-MARKETPLACE-ID": self.marketplace}
        if headers:
            h.update(headers)
        req = urllib.request.Request((base or self.api) + path, data=data, headers=h,
                                     method=method.upper())
        self._count("rest")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read().decode("utf-8", "replace")
                return r.status, (json.loads(raw) if raw.strip() else {})
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", "replace")
            try:
                return e.code, json.loads(raw)
            except Exception:
                return e.code, {"raw": raw[:2000]}


def ack(xml: str) -> str:
    return tag(xml, "Ack", "?")


def errors(xml: str) -> list:
    return [html.unescape(e) for e in re.findall(r"<LongMessage>(.*?)</LongMessage>", xml, re.S)]
