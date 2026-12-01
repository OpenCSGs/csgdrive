# Shared by both native guest template builders.
case "$(uname -m)" in
    arm64|aarch64) guest_arch=arm64 ;;
    x86_64) guest_arch=amd64 ;;
    *) echo "Unsupported guest architecture: $(uname -m)" >&2; exit 1 ;;
esac

export_image() {
    local image=$1
    shift
    mkdir -p -- "$output"
    output=$(cd -- "$output" && pwd)
    if [[ $(uname -s) == Darwin ]]; then
        SANDBOX_KERNEL_MODE=vz bash "$source_dir/install-kernels.sh" "$kernel" "$output" "$@"
    else
        bash "$source_dir/install-kernels.sh" "$kernel" "$output" "$@"
    fi
    container=$(docker create --platform "linux/$guest_arch" "$image")
    trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
    docker cp -L "$container:/usr/share/novnc" "$output/novnc"
    docker cp "$container:/opt/agentdrive-template.json" "$output/ubuntu.template.json"
    # Extract within Linux so UID/GID, device nodes and case-sensitive names survive on Mac.
    docker export "$container" | docker run --rm -i --platform "linux/$guest_arch" --user 0 \
        -v "$output:/out" --entrypoint bash "$image" -ec '
        mkdir /rootfs
        tar --numeric-owner -xf - -C /rootfs
        truncate -s 16G /out/ubuntu.ext4.partial
        mkfs.ext4 -F -d /rootfs /out/ubuntu.ext4.partial
        chown --reference=/out/ubuntu.template.json /out/ubuntu.ext4.partial
        mv /out/ubuntu.ext4.partial /out/ubuntu.ext4
    '
    printf 'Template: %s/ubuntu.ext4\nKernel: %s/vmlinux\n' "$output" "$output"
}
