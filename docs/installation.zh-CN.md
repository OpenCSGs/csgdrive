# 安装与启动

[English](installation.md) | [简体中文](installation.zh-CN.md)

下载仓库并进入目录：

```sh
git clone https://github.com/OpenCSGs/csgdrive.git
cd csgdrive
```

## 打包和安装

在仓库根目录执行以下命令。Mac 会生成本机 CPU 架构的 macOS 安装包和 Linux x86_64 安装包。Linux x86_64 主机会生成本机安装包。

```sh
make -j "$(getconf _NPROCESSORS_ONLN)" package
```

本机打包需要 Rust stable、C 编译器、Make、Python 3、Node.js 24 和 pnpm 11.1.3（可使用 `npm install -g pnpm@11.1.3` 安装）。Mac 需要 Xcode Command Line Tools 和 `brew install go libslirp pkgconf`。在 Mac 或 ARM Linux 上生成 Linux 包需要支持 `linux/amd64` 的 Docker Buildx。Linux x86_64 本机构建需要 libcap-ng 和 libseccomp 的开发包，在 Debian 或 Ubuntu 上可以执行 `sudo apt-get install libcap-ng-dev libseccomp-dev fakeroot`。仅打包 macOS 时可指定 `PACKAGE_PLATFORMS=macos`。

桌面应用与命令行工具都输出到 `target/dist/`。

- **macOS** 解压 `AgentDrive-*-macos-*.zip`，把 `AgentDrive.app` 移到「应用程序」并打开。当前构建使用本机临时签名。
- **Linux x86_64** 在 Debian 或 Ubuntu 中执行 `sudo apt install ./AgentDrive-*-linux-amd64.deb`，从应用菜单打开 AgentDrive。

桌面应用会启动包内的 `agentdrived`，在系统分配的本机端口打开 Drive Dashboard，退出时等待服务保存数据。首次启动会显示需要处理的挂载依赖，之后可以在「帮助」菜单中再次检查，或复制供 MCP 客户端使用的地址。桌面配置和数据保存在 Electron 用户数据目录的 `drive/` 下。可用 `AGENTDRIVE_DESKTOP_CONFIG` 指向已有配置，或在 `drive/sandbox.json` 中配置 Sandbox。使用已有配置时应先退出正在使用该数据目录的服务。

命令行安装包和对应的 SHA-256 文件位于 `target/dist/`。将所需平台的两个文件复制到目标主机的空目录，在该目录中校验并安装。

```sh
shasum -a 256 -c *.sha256  # Linux 也可以使用 sha256sum -c *.sha256
tar -xzf agentdrive-*.tar.gz
./agentdrive-*/install.sh
```

安装脚本默认将 CLI、守护进程、Sandbox worker 和 rclone 挂载工具安装到 `~/.local/bin`，也可传入目标目录。在 Linux 上，脚本按包管理器显示 FUSE 3 安装命令，并检查 `/dev/fuse` 的访问权限。管理员按需执行提示中的命令。

安装后可以执行 `agentdrived init` 和 `agentdrived serve`。需要桌面 Sandbox 时，请保留解压目录里的 `sandbox/templates/`，按包内 `docs/sandbox.md` 构建 Ubuntu 系统盘并配置内核和已安装的 worker 路径。

### Windows 桌面安装包

执行 `make -j8 package-windows`。在 Windows 上构建需要 MSVC C++ 工具、Rust、GNU Make、Python 3、Node.js 24、pnpm 11.1.3 和 NSIS 3。在 macOS 或 Linux 上构建需要 MinGW-w64、NSIS 和 Rust 目标 `x86_64-pc-windows-gnu`。Mac 可以使用 `brew install mingw-w64 makensis` 和 `rustup target add x86_64-pc-windows-gnu` 安装交叉编译工具。在 Mac 上同时生成三个平台的制品，可以执行 `make -j8 package PACKAGE_PLATFORMS="macos linux windows"`。

将 `target/dist/AgentDrive-<版本>-windows-x64-setup.exe` 发给测试人员。在 Windows x64 上双击安装，从开始菜单打开 AgentDrive。安装包内含 rclone 和官方 WinFsp 驱动。缺少 WinFsp 时，选择「是」并确认 Windows 管理员授权即可安装。稍后安装时，在开始菜单中选择 **AgentDrive → Install WinFsp**。应用和驱动均可离线安装。

每次安装驱动都会在 `%LOCALAPPDATA%\AgentDrive\logs\winfsp` 保存结果日志。Windows Installer 启动后还会生成文件名前缀相同的 `.msi.log` 详细日志。弹窗会显示结果码和日志路径。反馈问题时，请提供本次尝试对应的日志。

## 构建

需要 Rust stable（声明的最低版本为 1.90）、用于编译内置 SQLite 的 C 编译器，以及 GNU Make。构建任务通过 Make 的 jobserver 管理并行度。

```sh
make -j "$(getconf _NPROCESSORS_ONLN)" build
make -j "$(getconf _NPROCESSORS_ONLN)" verify
```

| 平台 | 原生文件系统要求 | 构建方式 |
| --- | --- | --- |
| Linux | rclone、FUSE 3 工具、`/dev/fuse` 和挂载权限 | 使用默认 features |
| macOS | rclone 和系统 NFS 客户端 | `make -j "$(sysctl -n hw.ncpu)" build` |
| Windows | rclone 和 [WinFsp 2.1](https://github.com/winfsp/winfsp/releases/tag/v2.1) | MSVC，PowerShell：`make -j $env:NUMBER_OF_PROCESSORS build` |

使用 `make install-mount-client` 将固定版本的 rclone 安装到 `~/.local/bin`。PowerShell 中使用 `make install-mount-client PYTHON=python`。选择其他目录时设置 `BINDIR`。将安装目录加入守护进程的 `PATH`。macOS 和 Linux 安装包已包含 rclone。Windows 用户需要安装 WinFsp 运行组件，并使用本地 NTFS 状态目录。

## 运行

```sh
AGENTDRIVE_DIRECTORY="$HOME/.local/share/agentdrive"
./target/debug/agentdrived init --directory "$AGENTDRIVE_DIRECTORY"
./target/debug/agentdrived serve --config "$AGENTDRIVE_DIRECTORY/agentdrive.json"
```

在另一个终端执行：

```sh
./target/debug/agentdrive tools
./target/debug/agentdrive call workspace_create --request-id create-demo --json '{"name":"demo"}'
./target/debug/agentdrive call workspace_list
```

`init` 创建配置及状态、挂载与文件交换目录。配置已存在时拒绝初始化。Dashboard 和 MCP 直接连接，无需访问令牌。守护进程默认监听 `127.0.0.1:7421`，MCP endpoint 为 `/mcp`。每个状态目录由一个守护进程使用。

通过 stdio 连接 MCP 客户端时，将可执行程序设置为 `agentdrive`，参数设置为 `["mcp"]`。可以通过 `AGENTDRIVE_ENDPOINT` 指定其他守护进程 endpoint。stdio 进程会将请求转发给正在运行的守护进程。

使用 `agentdrive tools` 查看 JSON 输入 schema。通过 MCP 调用命令工具时，请求格式为 `{ "request_id": "stable-id", "request": { ... } }`；CLI 的 `--request-id` 选项会构造该请求结构。查询工具和 `operation_cancel` 直接接收参数。`--json -` 从标准输入读取 JSON。工具响应没有错误时，CLI 返回退出码 0；工具返回错误时返回 2；传输或输入发生错误时返回 1；命令行参数解析错误也使用 2。可执行示例见 [CLI 使用](cli.zh-CN.md)，完整工具参考见 [MCP 参数与能力](mcp.zh-CN.md)。


运行 `./target/debug/agentdrive dashboard --open` 打开 Dashboard，默认进入档案室。接入已有项目目录前，在 `directory_roots` 和 `mount_roots` 中允许访问对应目录，详见[转换已有目录](integrations.zh-CN.md)。
