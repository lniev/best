import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { button, openSideChat, sendPrompt } from "./chat.mjs";

const count = value => value.toLocaleString("zh-CN");
const status = article => article.locator('span[role="status"][data-tone]');
const answer = article => article.getByRole("group", { name: "Agent", exact: true });

async function decide(desktop, pane, article, approval, label) {
  const card = pane.locator('[data-approval-card="command"]');
  await card.waitFor();
  assert.equal(await card.getAttribute("data-approval-task"), await article.getAttribute("data-turn-id"));
  assert.equal(await card.getByRole("status").innerText(), "ACP · Bash");
  assert.equal(await card.locator('[aria-label="操作详情"]').innerText(), approval.command);
  await desktop.screenshot(label + "-approval");
  if (approval.delayMs) await delay(approval.delayMs);
  await desktop.focus();
  assert.equal(await status(article).innerText(), "等待确认");
  assert.equal(await answer(article).count(), 0, "审批完成前不应收到回复");
  await button(card, approval.decision === "allow" ? "仅本次允许" : "拒绝").click();
  await card.waitFor({ state: "hidden" });
}

// Use the actual app setting so a high usage sample cannot accidentally
// schedule a second compact while a scenario is testing the manual flow.
async function setThresholdMode(desktop, pane, enabled, usage) {
  await desktop.focus();
  await button(pane, "上下文用量").click();
  const toggle = pane.getByRole("switch", { name: "自动压缩" });
  await toggle.waitFor();
  if (enabled) {
    const percent = Number((await toggle.getAttribute("title")).match(/(\d+)%/)?.[1]);
    assert.ok(usage.used / usage.size >= percent / 100, `threshold 需要达到自动压缩阈值 ${percent}%`);
  }
  if (await toggle.isChecked() !== enabled) {
    await toggle.click();
    await pane.getByRole("switch", { name: "自动压缩", checked: enabled }).waitFor();
  }
  await desktop.page.keyboard.press("Escape");
  await toggle.waitFor({ state: "hidden" });
}

async function checkUsage(desktop, pane, totals, usage, label, manual) {
  await button(pane, "上下文用量").click();
  const popup = pane.locator("[data-context-usage]");
  const field = name => popup.locator("dt").filter({ hasText: new RegExp("^" + name + "$") }).locator("+ dd");
  await field("已用").waitFor();
  for (const [key, number] of [
    ["已用", usage.used], ["窗口", usage.size], ["输入", totals.input],
    ["输出", totals.output], ["累计消耗", totals.input + totals.output],
  ]) assert.equal(await field(key).innerText(), count(number), label + " " + key);
  assert.equal((await field("缓存命中").innerText()).split(" · ")[0], count(totals.cached));
  if (usage.decodeMs && usage.output) {
    const speed = usage.output * 1000 / usage.decodeMs;
    assert.equal(await field("输出速度").innerText(), (speed < 0.05 ? "<0.1" : speed.toFixed(1)) + " tok/s");
  }
  await desktop.screenshot(label + "-usage");
  if (manual) {
    await desktop.focus();
    await button(popup, "立即压缩上下文").click();
  } else {
    await desktop.page.keyboard.press("Escape");
  }
  await field("已用").waitFor({ state: "hidden" });
}

async function waitForFault(desktop, turn, timeout) {
  // A generic failure in the UI alone does not prove which fault was injected.
  const file = join(dirname(desktop.project), "outcome-" + desktop.turns.indexOf(turn));
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = await readFile(file, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (state) return assert.equal(state, turn.outcome);
    await delay(50);
  }
  assert.fail(`模拟 Agent 未触发 ${turn.outcome}`);
}

async function verifyTurn(desktop, pane, turn, totals, label) {
  const { page, project, screenshot } = desktop;
  const { prompt, stream, reply, approval, outcome, usage, compact } = turn;
  const denied = approval?.decision === "deny";
  const text = denied ? approval.deniedReply : reply;
  const duration = stream ? Math.ceil(Array.from(text).length / stream.chunkSize) * stream.intervalMs : 0;
  const timeout = 10_000 + duration + turn.edits.length * 160 + (compact?.delayMs ?? 0);
  await sendPrompt(desktop, prompt, { side: turn.chat === "side" });
  const question = page.getByRole("group", { name: "你", exact: true }).getByText(prompt, { exact: true });
  const article = pane.locator("article[data-reply-turn]").filter({ has: question });
  await article.waitFor();
  if (approval) await decide(desktop, pane, article, approval, label);
  if (!denied && stream && duration - stream.intervalMs >= 800) {
    await answer(article).first().waitFor();
    assert.equal(await status(article).innerText(), "执行中", "应在本轮结束前看到第一段回复");
    await screenshot(label + "-stream");
  }
  if (outcome !== "complete") await waitForFault(desktop, turn, timeout);
  if (outcome === "cancel") {
    if (text) await answer(article).filter({ hasText: turn.expectText ?? text }).first().waitFor({ timeout });
    await desktop.focus();
    await button(pane, "停止生成").click();
  }
  const finalStatus = outcome === "complete" ? "已完成" : outcome === "cancel" ? "已停止" : "失败";
  await status(article).filter({ hasText: finalStatus }).waitFor({ timeout });
  if (text || turn.expectText) {
    await answer(article).first().waitFor();
    const actual = (await answer(article).allInnerTexts()).join("\n");
    const expected = turn.expectText ?? text;
    if (turn.expectText) assert.ok(actual.includes(expected), `${label} 回复中未找到 ${JSON.stringify(expected)}`);
    else assert.equal(actual.trim(), text.trim(), label + " 回复不一致。Markdown 可用 expectText 指定可见文字。");
  }
  for (const edit of turn.edits) {
    const bytes = await readFile(join(project, edit.path), "utf8");
    assert.equal(bytes, denied ? edit.before : edit.after, edit.path);
  }
  if (usage) {
    for (const key of ["input", "output", "cached"]) totals[key] += usage[key];
    if (!compact || compact.mode === "manual")
      await checkUsage(desktop, pane, totals, usage, label, compact?.mode === "manual");
    if (compact) {
      const parent = compact.mode === "auto" ? article : pane.locator("article[data-turn-id]").last();
      const summary = `上下文已压缩 · ${count(usage.used)} → ${count(compact.after)} Token`;
      await parent.getByText(summary, { exact: true }).waitFor();
      await checkUsage(desktop, pane, totals, { used: compact.after, size: usage.size }, label + "-compact");
    }
  }
  await screenshot(label);
}

// An isolated run has one main conversation and one independent side conversation.
export async function replayScenario(desktop) {
  const { page, turns } = desktop;
  await desktop.resize(1300, 820);
  await desktop.selectProject();
  const panes = {
    main: page.locator('[aria-label="本机 Agent 会话"]'),
    side: page.getByRole("region", { name: "侧边聊天", exact: true }),
  };
  const totals = { main: { input: 0, output: 0, cached: 0 }, side: { input: 0, output: 0, cached: 0 } };
  let thresholdMode;
  for (const [index, turn] of turns.entries()) {
    const label = (index + 1) + "-" + turn.chat;
    if (turn.chat === "side" && !await panes.side.isVisible()) await openSideChat(desktop);
    try {
      const threshold = turn.compact?.mode === "threshold";
      if (turn.usage && threshold !== thresholdMode) {
        await setThresholdMode(desktop, panes[turn.chat], threshold, turn.usage);
        thresholdMode = threshold;
      }
      await verifyTurn(desktop, panes[turn.chat], turn, totals[turn.chat], label);
    } catch (cause) {
      throw new Error(`第 ${index + 1} 轮（${turn.chat}）${turn.prompt} 验证失败\n${cause.message}`, { cause });
    }
  }
}
