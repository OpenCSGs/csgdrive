import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

export async function initializeBackend(root: string, directory: string) {
  const config = process.env.AGENTDRIVE_DESKTOP_CONFIG || path.join(directory, "agentdrive.json");
  const bin = path.join(root, "bin");
  const executable = path.join(bin, "agentdrived");
  if (!process.env.AGENTDRIVE_DESKTOP_CONFIG && !existsSync(config)) {
    await promisify(execFile)(executable, ["init", "--directory", directory, "--listen", "127.0.0.1:0"]);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: [bin, process.env.PATH].filter(Boolean).join(path.delimiter) };
  const sandbox = path.join(directory, "sandbox.json");
  if (!env.AGENTDRIVE_SANDBOX_CONFIG && existsSync(sandbox)) env.AGENTDRIVE_SANDBOX_CONFIG = sandbox;
  return { executable, config, env };
}

export function startBackend(settings: Awaited<ReturnType<typeof initializeBackend>>, log: string, version: string) {
  const fd = openSync(log, "a", 0o600);
  const child = (() => {
    try {
      return spawn(settings.executable, ["serve", "--desktop", "--config", settings.config],
        { env: settings.env, stdio: ["pipe", "pipe", fd] });
    } finally { closeSync(fd); }
  })();
  // Node types cannot infer the two pipes when stderr is a numeric log descriptor.
  const input = child.stdin!;
  const output = child.stdout!;
  const closed = new Promise<string>((resolve) => {
    child.once("error", (error) => resolve(error.message));
    child.once("close", (code, signal) => resolve(`agentdrived exited (${signal ?? code}).`));
  });
  input.on("error", () => { /* The close event reports daemon termination. */ });
  const ready = new Promise<string>((resolve, reject) => {
    const lines = createInterface({ input: output });
    const timer = setTimeout(() => reject(new Error("Timed out waiting for agentdrived.")), 120_000);
    lines.once("line", (line) => {
      clearTimeout(timer);
      try {
        const message = JSON.parse(line);
        const url = new URL(message.url);
        if (message.type !== "ready" || message.pid !== child.pid || message.version !== version ||
            url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || !url.port || url.href !== url.origin + "/") {
          throw new Error("Invalid response from the bundled agentdrived.");
        }
        resolve(url.origin);
      } catch (error) { reject(error); }
    });
    void closed.then((reason) => { clearTimeout(timer); lines.close(); reject(new Error(reason)); });
  });
  return { ready, closed, stop: () => { if (!input.writableEnded) input.end(); return closed; } };
}
