import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { isIPv4 } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import { bundledSandbox } from "./bundled-sandbox";

export async function initializeBackend(root: string, directory: string, preparing?: () => Promise<void>) {
  const config = process.env.AGENTDRIVE_DESKTOP_CONFIG || path.join(directory, "agentdrive.json");
  const bin = path.join(root, "bin");
  const windows = process.platform === "win32";
  const executable = path.join(bin, windows ? "agentdrived.exe" : "agentdrived");
  if (!process.env.AGENTDRIVE_DESKTOP_CONFIG && !existsSync(config)) {
    await promisify(execFile)(executable, ["init", "--directory", directory, "--listen", "127.0.0.1:0"], { windowsHide: true });
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Windows passes only one spelling of Path to a child process.
  const pathKey = windows ? Object.keys(env).find(key => key.toUpperCase() === "PATH") || "Path" : "PATH";
  env[pathKey] = [bin, env[pathKey]].filter(Boolean).join(path.delimiter);
  const sandbox = path.join(directory, "sandbox.json");
  if (!env.AGENTDRIVE_SANDBOX_CONFIG) {
    const selected = existsSync(sandbox) ? sandbox : await bundledSandbox(root, directory, config, preparing);
    if (selected) env.AGENTDRIVE_SANDBOX_CONFIG = selected;
  }
  return { executable, config, env };
}

export function startBackend(settings: Awaited<ReturnType<typeof initializeBackend>>, log: string, version: string) {
  const fd = openSync(log, "a", 0o600);
  const child = (() => {
    try {
      return spawn(settings.executable, ["serve", "--desktop", "--config", settings.config],
        { windowsHide: true, env: settings.env, stdio: ["pipe", "pipe", fd] });
    } finally { closeSync(fd); }
  })();
  // Node types cannot infer the two pipes when stderr is a numeric log descriptor.
  const input = child.stdin!;
  const output = child.stdout!;
  const closed = new Promise<string>((resolve) => {
    child.once("error", (error) => resolve(error.message));
    child.once("exit", (code, signal) => resolve(`agentdrived exited (${signal ?? code}).`));
  });
  input.on("error", () => { /* A daemon that already exited can close stdin during stop. */ });
  const ready = new Promise<string>((resolve, reject) => {
    const lines = createInterface({ input: output });
    const timer = setTimeout(() => reject(new Error("Timed out waiting for agentdrived.")), 120_000);
    lines.once("line", (line) => {
      clearTimeout(timer);
      try {
        const message = JSON.parse(line);
        const url = new URL(message.url);
        const loopback = url.hostname === "[::1]" || (isIPv4(url.hostname) && url.hostname.startsWith("127."));
        if (message.type !== "ready" || message.pid !== child.pid || message.version !== version ||
            url.protocol !== "http:" || !loopback || url.port === "0" || url.href !== url.origin + "/") {
          throw new Error("Invalid response from the bundled agentdrived.");
        }
        resolve(url.origin);
      } catch (error) { reject(error); }
    });
    void closed.then((reason) => {
      clearTimeout(timer);
      lines.close();
      output.destroy();
      reject(new Error(reason));
    });
  });
  return { ready, closed, stop: () => { if (!input.writableEnded) input.end(); return closed; } };
}
