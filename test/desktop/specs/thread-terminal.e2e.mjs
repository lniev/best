import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { button, openSideChat, sendPrompt } from "../support/chat.mjs";
import { desktopTest } from "../support/desktop.mjs";

const MAIN_SENTINEL = "EVERON_THREAD_MAIN_7F3A9C2D";
const SIDE_SENTINEL = "EVERON_THREAD_SIDE_4B8E1D6A";
const SIDE_COMMAND = `printf '%s%s\\n' '${SIDE_SENTINEL.slice(0, -8)}' '${SIDE_SENTINEL.slice(-8)}'`;
const PROBE_SOURCE = `const net = require("node:net");
const server = net.createServer();
server.listen(0, "127.0.0.1", () => {
  console.log(${JSON.stringify(MAIN_SENTINEL)} + " " + server.address().port);
  setTimeout(() => server.close(), 45_000);
});
`;
const turns = [
  {
    prompt: "确认主聊终端工具读取服务终端",
    reply: "主聊终端输出已确认。",
    terminalProbe: "main",
  },
  {
    chat: "side",
    prompt: "确认侧边终端工具隔离主聊终端",
    reply: "侧边终端输出已确认。",
    terminalProbe: "side",
  },
];

// Keep the developer's real login shell and home out of this isolated run.
async function patchIsolatedUserInfo(app) {
  const patched = await app.evaluate(() => {
    const os = process.getBuiltinModule("node:os");
    const module = process.getBuiltinModule("node:module");
    const home = process.env.HOME;
    if (!home) throw new Error("缺少隔离 HOME");
    const original = os.userInfo;
    os.userInfo = (...args) => ({
      ...original.apply(os, args),
      homedir: home,
      shell: "/bin/zsh",
    });
    module.syncBuiltinESMExports();
    const current = os.userInfo();
    return { home, homedir: current.homedir, shell: current.shell };
  });
  assert.equal(patched.homedir, patched.home);
  assert.equal(patched.shell, "/bin/zsh");
}

async function waitVisibleTerminal({ page, focus }) {
  await focus();
  await page.locator('[data-terminal-frame][data-terminal-id]:not([data-terminal-id=""]):visible').waitFor();
}

async function openMainTerminal(desktop) {
  const { page, focus } = desktop;
  await focus();
  const toggle = button(page, "切换工具区");
  if (await toggle.getAttribute("aria-expanded") === "true") {
    await button(page, "新建标签页").click();
  } else {
    await toggle.click();
  }
  await focus();
  await button(page, "终端").click();
  await waitVisibleTerminal(desktop);
}

async function runTerminalCommand({ page, focus }, command, output) {
  const input = page.locator("[data-terminal-frame]:visible")
    .getByRole("textbox", { name: "项目终端输入", exact: true });
  await input.waitFor();
  await focus();
  await input.focus();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await page.waitForFunction(({ source, flags }) => {
    const frames = [...document.querySelectorAll("[data-terminal-frame]")]
      .filter(el => !el.closest("[hidden]") && el.getClientRects().length > 0);
    for (const el of frames) {
      const match = new RegExp(source, flags)
        .exec(el.querySelector(".xterm-rows")?.textContent ?? "");
      if (match) return true;
    }
    return false;
  }, { source: output.source, flags: output.flags });
}

async function askAndWait(desktop, pane, turn, side = false) {
  const { page, project } = desktop;
  await sendPrompt(desktop, turn.prompt, { side });
  const question = page.getByRole("group", { name: "你", exact: true })
    .getByText(turn.prompt, { exact: true });
  const article = pane.locator("article[data-reply-turn]").filter({ has: question });
  await article.waitFor();
  const answer = article.getByRole("group", { name: "Agent", exact: true })
    .filter({ hasText: turn.reply });
  const complete = article.locator('span[role="status"][data-tone]').filter({ hasText: "已完成" });
  const diagnosticFile = join(dirname(project), "thread-terminal-diagnostic.txt");
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await answer.isVisible().catch(() => false) &&
      await complete.isVisible().catch(() => false)) return;
    const diagnostic = await readFile(diagnosticFile, "utf8").catch(error => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (diagnostic) throw new Error("MCP 终端验证失败：" + diagnostic);
    await delay(100);
  }
  await answer.waitFor({ timeout: 1000 });
  await complete.waitFor({ timeout: 1000 });
}

desktopTest("聊天终端", { turns }, async desktop => {
  const { app, page, focus, resize, selectProject, project, screenshot } = desktop;
  await patchIsolatedUserInfo(app);
  await resize(1300, 820);
  await selectProject();
  await writeFile(join(project, "probe.cjs"), PROBE_SOURCE, { flag: "wx" });

  await openMainTerminal(desktop);
  await runTerminalCommand(desktop, "../node probe.cjs", new RegExp(MAIN_SENTINEL + " \\d+"));
  const mainPane = page.locator('[aria-label="本机 Agent 会话"]');
  await askAndWait(desktop, mainPane, turns[0]);

  await openSideChat(desktop);
  const sidePane = page.getByRole("region", { name: "侧边聊天", exact: true });
  const sideTab = page.locator('[data-tool-tab-id][data-active="true"]:visible');
  await sideTab.waitFor();
  const sideTabId = await sideTab.getAttribute("data-tool-tab-id");
  assert.ok(sideTabId, "侧边聊天标签缺少 data-tool-tab-id");
  assert.match(sideTabId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  await focus();
  await button(sidePane, "新建侧边聊天终端").click();
  await waitVisibleTerminal(desktop);
  await runTerminalCommand(desktop, SIDE_COMMAND, new RegExp(SIDE_SENTINEL));
  await screenshot("terminals-started");
  await page.locator(`[data-tool-tab-id="${sideTabId}"]`).getByRole("tab").click();
  await sidePane.getByRole("textbox", { name: "侧边聊天草稿", exact: true }).waitFor();
  await askAndWait(desktop, sidePane, turns[1], true);
  await screenshot("thread-terminal-success");
});
