"""Package the Windows x64 Electron app and its offline WinFsp installer."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from download_dependency import download, sha256


def nsis():
    compiler = shutil.which("makensis")
    if not compiler and os.name == "nt":
        for key in ("ProgramFiles(x86)", "ProgramFiles"):
            candidate = Path(os.environ.get(key, "")) / "NSIS/makensis.exe"
            if candidate.is_file():
                return str(candidate)
    if not compiler:
        raise SystemExit("Install NSIS and add makensis to PATH to build the Windows installer.")
    return compiler


def package(release, output):
    compiler = nsis()
    option = "/" if os.name == "nt" else "-"
    pnpm = shutil.which("pnpm")
    if not pnpm:
        raise SystemExit("Install pnpm 11.1.3 to build the desktop app.")
    cargo_env = {k: v for k, v in os.environ.items() if k not in ("MAKEFLAGS", "MFLAGS", "CARGO_MAKEFLAGS")}
    metadata = json.loads(subprocess.check_output(
        ["cargo", "metadata", "--locked", "--no-deps", "--format-version=1"], env=cargo_env))
    version = next(p["version"] for p in metadata["packages"] if p["name"] == "agentdrived")
    def compile_setup(script, destination, *defines):
        icon = Path("desktop/resources/agentdrive.ico").resolve()
        subprocess.run([compiler, option + "V2", option + "INPUTCHARSET", "UTF8",
                        f"{option}DVERSION={version}", f"{option}DICON_FILE={icon}",
                        f"{option}DOUTPUT_FILE={destination}", *defines, f"build/{script}"], check=True)

    dependency = json.loads(Path("build/winfsp.json").read_text())
    msi = download(dependency["url"], dependency["sha256"])
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output) as temp:
        staging = Path(temp).resolve()
        backend = staging / "backend"
        binaries = backend / "bin"
        binaries.mkdir(parents=True)
        for name in ("agentdrive.exe", "agentdrived.exe"):
            shutil.copy2(release / name, binaries / name)
        subprocess.run([sys.executable, "build/install-rclone.py", binaries, "--windows-x64"], check=True)
        (backend / "drivers").mkdir()
        shutil.copy2(msi, backend / "drivers/winfsp.msi")
        compile_setup("winfsp-installer.nsi", backend / "drivers/Install WinFsp.exe")
        (backend / "licenses").mkdir()
        shutil.copy("LICENSE", backend / "licenses/AgentDrive-LICENSE")
        shutil.copy("build/rclone-LICENSE", backend / "licenses")
        env = {**os.environ, "AGENTDRIVE_PACKAGE_BACKEND": str(backend),
               "AGENTDRIVE_PACKAGE_VERSION": version, "AGENTDRIVE_PACKAGE_PLATFORM": "win32"}
        for args in (["install", "--frozen-lockfile"], ["run", "build"],
                     ["exec", "electron-forge", "package", "--platform=win32", "--arch=x64"]):
            subprocess.run([pnpm, *args], cwd="desktop", env=env, check=True)
        app = Path("desktop/out/AgentDrive-win32-x64").resolve()
        name = f"AgentDrive-{version}-windows-x64-setup.exe"
        installer = staging / name
        compile_setup("windows-installer.nsi", installer, f"{option}DAPP_FILES={app / '*'}")
        checksum = staging / (name + ".sha256")
        checksum.write_text(f"{sha256(installer)}  {name}\n", encoding="ascii")
        installer.replace(output / name)
        checksum.replace(output / checksum.name)
        print(f"Created {output / name}")


if __name__ == "__main__":
    package(Path(sys.argv[1]), Path(sys.argv[2]))
