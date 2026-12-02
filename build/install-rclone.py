"""Install the pinned upstream rclone client for this host."""
import argparse
import os
import platform
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

from download_dependency import download

VERSION = "v1.76.0"
SHA256 = {
    ("linux", "amd64"): "b00f00b3266c3764413afe599d3ec316f6f43b3e0ea8a0bc1d186d2133e46df7",
    ("linux", "arm64"): "ee169016675e23a69d77240565133ff7dbc9b33d16fa8f7053d4af39f1eaeb78",
    ("windows", "amd64"): "8b4fd2737ade4e70c057ef4a49deb7cffe94b0fb9d7587c189d149823f21a1dc",
    ("windows", "arm64"): "c406c8a69a5a408e50624aa990fbb0a6266b3a4e83782a94de3cb96f50f86f10",
}


def install(destination, system=None, arch=None):
    system = system or platform.system().lower()
    arch = arch or {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}[platform.machine().lower()]
    binary = "rclone.exe" if system == "windows" else "rclone"
    destination.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination) as staging:
        root = Path(staging).resolve()
        if system == "darwin":
            # Compile the upstream release for Monterey on Intel and Apple Silicon.
            subprocess.run(["go", "install", "-trimpath", "-ldflags",
                            f"-s -w -X github.com/rclone/rclone/fs.Version={VERSION}",
                            f"github.com/rclone/rclone@{VERSION}"], check=True,
                           env={**os.environ, "GOTOOLCHAIN": "go1.26.11", "GOBIN": str(root), "CGO_ENABLED": "0"})
        else:
            expected = SHA256[(system, arch)]
            name = f"rclone-{VERSION}-{system}-{arch}"
            archive = download(f"https://downloads.rclone.org/{VERSION}/{name}.zip", expected)
            with zipfile.ZipFile(archive) as package, package.open(f"{name}/{binary}") as source, (root / binary).open("wb") as output:
                shutil.copyfileobj(source, output)
            (root / binary).chmod(0o755)
        (root / binary).replace(destination / binary)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, nargs="?", default=Path.home() / ".local" / "bin")
    parser.add_argument("--windows-x64", action="store_true", help="install the Windows x64 executable")
    args = parser.parse_args()
    if args.windows_x64:
        install(args.destination, "windows", "amd64")
    else:
        install(args.destination)
