import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { AutomationRun } from "@best/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("../local-workspace-loader.mjs", import.meta.url);
const { SubscriptionRow } = await import("../../../../src/_components/automation/board-rows.tsx");
const { blank } = await import("../../../../src/_components/automation/model.tsx");

test("a paused subscription keeps unread counts separate from the latest execution failure", () => {
  function unexpected() {
    assert.fail("rows must not start or enable subscriptions during render");
  }
  const instant = new Date().toISOString();
  const subscription = {
    ...blank(),
    id: crypto.randomUUID(),
    name: "每日简报",
    prompt: "记录重点",
    enabled: false,
    version: 5,
    createdAt: instant,
    updatedAt: instant,
    nextRunAt: null,
  };
  const failed: AutomationRun = {
    id: crypto.randomUUID(),
    subscriptionId: subscription.id,
    name: subscription.name,
    kind: subscription.kind,
    executor: subscription.executor,
    status: "failed",
    scheduledAt: instant,
    finishedAt: instant,
    manual: false,
    read: false,
    starred: false,
  };
  const html = renderToStaticMarkup(
    createElement(SubscriptionRow, {
      subscription,
      runs: [
        failed,
        {
          ...failed,
          id: crypto.randomUUID(),
          status: "completed",
          output: { title: "简报", summary: "重点", body: "详情", alert: false },
        },
      ],
      onOpen: unexpected,
      onEdit: unexpected,
      onEnabled: unexpected,
    }),
  );
  assert.match(html, /已暂停/);
  assert.match(html, /1 期未读/);
  assert.match(html, /最近执行失败/);
  assert.match(html, /aria-checked="false"/);
  assert.doesNotMatch(html, /<button[^>]*>(?:(?!<\/button>).)*<button/);
});
