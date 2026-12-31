// One-time asset build on macOS. Runtime and packaging use the checked-in icons.
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = fileURLToPath(new URL("../../", import.meta.url));
const icon = join(root, "assets/brand/everon-icon.svg");
const symbol = join(root, "assets/brand/everon-symbol.svg");
const svg = await readFile(icon);
const png = (size) => sharp(svg).resize(size, size).png().toBuffer();

async function output(relative) {
  const file = join(root, relative);
  await mkdir(dirname(file), { recursive: true });
  return file;
}

// ICO entries can use the original PNG streams, including the alpha channel.
async function ico(sizes) {
  const frames = await Promise.all(sizes.map(png));
  const header = Buffer.alloc(6 + 16 * frames.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  frames.forEach((frame, index) => {
    const entry = 6 + 16 * index;
    header[entry] = header[entry + 1] = sizes[index] % 256;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(frame.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += frame.length;
  });
  return Buffer.concat([header, ...frames]);
}

const scratch = await mkdtemp(join(tmpdir(), "everon-icons-"));
try {
  const set = join(scratch, "Everon.iconset");
  await mkdir(set);
  // Keep the 824 pt artwork inside the standard 1024 pt macOS canvas.
  const dock = await sharp(svg).resize(824, 824).extend({
    top: 100, bottom: 100, left: 100, right: 100, background: "#0000",
  }).png().toBuffer();
  for (const points of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const name = "icon_" + points + "x" + points + (scale === 2 ? "@2x" : "") + ".png";
      await sharp(dock).resize(points * scale).png().toFile(join(set, name));
    }
  }
  execFileSync("iconutil", ["-c", "icns", set, "-o", await output("desktop/build/icon.icns")]);
  await writeFile(await output("desktop/build/dock.png"), dock);
  await writeFile(await output("desktop/build/icon.png"), await png(512));
  await writeFile(await output("desktop/build/icon.ico"), await ico([16, 24, 32, 48, 64, 128, 256]));
  await writeFile(await output("web/src/app/favicon.ico"), await ico([16, 32, 48]));
  await writeFile(await output("web/src/app/apple-icon.png"), await png(180));
  for (const dest of ["web/src/app/icon.svg", "admin/public/everon-icon.svg", "desktop/src/renderer/public/assets/everon-icon.svg"]) {
    await copyFile(icon, await output(dest));
  }
  await copyFile(symbol, await output("admin/public/everon-symbol.svg"));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
