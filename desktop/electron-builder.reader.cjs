const { realpath, unlink } = require("node:fs/promises");
const { join } = require("node:path");

// Shared staging for reader, Web or both. Before sealing the app, the signer
// adds each approved service's pinned images and matching snapshot separately.
// Never collect native build trees.
module.exports = {
  extends: "./electron-builder.yml",
  // Both native verifiers pin /Library/Best/Best.app/Contents/MacOS/Best.
  // Keep that physical name for the sealed distribution only.
  productName: "Best",
  mac: { extendInfo: { CFBundleDisplayName: "Everon" } },
  directories: { output: "release-reader" },
  asar: true,
  files: [
    "!**/*.{node,dylib,so,pem,key,p12,pfx,snapshot}",
    "!**/{test,fixtures}/**/*",
    "!**/{BestReader,BestWebService}",
  ],
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    resetAdHocDarwinSignature: false,
  },
  async afterExtract({ appOutDir, electronPlatformName }) {
    // An unpacked electronDist retains Electron's development application.
    // Remove only the staged copy, before the ASAR integrity map is built.
    const stage = join(__dirname, "release-reader/mac-arm64");
    const demo = join(stage, "Electron.app/Contents/Resources/default_app.asar");
    if (electronPlatformName !== "darwin" || appOutDir !== stage || (await realpath(demo)) !== demo)
      throw new Error("Unexpected local service staging layout");
    await unlink(demo);
  },
};
