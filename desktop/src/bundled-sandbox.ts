import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export async function bundledSandbox(root: string, directory: string, config: string, preparing?: () => Promise<void>) {
  const assets = path.join(root, "sandbox");
  const manifest = path.join(assets, "csgclaw.json");
  if (!existsSync(manifest)) return undefined;
  const { sha256, version } = JSON.parse(await readFile(manifest, "utf8"));
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) || typeof version !== "string" || !version) {
    throw new Error("CSGClaw 模板清单无效，请重新解压 AgentDrive 安装包。");
  }
  const cache = path.join(directory, "templates");
  const guest = path.join(cache, sha256);
  if (!existsSync(guest)) {
    await preparing?.();
    await mkdir(cache, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(path.join(cache, ".install-"));
    try {
      const archive = path.join(assets, "csgclaw.tar.gz");
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(archive)) hash.update(chunk);
      if (hash.digest("hex") !== sha256) throw new Error("CSGClaw 模板校验失败，请重新解压 AgentDrive 安装包。");
      await promisify(execFile)("/usr/bin/tar", ["-xSzf", archive, "-C", staging]);
      await rename(staging, guest);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  const { mount_roots: roots } = JSON.parse(await readFile(config, "utf8"));
  if (!Array.isArray(roots) || !roots.length || !path.isAbsolute(roots[0])) {
    throw new Error("请在 Drive 配置的 mount_roots 中指定可用于沙盒的绝对路径。");
  }
  const mountRoot = path.join(roots[0], "sandboxes");
  await mkdir(mountRoot, { recursive: true, mode: 0o700 });
  // Leave room for the branch UUID and socket suffix in macOS Unix socket paths.
  const profile = createHash("sha256").update(directory).digest("hex").slice(0, 12);
  const settings = {
    worker: path.join(root, "bin", "agentdrive-sandbox-worker"),
    directory: path.join(homedir(), ".agentdrive", "vm", profile),
    mount_root: mountRoot,
    novnc_dir: path.join(guest, "novnc"),
    mcp_proxy: path.join(assets, "templates", "mcp-proxy.py"),
    networks: [{ mode: "nat" }, { mode: "nat" }],
    templates: [{ id: "ubuntu-csgclaw", profile: "ubuntu-csgclaw", version,
      vcpus: 3, memory_gib: 2, disk_gib: 16, image: path.join(guest, "ubuntu.ext4"), kernel: path.join(guest, "vmlinux") }],
  };
  const generated = path.join(directory, "bundled-sandbox.json");
  await writeFile(generated + ".tmp", JSON.stringify(settings, null, 2), { mode: 0o600 });
  await rename(generated + ".tmp", generated);
  return generated;
}
