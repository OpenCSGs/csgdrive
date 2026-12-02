#!/bin/sh
set -eu
[ "$(uname -s)" = Darwin ] || { echo "The NFS mount client requires macOS." >&2; exit 1; }
command -v go >/dev/null || { echo "Install Go to build the macOS mount client." >&2; exit 1; }
dest=${1:-"$HOME/.local/bin"}
mkdir -p "$dest"
dest=$(cd "$dest" && pwd)
tmp=$(mktemp -d "$dest/.rclone.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT

# Build the upstream release for Monterey on both Intel and Apple Silicon.
# nfsmount uses the system NFS client and can be compiled with cgo disabled.
version=v1.76.0
GOTOOLCHAIN=go1.26.11 GOBIN="$tmp" CGO_ENABLED=0 go install -trimpath \
    -ldflags "-s -w -X github.com/rclone/rclone/fs.Version=$version" "github.com/rclone/rclone@$version"
mv -f "$tmp/rclone" "$dest/rclone"
