"""Cache verified release artifacts used by the host packages."""
import hashlib
import os
from pathlib import Path
import shutil
import tempfile
import urllib.request


def sha256(path):
    with path.open("rb") as stream:
        digest = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
        return digest.hexdigest()


def download(url, expected):
    cache = Path(os.environ.get("AGENTDRIVE_DOWNLOAD_CACHE", "target/package-downloads")).resolve()
    cache.mkdir(parents=True, exist_ok=True)
    path = cache / url.rsplit("/", 1)[-1]
    if path.is_file() and sha256(path) == expected:
        return path
    request = urllib.request.Request(url, headers={"User-Agent": "AgentDrive/package"})
    with tempfile.NamedTemporaryFile(dir=cache, delete=False) as output:
        temporary = Path(output.name)
    try:
        with urllib.request.urlopen(request, timeout=120) as source, temporary.open("wb") as output:
            shutil.copyfileobj(source, output)
        if sha256(temporary) != expected:
            raise ValueError(f"Incorrect SHA-256 for {path.name}")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
    return path
