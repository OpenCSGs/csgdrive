#!/usr/bin/env bash
set -euo pipefail
source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
output=${1:?usage: build-assistant-image.sh NEW_OUTPUT_DIRECTORY KERNEL_PATH [PVM_KERNEL_PATH]}
kernel=${2:?kernel path is required}
source "$source_dir/image-functions.sh"
[[ ! -e "$output" ]] || { echo 'Output directory must not exist' >&2; exit 1; }
archive="$source_dir/.cache/csgclaw-$guest_arch.tar.gz"
mkdir -p "$source_dir/.cache"
if [[ ! -f "$archive" ]]; then
    curl --fail --location --retry 3 \
        https://github.com/OpenCSGs/csgclaw/releases/download/v0.10.0/csgclaw_v0.10.0_linux_${guest_arch}.tar.gz \
        --output "$archive.download"
    mv "$archive.download" "$archive"
fi
docker build --platform "linux/$guest_arch" -f "$source_dir/assistant/Dockerfile" -t agentdrive-ubuntu-csgclaw:local "$source_dir"
export_image agentdrive-ubuntu-csgclaw:local "${@:3}"
