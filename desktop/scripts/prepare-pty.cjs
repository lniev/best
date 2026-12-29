// node-pty 1.1.0 ships its signed macOS helper without the executable bit.
// Replace a private copy rather than chmod a pnpm store hard link.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

if (process.platform === "darwin") {
  const root = path.dirname(require.resolve("node-pty/package.json"));
  const helper = path.join(root, "prebuilds", "darwin-" + process.arch, "spawn-helper");
  const info = fs.lstatSync(helper);
  if (!info.isFile()) throw new Error("Missing PTY helper");
  if (!(info.mode & 0o100)) {
    const copy = helper + "." + randomUUID();
    fs.copyFileSync(helper, copy, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(copy, 0o755);
    fs.renameSync(copy, helper);
  }
}
