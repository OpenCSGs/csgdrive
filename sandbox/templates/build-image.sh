#!/usr/bin/env bash
set -euo pipefail
source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
output=${1:?usage: build-image.sh NEW_OUTPUT_DIRECTORY KERNEL_PATH [PVM_KERNEL_PATH]}
kernel=${2:?kernel path is required}
source "$source_dir/image-functions.sh"
if [[ -e "$output" ]]; then echo 'Output directory must not exist' >&2; exit 1; fi
build_args=(--build-arg "CUBE_BASE_IMAGE=${CUBE_BASE_IMAGE:-ghcr.io/tencentcloud/cubesandbox-base:2026.16}")
for arg in CHROMIUM_ARCHIVE NODE_BASE_IMAGE APT_MIRROR APT_PORTS_MIRROR; do
    if printenv "$arg" >/dev/null; then build_args+=(--build-arg "$arg"); fi
done
docker build --platform "linux/$guest_arch" "${build_args[@]}" -t agentdrive-ubuntu:local "$source_dir"
export_image agentdrive-ubuntu:local "${@:3}"
