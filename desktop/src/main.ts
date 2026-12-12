import { app, BrowserWindow, clipboard, dialog, Menu, session, shell } from "electron";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { initializeBackend, startBackend } from "./backend";
import { registerTemplates } from "./custom-templates";
import { destination } from "./navigation";

// Keep Electron storage and its single-instance lock on the existing profile.
const previousProfile = path.join(app.getPath("appData"), "AgentDrive");
if (!app.commandLine.hasSwitch("user-data-dir") && existsSync(previousProfile)) {
  app.setPath("userData", previousProfile);
}
app.setName("rubber");
app.enableSandbox();
const startupFile = path.join(__dirname, "renderer", "index.html");
const startupURL = pathToFileURL(startupFile).href;
const root = path.join(process.resourcesPath, "backend");
const directory = path.join(app.getPath("userData"), "drive");
const log = path.join(app.getPath("logs"), "agentdrived.log");
const notice = path.join(directory, "mount-notice.txt");
let window: BrowserWindow | undefined;
let backend: ReturnType<typeof startBackend> | undefined;
let dashboard = "";
let warning = "";
let busy = false;
let quitting = false;
let currentPage = startupURL;
let templateConfig: string | undefined;
const stopTemplates = registerTemplates(root, () => ({ window, dashboard, config: templateConfig }));

async function dependencies(): Promise<string> {
  if (process.platform === "win32") {
    // WinFsp publishes its installation directory in the 32-bit registry view.
    try {
      const { stdout } = await promisify(execFile)("reg.exe",
        ["query", "HKLM\\SOFTWARE\\WinFsp", "/v", "InstallDir", "/reg:32"], { windowsHide: true });
      const directory = stdout.match(/InstallDir\s+REG_SZ\s+(.+)/i)?.[1].trim();
      if (directory && existsSync(path.join(directory, "bin", "winfsp-x64.dll"))) return "";
    } catch { /* The registry key is absent on a fresh installation. */ }
    return app.getLocale().startsWith("zh")
      ? "分支挂载需要 WinFsp。请在开始菜单的 rubber 文件夹中选择 Install WinFsp，并按 Windows 提示完成安装。"
      : "Branch mounts require WinFsp. Open Install WinFsp in the rubber Start menu folder and follow the Windows installer.";
  }
  const { stdout } = await promisify(execFile)("/bin/sh", [path.join(root, "install.sh"), "--check"], {
    env: { ...process.env, LC_ALL: app.getLocale().startsWith("zh") ? "zh_CN.UTF-8" : "C" },
  });
  return stdout.trim();
}
function startup(params: Record<string, string>) {
  const url = new URL(startupURL);
  url.search = new URLSearchParams(params).toString();
  return url.href;
}
async function show(url: string) {
  currentPage = url;
  const target = window;
  if (!target || target.isDestroyed()) return;
  try {
    await target.loadURL(url);
  } catch (error) {
    // A closed window or a newer navigation can cancel an in-flight load.
    if (target === window && !target.isDestroyed() && currentPage === url) throw error;
  }
}
function focus() {
  if (window && !window.isDestroyed()) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return;
  }
  window = new BrowserWindow({ width: 1250, height: 820, minWidth: 680, minHeight: 460,
    title: "rubber", webPreferences: { preload: path.join(__dirname, "template-preload.js"), sandbox: true, contextIsolation: true, nodeIntegration: false } });
  window.on("closed", () => { window = undefined; });
  window.webContents.on("did-navigate-in-page", (_event, raw, mainFrame) => {
    if (!mainFrame || raw.split(/[?#]/)[0] !== startupURL) return;
    const action = new URL(raw).hash;
    if (action === "#retry" && !backend && !busy) void connect();
    if (action === "#continue" && dashboard) {
      writeFileSync(notice, warning, { mode: 0o600 });
      void show(dashboard);
    }
  });
  return show(currentPage);
}
async function connect() {
  busy = true;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 });
    const settings = await initializeBackend(root, directory, () => show(startup({ preparing: "1" })));
    if (quitting) return;
    templateConfig = settings.env.AGENTDRIVE_SANDBOX_CONFIG;
    const instance = startBackend(settings, log, app.getVersion());
    backend = instance;
    dashboard = await instance.ready;
    if (quitting) return;
    warning = await dependencies();
    const acknowledged = existsSync(notice) && readFileSync(notice, "utf8") === warning;
    await show(warning && !acknowledged ? startup({ warning }) : dashboard);
    const reason = await instance.closed;
    if (!quitting) throw new Error(reason);
  } catch (error) {
    if (backend) await backend.stop();
    backend = undefined;
    dashboard = "";
    if (!quitting) await show(startup({ error: String(error), log }));
  } finally { busy = false; }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("web-contents-created", (_event, contents) => {
    const navigate = (event: Electron.Event, url: string) => {
      const target = destination(url, dashboard);
      if (target === "internal") return;
      event.preventDefault();
      if (target === "external") void shell.openExternal(url);
    };
    contents.on("will-navigate", navigate);
    contents.on("will-redirect", navigate);
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("context-menu", (_event, params) => {
      if (!params.selectionText && !params.isEditable) return;
      const items: Electron.MenuItemConstructorOptions[] = [];
      if (params.isEditable) items.push({ role: "cut", enabled: params.editFlags.canCut });
      items.push({ role: "copy", enabled: params.editFlags.canCopy });
      if (params.isEditable) items.push({ role: "paste", enabled: params.editFlags.canPaste });
      Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(contents) ?? undefined });
    });
    contents.setWindowOpenHandler(({ url }) => {
      const target = destination(url, dashboard);
      if (target === "external") void shell.openExternal(url);
      return target === "internal"
        ? { action: "allow", overrideBrowserWindowOptions: { webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } } }
        : { action: "deny" };
    });
  });
  void app.whenReady().then(async () => {
    const trustedClipboard = (permission: string, url: string) =>
      permission === "clipboard-sanitized-write" && destination(url, dashboard) === "internal";
    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) =>
      callback(trustedClipboard(permission, details.requestingUrl)));
    session.defaultSession.setPermissionCheckHandler((_contents, permission, origin) => trustedClipboard(permission, origin));
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
      { role: "fileMenu" }, { role: "editMenu" }, { role: "viewMenu" }, { role: "windowMenu" },
      { label: "帮助", submenu: [
        { label: "检查挂载依赖", click: async () => {
          const detail = await dependencies();
          const canInstall = Boolean(detail) && process.platform === "win32";
          const { response } = await dialog.showMessageBox({ message: "挂载依赖", detail: detail || "依赖检查通过。",
            buttons: canInstall ? ["安装 WinFsp", "关闭"] : ["关闭"], cancelId: canInstall ? 1 : 0 });
          if (canInstall && response === 0) {
            const error = await shell.openPath(path.join(root, "drivers", "Install WinFsp.exe"));
            if (error) dialog.showErrorBox("无法打开 WinFsp 安装程序", error);
          }
        } },
        { label: "复制 MCP 地址", click: () => { if (dashboard) clipboard.writeText(dashboard + "/mcp"); } },
      ] },
    ]));
    await focus();
    if (!quitting) void connect();
  });
  app.on("second-instance", () => { if (app.isReady()) focus(); });
  app.on("activate", () => { if (app.isReady() && !quitting) focus(); });
  app.on("window-all-closed", () => { if (process.platform !== "darwin" && !quitting) app.quit(); });
  app.on("before-quit", (event) => {
    const instance = backend;
    if (instance) event.preventDefault();
    if (quitting) return;
    quitting = true;
    stopTemplates();
    if (!instance) return;
    for (const win of BrowserWindow.getAllWindows()) win.destroy();
    void instance.stop().then(() => {
      backend = undefined;
      app.quit();
    });
  });
}
