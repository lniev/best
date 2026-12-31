import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { _electron } from "playwright-core";
import { prepareSandbox } from "./sandbox.mjs";
import { scenarioTurns } from "./scenario.mjs";

const desktop = resolve(import.meta.dirname, "../../../desktop");
const artifacts = resolve(import.meta.dirname, "../artifacts");
const desktopRequire = createRequire(join(desktop, "package.json"));
const projectTools = process.platform === "darwin" && Number.parseInt(release(), 10) >= 20;

// Only retry focus. Never automatically repeat a click, prompt or file edit.
async function focusMain(app, page, main, settleMs = 150) {
  const ready = async () => await main.evaluate(win =>
    win.isVisible() && !win.isMinimized() && win.isFocused()) && await page.evaluate(() => document.hasFocus());
  for (let i = 0; i < 4; i++) {
    if (!await ready()) {
      await page.bringToFront();
      await app.evaluate(({ app }, win) => {
        app.focus({ steal: true });
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }, main);
    }
    // During app activation, the sheet or the previous instance may still
    // take focus back. Check the renderer as well as the native window.
    await delay(settleMs);
    if (await ready()) return;
  }
  throw new Error("无法聚焦测试窗口，请在可交互的桌面会话中运行，测试期间避免切换窗口");
}

async function controls(app, page, project, output) {
  const main = await app.browserWindow(page);
  const focus = settleMs => focusMain(app, page, main, settleMs);
  async function resize(width, height, zoom = 1) {
    await main.evaluate((win, [w, h, scale]) => {
      win.webContents.setZoomFactor(1);
      win.setContentSize(w, h);
      win.webContents.setZoomFactor(scale);
    }, [width, height, zoom]);
    await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) < 2 && Math.abs(innerHeight - h) < 2,
      [width / zoom, height / zoom]);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  async function screenshot(name, target = page) {
    assert.match(name, /^[\w-]+$/);
    await target.screenshot({ path: join(output, name + ".png"), animations: "disabled" });
  }
  async function selectProject() {
    // The OS picker is the only replaced dialog. Drive all other prompts normally.
    await app.evaluate(({ dialog }, path) => {
      const original = dialog.showOpenDialog;
      dialog.showOpenDialog = async (_owner, options) => {
        dialog.showOpenDialog = original;
        if (!options?.properties.includes("openDirectory")) throw new Error("预期打开目录选择器");
        return { canceled: false, filePaths: [path] };
      };
    }, project);
    await focus();
    await page.getByRole("button", { name: "选择文件夹", exact: true }).click();
    await page.getByRole("textbox", { name: "任务内容" }).waitFor();
  }
  return { app, page, focus, resize, screenshot, project, selectProject };
}

// The JSON and inline forms share validation and the same isolated process.
export function desktopTest(name, options, run) {
  if (typeof options === "function") {
    run = options;
    options = {};
  }
  const turns = scenarioTurns(options);
  const skip = turns.length && !projectTools ? "本机文件操作需要 macOS 11 或以上版本" : false;
  const scenarioMs = turns.reduce((ms, { stream, reply, approval, compact, edits }) =>
    ms + (approval?.delayMs ?? 0) + (compact?.delayMs ?? 0) + edits.length * 160 +
    (stream ? Math.ceil(reply.length / stream.chunkSize) * stream.intervalMs : 0), 0);
  return test(name, { timeout: 90_000 + scenarioMs, skip }, async t => {
    await access(join(desktop, "out/main/index.js")).catch(() => {
      throw new Error("缺少桌面构建产物，请先在仓库根目录运行 pnpm --filter desktop... --if-present run build");
    });
    const executablePath = desktopRequire("electron");
    await mkdir(artifacts, { recursive: true });
    const output = await mkdtemp(join(artifacts, "run-"));
    t.diagnostic("截图目录 " + output);
    const dir = await mkdtemp(join(await realpath(tmpdir()), "everon-e2e-"));
    let app;
    let windowEvents;
    const errors = [];
    try {
      const { env, profile, project } = await prepareSandbox(dir, turns);
      app = await _electron.launch({
        executablePath, cwd: dir, env, timeout: 25_000,
        args: [desktop, "--user-data-dir=" + profile, "--use-mock-keychain",
          "--disable-background-networking", "--disable-component-update",
          "--host-resolver-rules=MAP * ~NOTFOUND"],
      });
      const page = await app.firstWindow({ timeout: 15_000 });
      page.setDefaultTimeout(10_000);
      page.on("pageerror", error => errors.push(error.message));
      const paths = await app.evaluate(({ app }) => [app.getPath("userData"), app.getPath("sessionData")]);
      assert.deepEqual(paths, [profile, profile], "未使用隔离的 Electron 用户目录");
      windowEvents = await app.evaluateHandle(({ app }) => {
        const start = Date.now();
        const events = [];
        for (const name of ["focus", "blur", "created"]) {
          app.on("browser-window-" + name, (_, win) => {
            events.push(`+${Date.now() - start}ms #${win.id} ${name}`);
            if (events.length > 12) events.shift();
          });
        }
        return events;
      });
      await page.getByRole("button", { name: "账号菜单", exact: true }).waitFor();
      await run({ ...await controls(app, page, project, output), turns });
      assert.deepEqual(errors, [], "渲染进程出现异常");
    } catch (error) {
      const events = await windowEvents?.jsonValue().catch(() => null);
      if (events?.length) t.diagnostic("窗口焦点 " + events.join(" → "));
      for (const [index, page] of (app?.windows() ?? []).entries()) {
        const alerts = await page.locator('[role="alert"]:visible').allTextContents().catch(() => []);
        if (alerts.length) t.diagnostic(alerts.join("\n").slice(0, 500));
        await page.screenshot({ path: join(output, `failure-${index}.png`), timeout: 3000 }).catch(() => {});
      }
      throw error;
    } finally {
      try {
        await app?.close();
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  });
}
