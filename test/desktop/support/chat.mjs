import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export const button = (scope, name) => scope.getByRole("button", { name, exact: true });

export async function openSideChat({ page, focus }) {
  await focus();
  const toggle = button(page, "切换工具区");
  if (await toggle.getAttribute("aria-expanded") === "true") {
    await button(page, "新建标签页").click();
  } else {
    await toggle.click();
  }
  await focus();
  await button(page, "侧边聊天").click();
  await page.getByRole("textbox", { name: "侧边聊天草稿" }).waitFor();
}

export async function sendPrompt({ page, focus }, text, { side = false } = {}) {
  const name = side ? "侧边聊天草稿" : "任务内容";
  const input = page.getByRole("textbox", { name, exact: true });
  await input.fill(text);
  await focus();
  await input.press("Enter");
}

// Confirm only a matching undo in this test's own project. Do not stub or
// auto-accept other native prompts, including Agent permission requests.
export async function undoChanges({ app, page, project, focus }, card, paths) {
  await focus();
  await card.getByRole("button", { name: /^查看变更/ }).press("Tab");
  const undo = button(card, "撤销本轮变更");
  // A native sheet is cancelled as soon as another window takes focus.
  // Allow foreground transitions to settle before triggering the undo.
  await focus(800);
  await undo.and(page.locator(":focus")).waitFor();
  const [modal] = await Promise.all([
    app.waitForEvent("window", { timeout: 10_000 }),
    page.keyboard.press("Enter"),
  ]);
  try {
    await confirmUndo(modal, project, paths);
  } catch (cause) {
    if (!modal.isClosed()) throw cause;
    throw new Error("撤销确认窗提前关闭，可能已失焦。请保持测试窗口在前台，检查截图后单独复跑。", { cause });
  }
  await card.getByText(paths.length === 1 ? "已撤销" : `${paths.length} 个文件已撤销`, { exact: true }).waitFor();
}

async function confirmUndo(modal, project, paths) {
  modal.setDefaultTimeout(10_000);
  await modal.waitForFunction(() => document.hasFocus() && document.activeElement?.textContent === "取消");
  const title = paths.length === 1 ? "恢复修改前的内容" : `撤销本轮 ${paths.length} 个文件的变更`;
  assert.equal(await modal.getByRole("heading").innerText(), title);
  const lines = (await modal.locator('[aria-label="操作详情"]').innerText()).split("\n");
  assert.equal(lines[0], project);
  const changed = lines.filter(line => line.startsWith("恢复修改前的内容 · "));
  assert.deepEqual(changed.sort(), paths.map(path => "恢复修改前的内容 · " + path).sort());
  // desktop/src/preload/index.ts rejects an accidental click for 450 ms after focus.
  await delay(550);
  await button(modal, "仅允许这一次").click();
}
