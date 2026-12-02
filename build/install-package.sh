#!/bin/sh
set -eu

say() {
    case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in
        zh*) printf '%s\n' "$2" ;;
        *) printf '%s\n' "$1" ;;
    esac
}

root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case "$(uname -s)" in
    Darwin) os=macos; client=rclone ;;
    Linux) os=linux; client=geesefs ;;
    *) say "This package supports macOS or Linux." "此安装包支持 macOS 或 Linux。" >&2; exit 1 ;;
esac
case "$(uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    x86_64) arch=amd64 ;;
    *) arch=$(uname -m) ;;
esac
expected=$(cat "$root/platform")
if [ "$os-$arch" != "$expected" ]; then
    say "This package is for $expected. Use the $os-$arch package on this computer." \
        "此包适用于 ${expected}。请在这台电脑上使用 $os-$arch 安装包。" >&2
    exit 1
fi
if [ "$#" -gt 1 ]; then echo "Usage: $0 [--check | bin-directory]" >&2; exit 2; fi
if [ "${1:-}" != --check ]; then
    bindir=${1:-"$HOME/.local/bin"}
    mkdir -p "$bindir"
    for file in agentdrive agentdrived agentdrive-sandbox-worker "$client"; do
        install -m 755 "$root/bin/$file" "$bindir/$file"
    done
    say "Installed Drive in $bindir." "Drive 已安装到 ${bindir}。"
    case ":$PATH:" in
        *":$bindir:"*) ;;
        *) say "Add $bindir to PATH for your terminal and agentdrived." "请把 $bindir 加入终端和 agentdrived 的 PATH。" ;;
    esac
fi

if [ "$os" = macos ]; then
    if ! "$root/bin/agentdrive-sandbox-worker" --check >/dev/null 2>&1; then
        say "The $arch Sandbox worker could not start. Use Homebrew for $arch to install or update libslirp (brew install libslirp). Run \"$root/bin/agentdrive-sandbox-worker\" --check to see the loader error." \
            "${arch} Sandbox worker 无法启动。请使用 ${arch} 版本的 Homebrew 安装或更新 libslirp（brew install libslirp）。运行 \"$root/bin/agentdrive-sandbox-worker\" --check 可查看加载错误。"
    fi
else
    if ! command -v fusermount3 >/dev/null 2>&1; then
        if command -v apt-get >/dev/null 2>&1; then cmd="sudo apt-get install fuse3"
        elif command -v dnf >/dev/null 2>&1; then cmd="sudo dnf install fuse3"
        elif command -v pacman >/dev/null 2>&1; then cmd="sudo pacman -S fuse3"
        elif command -v zypper >/dev/null 2>&1; then cmd="sudo zypper install fuse3"
        else cmd=""; fi
        say "Branch mounts need fusermount3. Install FUSE 3 with your package manager." \
            "挂载分支需要 fusermount3。请使用系统包管理器安装 FUSE 3。"
        if [ -n "$cmd" ]; then printf '  %s\n' "$cmd"; fi
    fi
    if [ ! -c /dev/fuse ]; then
        say "The /dev/fuse device is missing. Load the fuse module on the host (sudo modprobe fuse). In a container, ask the host administrator to expose /dev/fuse and grant mount permissions." \
            "未找到 /dev/fuse 设备。请在宿主机执行 sudo modprobe fuse 加载模块。使用容器时，请让管理员提供 /dev/fuse 设备和挂载权限。"
    elif [ ! -r /dev/fuse ] || [ ! -w /dev/fuse ]; then
        say "Give the account running agentdrived read and write access to /dev/fuse before mounting a branch." \
            "挂载分支前，请授予运行 agentdrived 的账号读取和写入 /dev/fuse 的权限。"
    fi
fi
