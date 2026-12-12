import { BrowserWindow, dialog, ipcMain, IpcMainInvokeEvent } from "electron";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

type Context = { window?: BrowserWindow; dashboard: string; config?: string };
type TemplateRequest = {
  name: string; base: string; cpu: number; memory: number;
  source: "local" | "release"; tag?: string; binary?: string; cli?: string;
};

export function registerTemplates(root: string, context: () => Context) {
  const script = path.join(root, "sandbox", "templates", "custom-template.py");
  const selections = new Map<string, string>();
  const maxMemory = Math.max(0, Math.floor(os.totalmem() / 2 ** 30) - 1);
  let building = false;
  const controller = new AbortController();
  function trusted(event: IpcMainInvokeEvent) {
    const state = context();
    const frame = event.senderFrame;
    if (!state.config || !state.window || event.sender !== state.window.webContents || !frame ||
        frame !== event.sender.mainFrame || new URL(frame.url).origin !== state.dashboard) {
      throw new Error("仅本机桌面应用可以管理模板");
    }
    return { window: state.window, config: state.config };
  }
  function run(args: string[], input?: object, progress?: (message: string) => void) {
    return new Promise<unknown>((resolve, reject) => {
      const child = execFile("python3", [script, ...args], { signal: controller.signal },
        (error, stdout, stderr) => {
          if (error) return reject(new Error(stderr.trim().split("\n").pop() || error.message));
          try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
        });
      if (progress) child.stderr?.on("data", (data: string) => {
        const message = data.trim().split("\n").pop();
        if (message?.startsWith("正在")) progress(message);
      });
      child.stdin?.on("error", () => { /* execFile reports early process exit. */ });
      child.stdin?.end(input && JSON.stringify(input));
    });
  }
  ipcMain.handle("template:limits", event => {
    trusted(event);
    return { cpu: os.cpus().length, memory: maxMemory, arch: process.arch === "arm64" ? "ARM64" : "AMD64" };
  });
  ipcMain.handle("template:releases", (event, page: number) => {
    trusted(event);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000) throw new Error("版本列表页码无效");
    return run(["releases", String(page)]);
  });
  ipcMain.handle("template:choose", async event => {
    const state = trusted(event);
    const result = await dialog.showOpenDialog(state.window, { title: "选择 Linux 二进制文件", properties: ["openFile"] });
    if (result.canceled || !result.filePaths.length) return null;
    const filename = result.filePaths[0], id = randomUUID();
    selections.set(id, filename);
    return { id, name: path.basename(filename) };
  });
  ipcMain.handle("template:create", async (event, request: TemplateRequest) => {
    const { config } = trusted(event);
    if (building) throw new Error("已有模板正在创建");
    if (request.source !== "local" && request.source !== "release") throw new Error("CSGClaw 来源无效");
    if (request.source === "local" && (!selections.has(request.binary || "") || (request.cli && !selections.has(request.cli)))) {
      throw new Error("请重新选择 Linux 二进制文件");
    }
    building = true;
    try {
      return await run(["create", config], {
        name: request.name, base: request.base, cpu: request.cpu, memory: request.memory, source: request.source,
        tag: request.tag, binary: selections.get(request.binary || ""), cli: selections.get(request.cli || ""), max_memory: maxMemory,
      }, message => {
        if (!event.sender.isDestroyed() && event.senderFrame?.url && new URL(event.senderFrame.url).origin === context().dashboard) {
          event.senderFrame.send("template:progress", message);
        }
      });
    } finally { building = false; }
  });
  return () => controller.abort();
}
