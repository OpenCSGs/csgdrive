# Installation and startup

[English](installation.md) | [简体中文](installation.zh-CN.md)

Clone the repository and enter its directory:

```sh
git clone https://github.com/OpenCSGs/csgdrive.git
cd csgdrive
```

## Package and install

Run the following from the repository root. A Mac builds a macOS archive for its CPU and a Linux x86_64 archive. A Linux x86_64 host builds its native archive.

```sh
make -j "$(getconf _NPROCESSORS_ONLN)" package
```

Native packaging requires stable Rust, a C compiler, Make, Python 3, Node.js 24 and pnpm 11.1.3 (`npm install -g pnpm@11.1.3`). On macOS install the Xcode Command Line Tools and run `brew install go libslirp pkgconf`. Building the Linux archive on macOS or ARM Linux requires Docker Buildx with `linux/amd64` support. A native Linux build needs the libcap-ng and libseccomp development packages (`sudo apt-get install libcap-ng-dev libseccomp-dev fakeroot` on Debian or Ubuntu). To build only the macOS archive, set `PACKAGE_PLATFORMS=macos`.

The desktop app and command-line tools are written to `target/dist/`.

- **macOS**. Unzip `AgentDrive-*-macos-*.zip`, move `AgentDrive.app` into Applications and open it. The build uses an ad hoc signature.
- **Linux x86_64**. On Debian or Ubuntu, run `sudo apt install ./AgentDrive-*-linux-amd64.deb`, then launch AgentDrive from the applications menu.

The desktop app starts its bundled `agentdrived` on a loopback port assigned by the OS. It opens the Drive Dashboard and waits for the daemon to save data when quitting. It shows mount setup instructions on first use when needed. The Help menu can repeat the check and copy the MCP address. Desktop data and configuration are stored under `drive/` in Electron’s user data directory. Set `AGENTDRIVE_DESKTOP_CONFIG` to use an existing configuration after stopping the service using it. To enable Sandbox, configure `drive/sandbox.json`.

For the command-line tools, copy the archive for the destination host and its SHA-256 file from `target/dist/` into an empty directory on that host. Verify and install it from that directory.

```sh
shasum -a 256 -c *.sha256  # On Linux, sha256sum -c *.sha256 also works.
tar -xzf agentdrive-*.tar.gz
./agentdrive-*/install.sh
```

The installer copies the CLI, daemon, Sandbox worker and rclone mount client into `~/.local/bin` or a directory passed as its argument. On Linux it suggests the FUSE 3 command for the local Linux package manager and checks access to `/dev/fuse`. Run any administrative commands separately.

Use the installed `agentdrived` for `init` and `serve`. For a desktop Sandbox, keep the extracted `sandbox/templates/` and follow the bundled `docs/sandbox.md` to build the Ubuntu disk and configure the kernel and installed worker path.

### Windows desktop installer

Build with `make -j8 package-windows`. Windows builds use MSVC C++ tools, Rust, GNU Make, Python 3, Node.js 24, pnpm 11.1.3 and NSIS 3. On macOS or Linux, install MinGW-w64, NSIS and the Rust target with `rustup target add x86_64-pc-windows-gnu`. On a Mac, Homebrew provides the build tools with `brew install mingw-w64 makensis`. To build all three host packages on a Mac, run `make -j8 package PACKAGE_PLATFORMS="macos linux windows"`.

Share `target/dist/AgentDrive-<version>-windows-x64-setup.exe` with testers. Run it on Windows x64 and open AgentDrive from the Start menu. The installer includes rclone and the official WinFsp MSI. When WinFsp is missing, choose **Yes** to install it and approve the Windows administrator prompt. To install it later, open **AgentDrive → Install WinFsp** in the Start menu. The desktop app and its driver can be installed offline.

Each driver attempt writes a result log to `%LOCALAPPDATA%\AgentDrive\logs\winfsp`. When Windows Installer starts it also writes a verbose `.msi.log` with the same filename prefix. The setup dialog shows the result code and log path. To report a failure, send both files for that attempt.

## Build

Use Rust stable (minimum declared version 1.90), a C compiler for bundled SQLite, and GNU Make. Build jobs use Make's jobserver.

```sh
make -j "$(getconf _NPROCESSORS_ONLN)" build
make -j "$(getconf _NPROCESSORS_ONLN)" verify
```

| Platform | Native filesystem requirements | Build |
| --- | --- | --- |
| Linux | rclone, FUSE 3 utilities, `/dev/fuse`, permission to mount | Default features |
| macOS | rclone and the built-in NFS client | `make -j "$(sysctl -n hw.ncpu)" build` |
| Windows | rclone and [WinFsp 2.1](https://github.com/winfsp/winfsp/releases/tag/v2.1) | MSVC, PowerShell: `make -j $env:NUMBER_OF_PROCESSORS build` |

Use `make install-mount-client` (`make install-mount-client PYTHON=python` in PowerShell) to install rclone in `~/.local/bin`. Set `BINDIR` to choose another directory. Add that directory to the daemon’s `PATH`. The macOS and Linux packages include rclone. Windows users need the WinFsp runtime and a state directory on local NTFS.

## Run

```sh
AGENTDRIVE_DIRECTORY="$HOME/.local/share/agentdrive"
./target/debug/agentdrived init --directory "$AGENTDRIVE_DIRECTORY"
./target/debug/agentdrived serve --config "$AGENTDRIVE_DIRECTORY/agentdrive.json"
```

In another terminal:

```sh
./target/debug/agentdrive tools
./target/debug/agentdrive call workspace_create --request-id create-demo --json '{"name":"demo"}'
./target/debug/agentdrive call workspace_list
```

`init` creates configuration and directories for state, mounts and file exchange. It refuses initialization over an existing configuration. Dashboard and MCP connect directly without a token. The daemon defaults to `127.0.0.1:7421`; its MCP endpoint is `/mcp`. Run one daemon per state directory.

To connect an MCP client through stdio, configure the executable as `agentdrive`, arguments as `["mcp"]`. `AGENTDRIVE_ENDPOINT` selects another daemon endpoint. The stdio process forwards requests to the running daemon.

Use `agentdrive tools` as the source for JSON input schemas. Command tools accept `{ "request_id": "stable-id", "request": { ... } }` over MCP. The CLI's `--request-id` option builds that envelope. Query tools and `operation_cancel` receive their arguments directly. `--json -` reads JSON from standard input. The CLI exits with 0 for successful tool responses, 2 for a tool error, and 1 for transport or input errors; command-line parsing errors also use 2. See [CLI usage](cli.md) for executable examples and [MCP parameters and capabilities](mcp.md) for the complete tool reference.


Open the dashboard with `./target/debug/agentdrive dashboard --open`. Its default landing page is the Archive. Before adopting an existing project directory, configure its parent under `directory_roots` and `mount_roots`; see [directory conversion](integrations.md#convert-an-existing-directory).
