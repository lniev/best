import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { button, openSideChat, sendPrompt, undoChanges } from "../support/chat.mjs";
import { desktopTest } from "../support/desktop.mjs";

const paths = [
  "src/pages/chart/index.tsx",
  "src/pages/editor/index.tsx",
  "src/pages/search/index.tsx",
  "src/pages/report/index.tsx",
  "src/components/chart.tsx",
];
const edit = path => ({
  path,
  before: "export const state = 'original';\n",
  after: "export const state = 'changed';\nexport const ready = true;\n",
});
const main = {
  prompt: "统一图表组件的加载状态",
  reply: "已统一图表组件的**加载状态**，并更新相关页面。",
  edits: paths.map(edit),
};
const side = {
  prompt: "单独更新侧栏组件",
  reply: "已更新侧栏组件。",
  edits: [edit("src/toolbar.ts")],
};

async function verifyFiles(project, turn, version) {
  for (const change of turn.edits) {
    const contents = await readFile(join(project, change.path), "utf8");
    assert.equal(contents, change[version], change.path);
  }
}

desktopTest("本机对话：查看 Diff，撤销主聊天的修改并保留侧边聊天的文件", {
  turns: [main, side],
}, async desktop => {
  const { page, project, selectProject, resize, screenshot } = desktop;
  await resize(1300, 820);
  await selectProject();
  await sendPrompt(desktop, main.prompt);
  const card = page.locator('[aria-label="本机 Agent 会话"] [data-turn-changes]');
  const rows = card.getByRole("button", { name: /^预览文件变更 / });
  await card.waitFor();
  await verifyFiles(project, main, "after");
  await verifyFiles(project, side, "before");
  assert.equal(await rows.count(), 3);
  assert.match(await card.locator("header").textContent(), /新增 10 行，删除 5 行/);
  await screenshot("main");

  await button(card, "另有 2 个文件").click();
  await rows.nth(4).waitFor();
  await button(card, "预览文件变更 " + paths[3]).click();
  const review = page.getByRole("region", { name: "本轮文件变更" });
  const selected = button(review, "Agent 修改 " + paths[3]);
  await selected.waitFor();
  assert.equal(await selected.getAttribute("aria-expanded"), "true");
  await screenshot("diff");
  await button(card, "收起文件列表").click();

  await openSideChat(desktop);
  await sendPrompt(desktop, side.prompt, { side: true });
  const sideCard = page.getByRole("region", { name: "侧边聊天", exact: true }).locator("[data-turn-changes]");
  await sideCard.waitFor();
  assert.match(await sideCard.innerText(), /toolbar\.ts/);
  assert.equal(await sideCard.getAttribute("data-single"), "true");
  await verifyFiles(project, side, "after");
  await screenshot("side-by-side");

  await undoChanges(desktop, card, paths);
  await verifyFiles(project, main, "before");
  await verifyFiles(project, side, "after");
  await screenshot("undone");
});
