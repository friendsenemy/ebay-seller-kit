"""One eBay account = one profile. Profiles never share anything.

Layout (default root ~/.ebay-seller-kit, override with EBAY_KIT_HOME):

    profiles/<name>/
        .env          credentials for THIS account only (owner-only permissions)
        store.json    business settings for THIS account (prices, policies, text)
        cache/        access token, identity stamp, call counter
        work/         batches, photo-URL caches, results, bot state
        logs/

Isolation rules enforced here:
  * A profile must always be named explicitly. There is no default profile and
    no command that lists profiles, so one account's tooling can never surface
    another account's name.
  * Credentials are read into a private dict, never into os.environ, so child
    processes and other modules never inherit them.
  * EBAY_* variables already present in the environment are ignored - they may
    belong to a different account.
  * Every cache, result and state file lives under the profile's own folder.
  * Before any write, the client confirms that the token really belongs to the
    seller recorded in this profile (see client.assert_identity).
"""
import json
import os
import re
import stat
from pathlib import Path

NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,39}$")


class ProfileError(RuntimeError):
    pass


def kit_home() -> Path:
    return Path(os.environ.get("EBAY_KIT_HOME") or "~/.ebay-seller-kit").expanduser()


def _private_dir(p: Path) -> Path:
    p.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(p, 0o700)
    except OSError:
        pass  # Windows: permissions come from the user folder instead
    return p


def read_env_file(path: Path) -> dict:
    out = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        m = re.match(r"^\s*([A-Z0-9_]+)\s*=\s*(.*)$", line)
        if m:
            out[m.group(1)] = m.group(2).strip().strip('"').strip("'")
    return out


def write_env_file(path: Path, values: dict) -> None:
    body = ["# eBay Seller Kit credentials for ONE account. Secret - never share,",
            "# never commit, never paste into a chat."]
    body += [f"{k}={v}" for k, v in values.items()]
    path.write_text("\n".join(body) + "\n", encoding="utf-8")
    try:
        os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
    except OSError:
        pass


class Profile:
    def __init__(self, name: str):
        if not name:
            raise ProfileError("Name the profile to use, e.g.  python -m ebaykit myshop whoami")
        if not NAME_RE.match(name):
            raise ProfileError("Profile names use lowercase letters, digits, - and _ (max 40).")
        self.name = name
        self.dir = kit_home() / "profiles" / name
        self.env_path = self.dir / ".env"
        self.store_path = self.dir / "store.json"

    # ---- folders ---------------------------------------------------------
    @property
    def cache(self) -> Path:
        return _private_dir(self.dir / "cache")

    @property
    def work(self) -> Path:
        return _private_dir(self.dir / "work")

    @property
    def logs(self) -> Path:
        return _private_dir(self.dir / "logs")

    def create(self) -> "Profile":
        _private_dir(self.dir)
        for sub in ("cache", "work", "logs"):
            _private_dir(self.dir / sub)
        return self

    def exists(self) -> bool:
        return self.env_path.exists()

    # ---- data ------------------------------------------------------------
    def env(self) -> dict:
        if not self.env_path.exists():
            raise ProfileError(
                f"Profile '{self.name}' is not set up yet. Run:  python -m ebaykit {self.name} setup")
        self._check_permissions()
        return read_env_file(self.env_path)

    def store(self) -> dict:
        if not self.store_path.exists():
            raise ProfileError(
                f"Profile '{self.name}' has no store.json. Copy templates/store.example.json "
                f"to {self.store_path} and fill it in (or run setup again).")
        return json.loads(self.store_path.read_text(encoding="utf-8"))

    def path_in(self, *parts) -> Path:
        """Resolve a path and refuse anything that escapes this profile's folder."""
        p = (self.dir.joinpath(*parts)).resolve()
        if self.dir.resolve() not in p.parents and p != self.dir.resolve():
            raise ProfileError("Refused: that path is outside this profile's folder.")
        return p

    def _check_permissions(self) -> None:
        if os.name != "posix":
            return
        mode = self.env_path.stat().st_mode
        if mode & (stat.S_IRWXG | stat.S_IRWXO):
            os.chmod(self.env_path, stat.S_IRUSR | stat.S_IWUSR)
