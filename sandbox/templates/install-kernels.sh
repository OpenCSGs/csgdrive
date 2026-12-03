#!/usr/bin/env bash
set -euo pipefail
python3 - "${SANDBOX_KERNEL_MODE:-kvm}" "$@" <<'PY'
import hashlib
import json
from pathlib import Path
import shutil
import sys

mode, kernel, output, *extra = sys.argv[1:]
source = Path(kernel).resolve(strict=True)
directory = Path(output)
if mode == "vz":
    if extra:
        sys.exit("The Apple worker takes one native Linux kernel")
    kernels = {"vz": ("vmlinux", source)}
elif mode == "kvm":
    if source.name == "vmlinux-pvm" or len(extra) > 1:
        sys.exit("Expected a KVM kernel and an optional PVM kernel")
    pvm = Path(extra[0]) if extra else Path(kernel).with_name("vmlinux-pvm")
    if extra and not pvm.is_file():
        sys.exit(f"Expected a PVM kernel file: {pvm}")
    shutil.copyfile(source, directory / "vmlinux")
    kernels = {"kvm": ("vmlinux-bm", source)}
    if pvm.is_file():
        kernels["pvm"] = ("vmlinux-pvm", pvm)
else:
    sys.exit(f"Unknown kernel mode: {mode}")
manifest = {}
for mode, (name, path) in kernels.items():
    target = directory / name
    shutil.copyfile(path, target)
    manifest[mode] = {"file": name, "sha256": hashlib.sha256(target.read_bytes()).hexdigest()}
(directory / "kernels.json").write_text(json.dumps(manifest, indent=2) + "\n")
PY
