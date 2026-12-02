const path = require("node:path");
const fs = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { createReadStream } = require("node:fs");

const target = process.env.AGENTDRIVE_PACKAGE_PLATFORM || process.platform;
const mac = target === "darwin";
const windows = target === "win32";
const version = process.env.AGENTDRIVE_PACKAGE_VERSION;
const icon = path.join(__dirname, "resources", "agentdrive");

module.exports = {
  packagerConfig: {
    name: "AgentDrive", appBundleId: "com.opencsg.agentdrive", appVersion: version,
    executableName: mac || windows ? "AgentDrive" : "agentdrive-desktop",
    asar: true, prune: false, icon: icon + (mac ? ".icns" : windows ? ".ico" : ".png"),
    extraResource: [process.env.AGENTDRIVE_PACKAGE_BACKEND],
    ignore: (file) => Boolean(file) && !/^\/(dist(?:\/|$)|package\.json$)/.test(file),
    osxSign: mac ? { identity: "-", identityValidation: false, continueOnError: false,
      preAutoEntitlements: false, ignore: (file) => file.includes("/Resources/backend/"),
      optionsForFile: (file) => file.endsWith(".app")
        ? { entitlements: path.join(__dirname, "resources", "macos-adhoc.plist"), timestamp: "none" } : {},
    } : undefined,
  },
  makers: windows ? [] : mac ? [{ name: "@electron-forge/maker-zip" }] : [{
    name: "@electron-forge/maker-deb",
    config: { options: { bin: "agentdrive-desktop", name: "agentdrive-desktop", productName: "AgentDrive",
      icon: icon + ".png", categories: ["Development"],
      depends: ["fuse3", "libcap-ng0", "libseccomp2"], homepage: "https://github.com/OpenCSGs/csgdrive" } },
  }],
  hooks: {
    packageAfterCopy: async (_config, buildPath) => {
      const file = path.join(buildPath, "package.json");
      const pkg = JSON.parse(await fs.readFile(file, "utf8"));
      await fs.writeFile(file, JSON.stringify({ ...pkg, version }));
    },
    postMake: async (_config, results) => {
      for (const result of results) {
        for (const artifact of result.artifacts) {
          const arch = result.arch === "x64" ? "amd64" : result.arch;
          const edition = mac && process.env.CSGCLAW_TEMPLATE_DIR ? "-csgclaw" : "";
          const name = `AgentDrive-${version}-${mac ? "macos" : "linux"}-${arch}${edition}${path.extname(artifact)}`;
          const dest = path.join(process.env.AGENTDRIVE_PACKAGE_OUTPUT, name);
          const hash = createHash("sha256");
          for await (const chunk of createReadStream(artifact)) hash.update(chunk);
          await fs.copyFile(artifact, dest + ".tmp");
          await fs.rename(dest + ".tmp", dest);
          await fs.writeFile(dest + ".sha256", `${hash.digest("hex")}  ${name}\n`);
          console.log(`Created ${dest}`);
        }
      }
      return results;
    },
  },
};
