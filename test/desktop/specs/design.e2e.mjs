import assert from "node:assert/strict";
import { button } from "../support/chat.mjs";
import { desktopTest } from "../support/desktop.mjs";

const visible = locator => locator.waitFor({ state: "visible" });
const fontWeight = locator => locator.evaluate(el => getComputedStyle(el).fontWeight);

async function checkTypography(scope, label) {
  const unexpected = await scope.evaluate(root => {
    const issues = [];
    for (const el of root.querySelectorAll("*")) {
      if (!el.getClientRects().length || el.closest("[hidden], [inert]")) continue;
      if (![...el.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim())) continue;
      const { visibility, fontWeight } = getComputedStyle(el);
      if (visibility === "visible" && !["400", "500", "600"].includes(fontWeight)) {
        issues.push([el.tagName, el.textContent.trim().slice(0, 32), fontWeight]);
      }
    }
    return issues;
  });
  assert.deepEqual(unexpected, [], label + " 出现非标准字重");
}

desktopTest("设计规范：主题、字重、会话列表和文件变更预览", async ({ page, resize, screenshot, focus }) => {
  await resize(1290, 830);
  await focus();
  await button(page, "账号菜单").click();
  await page.getByRole("menuitem", { name: "设置", exact: true }).click();
  const settings = page.getByRole("region", { name: "设置", exact: true });
  const theme = light => visible(page.locator(`[data-ev-workspace][data-light="${light}"]`));
  await settings.getByText("跟随系统", { exact: true }).click();
  await page.emulateMedia({ colorScheme: "dark" });
  await theme(false);
  await page.emulateMedia({ colorScheme: "light" });
  await theme(true);
  await settings.getByText("深色", { exact: true }).click();
  await theme(false);

  await button(settings, "设计规范").click();
  const design = settings.getByRole("region", { name: "设计规范预览" });
  const sample = design.locator("[data-design-preview]");
  await visible(sample);
  const option = (group, name) => button(design.getByRole("group", { name: group, exact: true }), name).click();
  async function show(name) {
    const dropdown = design.getByRole("combobox", { name: "预览内容" });
    if (await dropdown.isVisible()) await dropdown.selectOption({ label: name });
    else await option("预览内容", name);
  }

  await show("视觉检查");
  await option("预览主题", "浅色");
  await visible(design.locator('[data-design-preview][data-light="true"]'));
  await theme(false);
  const scale = sample.getByRole("group", { name: "字重对比" });
  await visible(scale);
  assert.deepEqual(await scale.locator("[data-weight]").evaluateAll(nodes =>
    nodes.map(el => getComputedStyle(el).fontWeight)), ["400", "500", "600"]);
  assert.equal(await sample.evaluate(el => getComputedStyle(el).fontSynthesisWeight), "none");
  await checkTypography(sample, "视觉检查");

  await show("导航与面板");
  const nav = sample.locator("[data-navigation-preview]");
  const rows = nav.getByRole("navigation", { name: "示例历史对话" });
  const selected = rows.locator('[data-sidebar-row="conversation"] button[aria-current="page"] bdi');
  const card = nav.getByRole("region", { name: "本轮变更" });
  const files = card.getByRole("button", { name: /^预览文件变更 / });
  const title = card.getByRole("button", { name: /^查看变更/ });
  const undo = button(card, "撤销本轮变更");
  const diff = page.getByRole("dialog", { name: "查看变更" });
  const focused = locator => visible(locator.and(page.locator(":focus")));
  await visible(card);
  const inspector = button(nav, "切换示例右侧栏");
  if (await inspector.getAttribute("aria-expanded") === "true") await inspector.click();
  assert.equal(await fontWeight(rows.getByText("Everon", { exact: true })), "500");
  assert.equal(await selected.innerText(), "优化图表筛选");
  assert.equal(await fontWeight(selected), "400");
  assert.equal(await files.count(), 2);
  assert.match(await card.locator("header").textContent(), /新增 15 行，删除 14 行/);
  await checkTypography(nav, "会话列表");
  await card.scrollIntoViewIfNeeded();
  await screenshot("design-navigation");

  await files.last().click();
  const select = diff.getByRole("combobox", { name: "查看示例文件" });
  assert.equal(await select.inputValue(), "1");
  await select.selectOption({ index: 0 });
  await visible(diff.getByText(/fallback/).first());
  await page.keyboard.press("Escape");
  await focused(files.last());
  await title.press("Tab");
  await focused(undo);
  assert.equal(await undo.evaluate(el => getComputedStyle(el).opacity), "1");
  await page.keyboard.press("Enter");
  const confirm = page.getByRole("dialog", { name: "撤销本轮变更？" });
  await button(confirm, "取消").click();
  await focused(title);
  await card.hover();
  await undo.click();
  await button(confirm, "撤销示例变更").click();
  await visible(card.getByText("2 个文件已撤销"));
  await focused(title);
  assert.equal(await undo.count(), 0);

  await rows.getByRole("button", { name: /^检查右侧工具栏/ }).click();
  await visible(title.filter({ hasText: "toolbar.module.css" }));
  assert.equal(await files.count(), 0);
  assert.match(await selected.innerText(), /^检查右侧工具栏/);
  assert.equal(await fontWeight(selected), "400");
  assert.equal(await fontWeight(rows.getByText("优化图表筛选")), "400");
  await title.click();
  await visible(diff);
  await page.keyboard.press("Escape");
  await focused(title);
  await option("预览主题", "跟随工作台");
  await visible(design.locator('[data-design-preview][data-light="false"]'));
  await option("预览宽度", "360 px");
  await card.waitFor({ state: "hidden" });
  await rows.getByRole("button", { name: /^梳理项目结构/ }).click();
  await visible(button(card, "另有 2 个文件"));
  assert.equal(await files.count(), 3);
  await button(card, "另有 2 个文件").click();
  await visible(files.nth(4));
  assert.equal(await card.locator("[data-duplicate] bdi[dir=ltr]:visible").count(), 5);
  assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
  await card.scrollIntoViewIfNeeded();
  await screenshot("design-narrow");
  await button(card, "收起文件列表").click();
  assert.equal(await files.count(), 3);
  await button(design, "重置预览").click();
  await visible(card.getByText("2 个文件已修改"));

  for (const [label, selector] of [
    ["聊天", "[data-chat-preview]"],
    ["管理页面", "[data-management-preview]"],
    ["开发工具", "[data-tools-preview]"],
    ["授权与反馈", "[data-feedback-preview]"],
  ]) {
    await show(label);
    await visible(sample.locator(selector));
    await checkTypography(sample, label);
  }
});
