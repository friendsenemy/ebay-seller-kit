"""Photo upload to eBay Picture Services via the Media API.

(The old Trading call UploadSiteHostedPictures was retired - it answers 404.)
POST /commerce/media/v1_beta/image/create_image_from_file, multipart field
'image', Bearer user token. The response's imageUrl goes in PictureURL.
"""
import io
import json
import os
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path


def _jpeg_bytes(path: Path, max_px: int) -> bytes:
    try:
        from PIL import Image, ImageOps  # optional; makes uploads much faster
    except ImportError:
        return path.read_bytes()
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        im.thumbnail((max_px, max_px))
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=90)
        return buf.getvalue()


def upload(client, path, max_px: int = 1600, tries: int = 5) -> str:
    path = Path(path)
    img = _jpeg_bytes(path, max_px)
    client._guard_write()
    last = ""
    for attempt in range(tries):
        b = "Boundary" + uuid.uuid4().hex
        body = b"".join([
            f"--{b}\r\n".encode(),
            f'Content-Disposition: form-data; name="image"; filename="{path.stem}.jpg"\r\n'.encode(),
            b"Content-Type: image/jpeg\r\n\r\n", img, b"\r\n", f"--{b}--\r\n".encode()])
        req = urllib.request.Request(
            client.apim + "/commerce/media/v1_beta/image/create_image_from_file", data=body,
            headers={"Authorization": "Bearer " + client.token(),
                     "Content-Type": f"multipart/form-data; boundary={b}",
                     "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                out, status = r.read().decode("utf-8", "replace"), r.status
        except urllib.error.HTTPError as e:
            out, status = e.read().decode("utf-8", "replace"), e.code
        except Exception as e:  # dropped connection - pause and retry
            out, status = repr(e), 0
            time.sleep(3 + 3 * attempt)
        if status in (200, 201):
            try:
                url = json.loads(out).get("imageUrl")
            except Exception:
                url = None
            if url:
                return url
        last = f"{status} {out[:300]}"
    raise RuntimeError(f"Photo upload failed for {path.name}: {last}")


class PhotoCache:
    """Per-batch cache so a retry never re-uploads. Lives in the profile's work folder."""

    def __init__(self, batch_dir: Path):
        self.path = batch_dir / "photo-urls.json"
        try:
            self.data = json.loads(self.path.read_text())
        except Exception:
            self.data = {}

    @staticmethod
    def key(p: Path) -> str:
        st = p.stat()
        return f"{p.resolve()}|{st.st_size}|{int(st.st_mtime)}"

    def urls_for(self, client, files, max_px=1600) -> list:
        out = []
        for f in files:
            p = Path(os.path.expanduser(f))
            if str(f).startswith("https://"):
                out.append(str(f))
                continue
            k = self.key(p)
            if k not in self.data:
                self.data[k] = upload(client, p, max_px)
                self.path.write_text(json.dumps(self.data, indent=1))
            out.append(self.data[k])
        return out
