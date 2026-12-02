"""Assemble a native AgentDrive host package from release binaries."""

import hashlib
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

from csgclaw_bundle import bundle_worker_libraries, package_guest


def package(release, worker, output, desktop):
    os_name = {"Darwin": "macos", "Linux": "linux"}[platform.system()]
    machine = platform.machine()
    arch = {"arm64": "arm64", "aarch64": "arm64", "x86_64": "amd64"}[machine]
    guest = os.environ.get("CSGCLAW_TEMPLATE_DIR") if desktop and os_name == "macos" else None
    if guest and (arch != "arm64" or not Path(guest).is_dir()):
        raise ValueError("Set CSGCLAW_TEMPLATE_DIR to a prebuilt Apple Silicon CSGClaw guest directory")
    version = subprocess.check_output([release / "agentdrive", "--version"], text=True).split()[-1]
    name = f"agentdrive-{version}-{os_name}-{arch}"
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output) as temporary:
        staging = Path(temporary)
        root = staging / name
        binaries = root / "bin"
        binaries.mkdir(parents=True)
        for binary in [release / "agentdrive", release / "agentdrived", worker]:
            shutil.copy2(binary, binaries / binary.name)
        client = "rclone" if os_name == "macos" else "geesefs"
        subprocess.run(["sh", f"build/install-{client}.sh", binaries], check=True)
        shutil.copyfile("build/install-package.sh", root / "install.sh")
        (root / "install.sh").chmod(0o755)
        (root / "platform").write_text(f"{os_name}-{arch}\n")
        shutil.copy("LICENSE", root)
        (root / "licenses").mkdir()
        license_name = "rclone-LICENSE" if os_name == "macos" else "GeeseFS-LICENSE"
        shutil.copy(Path("build") / license_name, root / "licenses")
        if os_name == "linux":
            for license_file in Path("sandbox/hypervisor").glob("LICENSE-*"):
                shutil.copy(license_file, root / "licenses")
        # Include guest build inputs, without local image archives or dependency caches.
        shutil.copytree("sandbox/templates", root / "sandbox/templates",
                        ignore=shutil.ignore_patterns(".cache", "node_modules", "__pycache__", ".DS_Store", ".gitignore"))
        (root / "docs").mkdir()
        shutil.copy("docs/sandbox.md", root / "docs")
        archive = staging / f"{name}.tar.gz"
        with tarfile.open(archive, "w:gz", compresslevel=4) as tar:
            tar.add(root, arcname=name)
        digest = hashlib.sha256()
        with archive.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        checksum = staging / (archive.name + ".sha256")
        checksum.write_text(f"{digest.hexdigest()}  {archive.name}\n")
        archive.replace(output / archive.name)
        checksum.replace(output / checksum.name)
        print(f"Created {output / archive.name}\nExtract the archive and run ./install.sh to install Drive and check host dependencies.")
        if desktop:
            backend = root.rename(staging / "backend")
            if guest:
                source = Path(guest)
                package_guest(source, backend / "sandbox")
                if (source / "kernel-source").is_dir():
                    shutil.copytree(source / "kernel-source", backend / "licenses/linux-kernel")
                bundle_worker_libraries(backend)
            env = {**os.environ, "AGENTDRIVE_PACKAGE_BACKEND": str(backend.resolve()),
                   "AGENTDRIVE_PACKAGE_OUTPUT": str(output.resolve()), "AGENTDRIVE_PACKAGE_VERSION": version}
            subprocess.run(["pnpm", "install", "--frozen-lockfile"], cwd="desktop", check=True)
            subprocess.run(["pnpm", "run", "make"], cwd="desktop", env=env, check=True)


if __name__ == "__main__":
    package(*map(Path, sys.argv[1:4]), desktop="--desktop" in sys.argv[4:])
