import { copyFile, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

// An absent override allows discovery in /Applications and common CLI paths.
// Explicitly disable every provider, then opt into our own ACP peer only.
const providers = ["CLAUDE", "CODEX", "GEMINI", "QWEN", "KIMI", "KIRO", "DSH", "ACP"];

export async function prepareSandbox(dir, turns) {
  const home = join(dir, "home");
  const profile = join(dir, "profile");
  const project = join(dir, "图表工作台");
  for (const folder of [home, profile, project]) await mkdir(folder, { mode: 0o700 });

  // Do not forward the developer's API origin, credentials or provider config.
  const env = {
    HOME: home, CFFIXED_USER_HOME: home, USERPROFILE: home,
    TMPDIR: home, TEMP: home, TMP: home, LANG: "zh_CN.UTF-8",
    PATH: process.platform === "win32" ? join(process.env.SystemRoot, "System32") : "/usr/bin:/bin:/usr/sbin:/sbin",
  };
  for (const name of ["SystemRoot", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XAUTHORITY"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  for (const id of providers) env[`BEST_${id}_PATH`] = join(dir, "no-agent");

  if (turns.length) {
    await installAgent(dir, project, turns);
    env.BEST_KIMI_PATH = join(dir, "kimi");
    env.KIMI_CODE_HOME = join(home, ".kimi");
  }
  return { env, profile, project };
}

async function installAgent(dir, root, turns) {
  const seeded = new Set();
  for (const { edits } of turns) {
    for (const { path, before } of edits) {
      if (seeded.has(path)) continue;
      seeded.add(path);
      const file = join(root, path);
      if (!file.startsWith(root + sep)) throw new Error("测试文件越出临时项目");
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, before, { flag: "wx" });
    }
  }
  // The adapter prepends the agent's own directory to PATH. This also works
  // when the absolute path to the test runner's Node binary contains spaces.
  await symlink(process.execPath, join(dir, "node"));
  await writeFile(join(dir, "package.json"), '{"type":"commonjs"}', { flag: "wx" });
  await copyFile(new URL("../fixtures/kimi-usage.cjs", import.meta.url), join(dir, "kimi-usage.cjs"));
  if (turns.some(turn => turn.terminalProbe))
    await copyFile(new URL("../fixtures/terminal-probe.cjs", import.meta.url), join(dir, "terminal-probe.cjs"));
  const peer = await readFile(new URL("../fixtures/mock-acp.cjs", import.meta.url), "utf8");
  await writeFile(join(dir, "kimi"), "#!/usr/bin/env node\n" + peer, { mode: 0o700 });
  await writeFile(join(dir, "scenario.json"), JSON.stringify({ root, turns }));
}
