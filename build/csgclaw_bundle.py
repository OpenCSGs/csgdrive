"""Package the macOS worker's libraries and one prebuilt CSGClaw guest."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from urllib.request import urlopen
import zipfile


def digest(path):
    with path.open("rb") as stream:
        value = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(chunk)
        return value.hexdigest()


def package_guest(source, destination):
    manifest = json.loads((source / "ubuntu.template.json").read_bytes())
    version = next((m[1] for tool in manifest["tools"]
                    if (m := re.match(r"CSGClaw (v[\w.-]+) ", tool))), None)
    kernel = source / "vmlinux"
    with kernel.open("rb") as stream:
        stream.seek(0x38)
        arm64 = stream.read(4) == b"ARM\x64"
    if not version or not arm64 or not (source / "novnc/vnc.html").is_file():
        raise ValueError("Expected a complete Apple Silicon Ubuntu Desktop + CSGClaw template")
    vz = json.loads((source / "kernels.json").read_bytes())["vz"]
    if vz["file"] != kernel.name or vz["sha256"] != digest(kernel):
        raise ValueError("CSGClaw guest kernel checksum mismatch")
    archive = destination / "csgclaw.tar.gz"
    subprocess.run(["/usr/bin/tar", "--disable-copyfile", "--no-xattrs",
                    "--format=pax", "-czf", archive, "-C", source,
                    "ubuntu.ext4", "ubuntu.template.json", "vmlinux", "kernels.json", "novnc"],
                   check=True, env={**os.environ, "COPYFILE_DISABLE": "1"})
    metadata = {"version": version, "sha256": digest(archive)}
    (destination / "csgclaw.json").write_text(json.dumps(metadata) + "\n")


def unpack_libraries(directory, backend):
    packages = json.loads(Path("build/macos-arm64-libraries.json").read_text())
    cache = Path(os.environ.get("CSGCLAW_LIBRARY_CACHE", directory))
    cache.mkdir(parents=True, exist_ok=True)
    for package, metadata in packages.items():
        archive = cache / package
        if not archive.exists():
            with urlopen(f"https://conda.anaconda.org/conda-forge/osx-arm64/{package}", timeout=60) as stream:
                with tempfile.NamedTemporaryFile(dir=cache, delete=False) as output:
                    temporary = Path(output.name)
                    try:
                        shutil.copyfileobj(stream, output)
                        output.close()
                        if digest(temporary) != metadata["sha256"]:
                            raise ValueError(f"Checksum mismatch for {package}")
                        temporary.replace(archive)
                    finally:
                        temporary.unlink(missing_ok=True)
        if digest(archive) != metadata["sha256"]:
            raise ValueError(f"Checksum mismatch for {package}")
        unpacked = directory / package.removesuffix(".conda")
        unpacked.mkdir()
        with zipfile.ZipFile(archive) as container:
            for member in container.namelist():
                if member.endswith(".tar.zst"):
                    tar = Path(container.extract(member, unpacked))
                    subprocess.run(["/usr/bin/tar", "-xf", tar, "-C", unpacked], check=True)
        shutil.copyfile(unpacked / "lib" / metadata["library"], backend / "lib" / metadata["library"])
        shutil.copytree(unpacked / "info/licenses", backend / "licenses" / unpacked.name)


def bundle_worker_libraries(backend):
    worker = backend / "bin/agentdrive-sandbox-worker"
    libs = backend / "lib"
    libs.mkdir()
    with tempfile.TemporaryDirectory() as temp:
        unpack_libraries(Path(temp), backend)
    for binary in [*libs.iterdir(), worker]:
        lines = subprocess.check_output(["otool", "-L", binary], text=True).splitlines()[1:]
        # The first entry of a dylib is its own install name.
        dependencies = lines if binary == worker else lines[1:]
        edits = []
        for line in dependencies:
            name = line.strip().split(" (", 1)[0]
            if name.startswith(("/System/Library/", "/usr/lib/")):
                continue
            local = libs / Path(name).name
            if not local.is_file():
                raise ValueError(f"Missing packaged dependency of {binary.name}: {name}")
            edits += ["-change", name, f"@loader_path/{os.path.relpath(local, binary.parent)}"]
        if binary != worker:
            edits += ["-id", f"@loader_path/{binary.name}"]
        subprocess.run(["install_name_tool", *edits, binary], check=True)
        args = ["--entitlements", "sandbox/apple/entitlements.plist"] if binary == worker else []
        subprocess.run(["codesign", "--force", "--sign", "-", *args, binary], check=True)
    subprocess.run([worker, "--check"], check=True)
