# 分支 Ubuntu Sandbox

分支管理页面提供创建、打开桌面、停止和重新启动功能。每个分支使用独立 Ubuntu 系统磁盘，`/workspace` 通过 virtio-fs 访问宿主机的分支挂载目录。每个虚拟机使用独立目录，挂载工具通过本机 drive-s3 读写该实例的工作区分支。实例由 agentdrived 的内部 worker 管理，Linux worker 使用 CubeSandbox hypervisor，macOS worker 使用 Apple 的 Virtualization.framework。

正常停止会等待 guest 同步文件。同步失败时实例继续运行，页面显示原因，并提供「强制停止」；输入分支名称确认后会终止进程，尚未同步的修改可能丢失。进程退出等待有超时限制。worker 异常退出后，后台检查会释放分支保护，允许卸载或切换分支；重新启动期间仍保留分支保护。

CSGClaw 的登录回调使用当前实例的 `csgclaw.<工作区>.<分支>.localhost:<AgentDrive 端口>` 地址。AgentDrive 写入实例的助手启动信息，启动脚本通过 CSGClaw 的 `--endpoint` 参数传入地址；已有实例的旧回调配置会被启动参数覆盖。更换 AgentDrive 端口后重新启动 Sandbox 即可更新。STG 登录沿用相同代理入口。

Linux x86_64 需要启用 KVM 或 PVM 并安装 FUSE 3。Mac 需要 macOS 12 或以上版本、支持虚拟化的 CPU。macOS 使用 rclone 和系统 NFS 客户端，Linux 使用 rclone 和 FUSE 3。默认模板启动需要 9 GiB 可用内存。构建模板使用 Docker。每个实例使用 4 vCPU、8 GiB 内存和 16 GiB 按需分配的系统磁盘。默认同时运行两个实例，可以通过 `max_instances` 调整数量。

## 桌面使用

在分支页面点击「Sandbox」按钮，在弹框中点击「启动 Sandbox」。启动完成后点击「打开桌面」。弹框集中展示实例状态、启动与停止操作、启动步骤、MCP 配置及使用说明；配置可以直接复制或下载为 JSON。左侧应用栏提供文件管理器、Terminal 和 Chromium。浏览器命令为 `chromium`；Terminal 的命令为 `gnome-terminal`。也可以在应用菜单中搜索应用名称。

当前分支自动挂载到 Ubuntu 的 `/workspace`。桌面上的 `AgentDrive` 文件夹入口指向该目录。在终端执行 `cd /workspace` 即可操作当前分支文件。`/home/user` 是 Ubuntu 的个人目录，需要进入分支的文件应保存到 `/workspace`。实例始终绑定创建时的分支，在网页选择其他分支不会改变已有实例的挂载。

模板预装 GNOME Image Viewer（`eog`）。在文件管理器中双击 PNG、JPEG 等图片，或执行 `xdg-open /workspace/example.png`，即可在桌面查看图片。默认打开方式写入 `/etc/xdg/mimeapps.list`；用户可以在文件属性中选择其他应用。已有实例保留自己的系统磁盘，需要在实例中安装 `eog` 或重新创建实例才能获得新增程序。

## Agent 与 MCP

模板安装 `xdg-utils`，桌面启动时为用户配置 Chromium 为 HTTP、HTTPS 和 HTML 的默认应用。在桌面终端执行 `xdg-open https://example.com` 即可打开网页。

桌面浏览器使用官方 Linux 构建。AMD64 使用 Chromium，ARM64 使用 Chrome for Testing，共用 `chromium` 命令。版本与 SHA-256 分别记录在 `sandbox/templates/chromium.json` 和 `sandbox/templates/chromium-arm64.json`，构建模板时校验下载内容。该构建需要随模板更新。程序以桌面用户身份运行，并保留 Chromium 自身的进程隔离。模板包含 `fonts-noto-cjk` 和 `fonts-noto-color-emoji`，支持中文与表情显示。

当前桌面会话通过脚本启动，Chromium 使用 `basic` 凭据存储，以便直接启动浏览器。该模式没有系统密钥环提供的独立凭据加密；实例系统磁盘需要按用户数据保护。

中文和表情输入使用桌面 MCP 的 `paste_text`：通过 `get_app_state` 和 `click` 选中输入框，使用 `list_windows` 返回的 `window_id`，然后传入文本。此工具更新 Sandbox 剪贴板，由 computer-use-linux 确认窗口焦点后发送粘贴快捷键。输入完成后读取输入框核对内容。`Ctrl+T` 可以创建标签页，网页按钮可以通过元素信息或坐标点击。

桌面 MCP 初始化响应，以及 `list_apps`、`get_app_state` 的工具描述，会附带当前实例检查到的浏览器命令、URL 入口、分支挂载和网络配置。客户端读取工具列表即可获得这些信息。`list_apps` 返回运行中的应用；Agent 根据环境信息打开浏览器，其他已安装应用通过桌面应用菜单查找，操作后检查窗口、页面内容和截图。

启动页面显示准备分支目录、准备系统磁盘、启动 Ubuntu、等待桌面四个步骤。就绪检查确认 `/workspace` 挂载、窗口管理器和 VNC 连接；浏览器、字体和工具由模板构建及端到端测试验证。启动失败时，页面显示最近一次检查的原因。

Sandbox 对外提供一个统一 MCP 入口，内部运行 computer-use-linux 和 Playwright MCP。沿用 `ubuntu_desktop` 配置名称，现有客户端无需增加条目。当前提供 20 个桌面工具、25 个浏览器工具以及 `sandbox_tools_status`，总计 46 个工具。

- `browser_*`：网页导航、标签页、页面快照、点击、填写表单和下载。
- 原有桌面工具：截图、键盘鼠标、终端和系统窗口，名称保持不变。
- `sandbox_tools_status`：检查内部服务连接状态和工具数量。

宿主机只需要以下一份 stdio MCP 配置。页面「MCP 配置」可以直接复制本分支的实际配置：

```json
{
  "mcpServers": {
    "ubuntu_desktop": {
      "command": "python3",
      "args": [
        "/absolute/path/csgdrive/sandbox/templates/mcp-proxy.py",
        "--socket",
        "/absolute/path/agentdrive/sandboxes/BRANCH_ID/vsock.sock"
      ]
    }
  }
}
```

`mcp-proxy.py` 将标准输入输出连接到实例的 vsock 端口 7000，再由 `gateway.mjs` 分发工具请求。需要在运行 AgentDrive 的同一台主机、同一用户下执行。Sandbox 必须已启动；更新或重新启动实例后，在 Agent 客户端重新连接这一份 MCP 配置即可刷新工具列表。模型账号与 API Key 由 Agent 客户端管理。

Chromium 在 Ubuntu 的 `DISPLAY=:0` 运行，用户目录固定为 `/home/user/.config/agentdrive-chromium`。首次更新时复制已有 Chromium 用户目录，保留原目录。桌面图标、`chromium`、`xdg-open` 和 Playwright MCP 共用这个浏览器。调试接口仅监听 guest 内的 `127.0.0.1:9222`，Agent 通过统一 MCP 入口操作浏览器。MCP 断开会释放工具子进程，保留 Chromium 与已打开标签页。

浏览器默认下载目录为 `/workspace/Downloads`，Playwright 输出目录也设置在此处，下载内容会直接进入当前分支。输出文件不启用自动删除。Playwright 操作时网页会在 VNC 中变化；系统鼠标指针移动由桌面工具控制。多个客户端共享同一桌面，操作时需要协调输入。

可以给 Agent 下达：「打开 Python 官网，新建标签页，点击指定按钮，并将下载文件保存到当前分支。」安装在 Ubuntu 内的 Agent 可以直接启动 `/usr/local/bin/node /opt/agentdrive-mcp/gateway.mjs` 连接相同工具入口。

内部服务在 `sandbox/templates/mcp/providers.json` 注册。新增服务时填写 `id`、`command`、`args`，用 `prefix` 区分工具名称，再安装对应程序并构建模板。Agent 的配置保持不变，重新连接后获得新的工具列表。工具名称冲突会明确报错，单个服务断开时其他服务仍可使用。当前统一入口合并 MCP tools，转发原始参数、结构化结果、图片和工具错误，支持分页工具列表、请求取消及连接清理。

## 构建

在 Linux 上安装 Rust，以及发行版的 `libseccomp-dev`、`libcap-ng-dev`。构建命令：

```bash
cargo build --release -p agentdrived -p agentdrive
make -j "$(nproc)" sandbox-worker
```

Linux worker 使用 `sandbox/hypervisor` 中的本地源码，通过独立 Cargo workspace 构建。源码来自 CubeSandbox commit `4411c96ba8658a959de34693f54f4918db2a432f`，原文件、PVM/KVM 支持及内置 virtio-fs 实现均保留。来源、文件校验值和许可证位于该目录，`make sandbox-verify` 检查来源记录、worker 编译和模板相关测试。linux-loader 固定为 0.13.0。

Ubuntu 模板继续基于腾讯的 `ghcr.io/tencentcloud/cubesandbox-base:2026.16` 镜像。使用 `CUBE_BASE_IMAGE` 可以指定同一镜像的内部镜像仓库地址。桌面文件来源和修改记录见 `sandbox/templates/SOURCES.md`，该说明及上游许可证随模板安装到 `/usr/share/doc/agentdrive-sandbox/`。

Ubuntu 模板安装 computer-use-linux 0.7.53，下载文件使用 SHA-256 验证。Playwright MCP 固定为 0.0.85，MCP SDK 固定为 1.32.2；Node.js 构建镜像固定 digest，npm 依赖通过 package-lock.json 和 npm ci 安装。

准备与导入的 hypervisor 兼容的 KVM 内核，以及需要使用 PVM 时对应的内核。使用下列命令构建模板，输出目录需要尚未存在：

```bash
sandbox/templates/build-image.sh /absolute/path/template /absolute/path/vmlinux
```

构建脚本生成 `kernels.json`，记录 KVM/PVM 内核文件的 SHA-256；内核源码、配置及许可证资料需要随部署产物保存。系统磁盘直接启动 guest-init.sh，guest helper 通过 vsock 提供桌面连接、截图检查、文件刷新和 MCP 标准输入输出。

CSGClaw 模板通过 `sandbox/templates/build-assistant-image.sh` 在本地构建的 `agentdrive-ubuntu:local` 上增加助手。先完成桌面模板构建，再执行助手构建脚本。更新部署时切换模板路径和版本；已有实例保留原系统磁盘，新建实例使用新模板。替换 worker 后需要重启服务及实例。

使用支持 `serve --shared-drive-fd` 的 CSGClaw 构建模板时，可以在客户机的 `/etc/agentdrive-runtime.json` 中设置 `"shared_drive": true`。能够打开这个分支助手的成员可以从助手窗口访问沙盒内已登录账号的云盘。每个沙盒通过独立的 Unix socket 连接助手。

### macOS 构建与配置

安装 Xcode Command Line Tools 和 Rust。使用 Docker Desktop 构建模板，使用 Homebrew 安装用户态 IPv4 网络需要的库。以下命令在仓库根目录执行。

```bash
brew install go libslirp pkgconf
make install-mount-client
make -j "$(sysctl -n hw.ncpu)" sandbox-worker
cargo build --release -p agentdrived -p agentdrive
bash sandbox/templates/build-image.sh /absolute/path/template /absolute/path/native-linux-kernel
bash sandbox/templates/build-assistant-image.sh /absolute/path/assistant-template /absolute/path/native-linux-kernel
```

Apple Silicon 使用未压缩的 ARM64 Linux `Image` 和 ARM64 系统盘。Intel Mac 使用 x86_64 Linux `bzImage` 和 AMD64 系统盘。构建脚本按主机架构选取浏览器、桌面工具和助手。直接启动系统盘时，内核需要内置 ext4、devtmpfs、virtio PCI、block、console、net、virtio-fs 和 virtio-vsock 驱动。安装的 worker 带有 `com.apple.security.virtualization` 签名权限。Apple Silicon 上已验证使用 Docker Desktop 随附的 ARM64 内核。安装包包含 `/Applications/Docker.app/Contents/Resources/linuxkit/kernel` 时，可以将这个路径传给两个模板构建命令。

配置沿用下方示例中的模板、实例、挂载和 noVNC 路径。Mac 的 `worker` 填写仓库中 `target/release/agentdrive-sandbox-worker` 的绝对路径，`kernel` 填写构建脚本输出的 `vmlinux`。实例目录应使用较短的绝对路径，以便分支的 Unix socket 路径符合系统长度限制。

省略 `networks` 时实例保持离线，桌面、工作区和 MCP 通过 virtio-fs 与 vsock 工作。需要两个实例同时访问公网时，配置如下。每个 worker 的 IPv4 网络相互独立，只转发发往公网的流量，阻止访问宿主机和私有地址。可通过每项的 `dns` 指定公网 IPv4 DNS 服务器。

```json
{ "networks": [{"mode": "nat"}, {"mode": "nat"}] }
```

使用现有模板验证 macOS 实例的创建、同步停止、重新启动和删除时，测试会创建临时的实例目录和共享目录。

```bash
AGENTDRIVE_TEST_SANDBOX_CONFIG=/absolute/path/runtime.json \
  make -j "$(sysctl -n hw.ncpu)" test CARGO_FLAGS='--locked -p agentdrived -- native_vm_lifecycle --ignored'
```

## 启动配置

在 Linux 上启动 Sandbox 时，AgentDrive 检查宿主机已经加载的内核模块：存在 `kvm_pvm` 时使用 PVM，否则在存在 `kvm` 时使用 KVM。宿主机需要预先启用对应模块；程序不会安装宿主机内核或重新启动电脑。

内核选择使用配置中 `kernel` 所在目录的 `vmlinux-bm`（KVM）或 `vmlinux-pvm`（PVM）。KVM 兼容旧配置中的内核文件；PVM 必须提供 `vmlinux-pvm`，缺少文件时启动会返回明确错误。内核目录应当提供与 worker 兼容的两个版本。构建脚本自动复制输入内核同目录的 `vmlinux-pvm`，也可以使用第三个参数指定 PVM 内核文件。

已有 Sandbox 保留系统盘、模板版本、资源和助手数据。启动时按照模板 ID 查找当前部署配置中的内核位置，再根据宿主机模式选择内核；已保存的 `template.json` 中的内核路径不会限制模式切换。已经移除的模板使用保存路径所在目录查找内核。运行中的 Sandbox 在下次启动时应用变化。实际使用的内核记录在实例 `vm.json` 的 `payload.kernel` 和服务日志中。

配置了 `templates` 列表时，新沙盒可以使用列表中的模板和在 rubber 中创建的自定义模板。列表中的第一项是默认模板。仅配置顶层 `image` 和 `kernel` 的旧部署仍可使用原有镜像。

以下是 Linux 配置示例，全部路径使用绝对路径：

```json
{
  "worker": "/absolute/path/csgdrive/sandbox/worker/target/release/agentdrive-sandbox-worker",
  "kernel": "/absolute/path/template/vmlinux",
  "image": "/absolute/path/template/ubuntu.ext4",
  "directory": "/absolute/path/agentdrive/sandboxes",
  "mount_root": "/absolute/path/agentdrive/mounts",
  "novnc_dir": "/absolute/path/template/novnc",
  "mcp_proxy": "/absolute/path/csgdrive/sandbox/templates/mcp-proxy.py",
  "max_instances": 2,
  "networks": [
    {"tap": "adsb0", "guest_ip": "172.30.80.2", "gateway": "172.30.80.1", "dns": ["223.5.5.5", "1.1.1.1"]},
    {"tap": "adsb1", "guest_ip": "172.30.80.6", "gateway": "172.30.80.5", "dns": ["223.5.5.5", "1.1.1.1"]}
  ]
}
```

Linux 主机使用以下命令准备外网接口，参数为运行 agentdrived 的用户 UID：

```bash
sudo bash sandbox/templates/prepare-network.sh "$(id -u)"
```

脚本创建 `adsb0` 和 `adsb1`，使用 `172.30.80.0/29` 地址范围。运行前应确认该范围未被其他网络使用。每个运行中的实例占用一个接口，停止后释放接口。接口由普通用户打开，网络参数通过内核命令行传给 Ubuntu，启动时配置地址、默认路由和 DNS。省略 `networks` 时实例保持离线；配置了网络但接口不可用时，页面显示启动错误。

转发规则允许实例访问公网及接收响应，阻止访问宿主机、私有网络和其他实例。主机重新启动后需要重新运行准备脚本，或者将脚本配置为 systemd 启动服务。新建实例使用当前模板；已有系统磁盘需要在停止状态下更新所需程序和配置。

`mount_root` 必须位于 AgentDrive 配置的 `mount_roots` 内。Linux 运行用户需要访问对应的虚拟化设备与 `/dev/fuse`。

文件共享和助手会使用较多文件句柄。通过 systemd 运行时，在服务的 `[Service]` 中设置 `LimitNOFILE=65536`；通过终端启动时，执行 `ulimit -n 65536`。worker 继承该限制。上限过低会导致 `Too many open files`，影响桌面和 MCP 连接。

```bash
AGENTDRIVE_SANDBOX_CONFIG=/absolute/path/sandbox.json \
  target/release/agentdrived serve --config /absolute/path/agentdrive.json
```

打开分支管理页面，点击所需分支的「Sandbox」，在弹框中点击「启动 Sandbox」。启动步骤依次展示准备当前分支目录、准备 Ubuntu 系统磁盘、启动 Ubuntu 实例、等待桌面启动。进度来自后台实际状态，启动期间持续更新；失败时保留具体步骤和原因，并提供重试入口。实例确认窗口管理器、VNC 连接和分支挂载就绪后显示「打开桌面」。页面切换分支不会改变实例绑定。浏览器使用宿主机上的 noVNC 静态文件，guest 仅提供桌面 WebSocket 数据。

运行中的 Sandbox 会阻止关联挂载被卸载、重新绑定或通过版本恢复替换。停止操作等待 guest 刷新文件，停止 worker，并调用 AgentDrive 保存流程。停止后系统磁盘继续保留。守护进程重新启动后，已有实例显示停止状态，可继续使用原系统磁盘启动。

## 验证

以下脚本通过 guest 内的 computer-use-linux MCP 打开 gedit，输入验证内容，通过 Ctrl+S 保存，然后从宿主机分支挂载读取文件并比对内容。脚本创建独立文件名，保存截图和 MCP 调用记录：

```bash
python3 tests/sandbox/desktop_probe.py \
  --socket /absolute/path/sandboxes/BRANCH_ID/vsock.sock \
  --mount /absolute/path/agentdrive/mounts/BRANCH_ID \
  --artifacts /absolute/path/verification
```

## 当前支持范围

已接入本地分支创建、桌面访问、文件共享、停止与重新启动。远端分支需要已经取得本机写入权限。实例通过 vsock 连接宿主机，通过配置的 IPv4 网络访问外网。Ubuntu 模板包含 Chromium 浏览器。宿主机 MCP 客户端通过 `mcp-proxy.py` 连接内部 vsock 端口 7000。用户接管输入控制和跨主机迁移尚未提供。

实例状态保存在各实例目录，操作执行期间由 agentdrived 管理。当前创建请求等待启动结果返回。Ubuntu 图形应用中尚未保存的编辑内容需要用户保存后再停止实例。

完整浏览器端到端测试会创建独立工作区，通过页面创建分支和实例，验证桌面、MCP 文件保存、分支隔离及停止后重新启动。启用 `networks` 时，还会通过 computer-use-linux 验证首次启动和重新启动后的 HTTPS 网页访问。测试结束后停止测试实例，保留验证文件和记录：

```bash
node tests/sandbox/e2e.cjs
```

默认连接 `http://127.0.0.1:17421`，可以使用 `AGENTDRIVE_E2E_URL` 和 `AGENTDRIVE_SANDBOX_CONFIG` 指定测试环境。

通过 computer-use-linux 操作浏览器地址栏、读取网页内容并保存截图：

```bash
python3 tests/sandbox/network_probe.py \
  --socket /absolute/path/sandboxes/BRANCH_ID/vsock.sock \
  --artifacts /absolute/path/network-verification
```

## 沙盒管理页面

侧边栏「沙盒」打开 `/sandboxes`，仅显示当前工作区的本机沙盒。切换工作区后，实例列表和数量统计随之更新。支持状态和分支名称筛选，提供启动、停止、打开桌面，以及启动步骤与 MCP 配置。点击「创建沙盒」打开弹框，工作区固定为当前工作区，选择尚未创建沙盒的可写分支和模板，点击「创建并启动」后直接显示启动进度。模板由所有工作区共用，本机运行上限按所有工作区的运行实例合计检查。弹框会提示没有可用分支或运行实例达到上限的情况。

「模板内容」显示当前配置模板的系统、桌面、浏览器、字体、工具版本及资源配置。构建镜像时从已安装的软件生成清单，`build-image.sh` 将清单输出到系统镜像旁边的 `ubuntu.template.json`。运行时按照镜像文件名读取同目录的 `.template.json` 文件；没有清单时，页面明确提示详情尚未提供。已有实例继续使用原系统磁盘，模板清单描述新建实例使用的模板。

`GET /api/sandboxes` 返回实例目录与模板信息，使用现有工作区和分支权限检查。模板清单不包含宿主机文件路径或 MCP 配置。

## 统一 MCP 端到端验证

验证脚本从 AgentDrive API 获取单个 MCP 配置，通过同一连接调用浏览器和桌面工具。检查外网网页、新标签页、页面按钮、VNC 桌面截图、下载文件内容以及 MCP 重连后的标签页。测试页面使用唯一文件名，结束后删除页面文件，下载证明保留在当前分支的 Downloads 目录。

```bash
python3 tests/sandbox/playwright_probe.py \
  --workspace WORKSPACE_ID --branch BRANCH_ID \
  --mount /absolute/path/agentdrive/mounts/BRANCH_ID \
  --artifacts /absolute/path/verification
```

统一入口和通信通道的自动化测试：

```bash
npm ci --prefix sandbox/templates/mcp --ignore-scripts
node --test tests/sandbox/mcp-gateway.test.mjs
python3 -m unittest discover -s tests/sandbox -p 'test_*.py'
```

### 删除 Sandbox

沙盒页面的实例卡片和分支页面的 Sandbox 弹框均提供“删除 Sandbox”。运行中的实例需要先停止；已停止或启动失败的实例可以删除。确认弹框展示工作区、分支和删除范围，并要求输入完整分支名称。

删除会清除该实例的 Ubuntu 系统磁盘、安装的软件、浏览器登录状态及实例日志。AgentDrive 分支、版本历史、挂载目录以及 `/workspace` 中的文件（包括 `Downloads`）全部保留。后续启动使用当前模板创建新的系统磁盘。

接口为 `POST /api/workspaces/{workspace}/branches/{branch}/sandbox/delete`，JSON 请求体为 `{"confirm_branch":"分支 UUID"}`。接口检查管理权限和分支归属，拒绝删除正在运行或正在启动的实例，并在删除前保存仍然挂载的分支文件。重复删除同一实例可以安全重试。原有 `DELETE /api/workspaces/{workspace}/branches/{branch}/sandbox` 仍用于停止实例。

### 启动就绪检查

启动页面展示四个步骤：准备分支目录、准备 Ubuntu 系统磁盘、启动 Ubuntu 实例、等待桌面启动。就绪检查只确认 GNOME 会话、窗口管理器、VNC 和 noVNC 服务以及 `/workspace` 挂载。启动期间跳过浏览器、字体和 MCP 软件检查，也不执行截图或预先打开 Chromium。桌面辅助功能在模板中默认启用，Playwright 连接时按需打开共用的 Chromium。软件功能通过模板验证脚本单独测试。

启动 Sandbox 时，已有分支挂载处于 `recovery_required` 或 `suspended` 状态会自动尝试恢复，继续使用原目录和持久化配置。首次挂载失败后，“恢复挂载”会继续该 Sandbox 原有的挂载请求，并使用已选模板。删除 Sandbox 会取消它尚未完成的首次挂载请求。

恢复流程检查挂载所属用户、分支版本及本机目录状态；存在未完成的分支操作时，需要先在挂载管理中处理该操作。挂载失败会显示目录和具体原因，页面提供“恢复挂载”按钮，处理问题后点击即可重新恢复并继续启动 Ubuntu。无法确认本机挂载身份时保留 `recovery_required` 状态。

Linux 和 macOS 使用挂载 ID 和 generation 生成 S3 bucket 别名。恢复时会核对目录、文件系统类型和别名。macOS 使用该别名作为 NFS 导出路径，并通过当前用户专用的 Unix socket 检查 rclone。切换桌面分支保留虚拟机的独立挂载目录。


## Ubuntu GNOME 与 CSGClaw

`ubuntu-csgclaw` 模板在现有 GNOME 镜像中预装 CSGClaw v0.10.0 完整发布包，包括 Web UI 与 Agent 执行程序。发布包 SHA-256 在构建脚本中校验，模型凭据不写入模板。需要已经构建的 `agentdrive-ubuntu:local` 基础镜像：

```bash
bash sandbox/templates/build-assistant-image.sh /absolute/path/ubuntu-csgclaw /absolute/path/vmlinux
```

在 `AGENTDRIVE_SANDBOX_CONFIG` 文件中添加以下 `templates` 条目，重新启动 AgentDrive：

```json
{
  "templates": [{
    "id": "ubuntu-csgclaw",
    "version": "csgclaw-v0.10.0-gnome-1",
    "profile": "ubuntu-csgclaw",
    "image": "/absolute/path/ubuntu-csgclaw/ubuntu.ext4",
    "kernel": "/absolute/path/ubuntu-csgclaw/vmlinux",
    "vcpus": 4,
    "memory_gib": 8,
    "disk_gib": 16
  }]
}
```

在「模板内容」选择 Ubuntu Desktop + CSGClaw，或在创建沙盒时选择该模板。每个实例记录创建时的模板及版本，重新启动使用原系统磁盘。现有普通 Ubuntu 实例继续使用原模板；可以在新分支创建带助手的沙盒。

「打开助手」进入 CSGClaw 完整 Web UI 的新建任务页面，并选中 `agentdrive`。助手工作目录为 `/workspace`，默认接入一份 `ubuntu_desktop` MCP，包含桌面与浏览器工具。无需打开 VNC，聊天即可操作当前分支文件和 Chromium。首次使用需要在 CSGClaw 的模型设置中配置可用模型；程序会在模型配置完成后自动创建分支助手及聊天身份。模型配置、助手与聊天记录保存在实例目录旁的 `assistant-state/BRANCH_ID/csgclaw` 中，独立于分支内容和系统磁盘。

Web UI 使用 `csgclaw.WORKSPACE_ID.BRANCH_ID.localhost:AGENTDRIVE_PORT` 地址。AgentDrive 校验分支权限和请求来源，通过 vsock 转发 HTTP、聊天流和 WebSocket。每个分支使用独立浏览器来源。当前入口供同一台主机使用，Ubuntu 的助手端口保持监听 `127.0.0.1:18080`。

## 分支代理配置

沙盒详情中的「代理配置」接受 HTTP 代理地址，支持通过 CONNECT 访问 HTTPS。地址由宿主机解析，例如 `http://127.0.0.1:7890` 可以使用宿主机上的代理。代理地址需要不含账号、密码、路径和查询参数；留空表示直接联网。保存后在下次启动沙盒时生效，正在进行的任务不会被自动中断。

AgentDrive 通过实例专用 vsock 端口 18081 转发到配置的代理。Ubuntu 中的代理入口为 `127.0.0.1:18081`；CSGClaw 继承 `HTTP_PROXY`、`HTTPS_PROXY`，Chromium 使用 `--proxy-server`。本地 CSGClaw、MCP 和 CDP 连接保持使用回环地址。代理设置存放在宿主机 `proxy-settings/BRANCH_ID.json`，该目录不共享给 Ubuntu。停止沙盒会终止对应的代理转发任务。

删除沙盒保留 `/workspace` 分支文件、助手状态和代理设置；同一分支重新创建带助手的沙盒后可继续使用。助手状态包含模型凭据及聊天内容，管理这些数据时应与本机账号数据采用相同的访问权限。

### Apple Silicon 离线桌面包

在 Apple Silicon Mac 上使用 `build-assistant-image.sh` 构建模板。默认读取 `target/ubuntu-csgclaw`，其他目录可以通过 `CSGCLAW_TEMPLATE_DIR` 指定。模板目录下的 `kernel-source/` 可存放配套内核的构建配置、源码信息和许可证，打包时会一并复制。

```sh
make -j8 package-macos-csgclaw
```

生成的 `rubber-<version>-macos-arm64-csgclaw.zip` 包含 Ubuntu Desktop + CSGClaw 系统盘、匹配的内核、noVNC 和宿主机网络库。首次打开 App 会校验模板，解压到当前用户的 Drive 数据目录，并配置沙盒。后续启动复用已解压的模板。显式设置的 `AGENTDRIVE_SANDBOX_CONFIG` 或数据目录中的 `sandbox.json` 优先。

### 在桌面应用中创建模板

在 rubber 的「沙盒 → 模板内容」中选择 CSGClaw 基础模板，点击「从此模板创建」。输入名称、CPU 核数和内存容量（GiB），选择 GitHub Release 或本地 Linux 二进制。发布包会按沙盒架构筛选并验证 SHA-256。本地构建可同时选择配套的 `csgclaw-cli`。应用在独立系统盘上启动助手，验证成功后即可使用新模板创建沙盒。共享云盘的可用状态会显示在创建结果中。
