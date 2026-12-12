import { contextBridge, ipcRenderer } from "electron";

if (process.isMainFrame && location.protocol === "http:" && /^127\./.test(location.hostname) && process.platform !== "win32") {
  contextBridge.exposeInMainWorld("rubberTemplates", {
    onProgress: (callback: (message: string) => void) => {
      const handle = (_event: unknown, message: string) => callback(message);
      ipcRenderer.on("template:progress", handle);
      return () => { ipcRenderer.removeListener("template:progress", handle); };
    },
    limits: () => ipcRenderer.invoke("template:limits"),
    releases: (page: number) => ipcRenderer.invoke("template:releases", page),
    choose: () => ipcRenderer.invoke("template:choose"),
    create: (request: unknown) => ipcRenderer.invoke("template:create", request),
  });
}
