import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { ActionItem } from "@best/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("../local-workspace-loader.mjs", import.meta.url);
const { pendingOn } = await import("../../../../src/_components/automation/tasks.tsx");
const { TaskRow } = await import("../../../../src/_components/automation/board-rows.tsx");

const day = "2026-12-29";
const stamp = (time: string) => new Date(time).toISOString();

function item(
  title: string,
  dueAt: string | null,
  status: ActionItem["status"] = "open",
): ActionItem {
  return {
    id: crypto.randomUUID(),
    title,
    detail: "核对核销记录",
    dueAt: dueAt && stamp(dueAt),
    status,
    version: 2,
    createdAt: stamp("2026-12-27T19:45"),
    updatedAt: stamp("2026-12-27T19:45"),
  };
}

test("today includes open overdue and undated tasks in due order, a past date only its own items", () => {
  const rows = [
    item("无截止时间", null),
    item("接下来", "2026-12-30T00:00"),
    item("今天", day + "T23:59"),
    item("已完成", day + "T09:00", "done"),
    item("已忽略", day + "T11:00", "ignored"),
    item("逾期", "2026-12-28T23:59"),
  ];
  const before = structuredClone(rows);
  const names = (selected: string) => pendingOn(rows, selected, day).map((value) => value.title);
  assert.deepEqual(names(day), ["逾期", "今天", "无截止时间"]);
  assert.deepEqual(names("2026-12-28"), ["逾期"]);
  assert.deepEqual(names("2026-12-27"), ["无截止时间"]);
  assert.deepEqual(rows, before);
});

test("only unfinished items show overdue and completion actions; updates stay disabled while busy", () => {
  function unexpected() {
    assert.fail("render must not send a command");
  }
  function render(status: ActionItem["status"], busy = false) {
    return renderToStaticMarkup(
      createElement(TaskRow, {
        item: item("核对数据", "2026-12-28T23:59", status),
        now: new Date(day + "T09:00"),
        busy,
        onOpen: unexpected,
        onStatus: unexpected,
        onEdit: unexpected,
      }),
    );
  }
  const html = render("open", true);
  assert.match(html, /已逾期/);
  const controls = html.match(/<button\b[^>]*>/g) ?? [];
  for (const label of ["完成待办 核对数据", "更多待办操作 核对数据"]) {
    assert.match(controls.find((tag) => tag.includes(label)) ?? "", / disabled=""/);
  }
  for (const status of ["done", "ignored"] as const) {
    const row = render(status);
    assert.doesNotMatch(row, /已逾期|完成待办/);
    assert.match(row, /重新打开/);
  }
});
