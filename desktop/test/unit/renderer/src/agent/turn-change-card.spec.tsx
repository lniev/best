import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { LocalTask } from "@best/desktop-sdk";
import { TurnChangeCard } from "../../../../../src/renderer/src/agent/turn-change-card";
import { TaskTurn } from "../../../../../src/renderer/src/agent/transcript";
import { GuideContext } from "../../../../../src/renderer/src/workbench/guide-context";
import { transcriptBlocks } from "../../../../../src/renderer/src/agent/activity-groups";
import {
  changeTarget,
  findChangeTask,
  previewChange,
  turnFiles,
} from "../../../../../src/renderer/src/review/turn-changes";

const first = {
  id: "f1",
  path: "src/price.ts",
  diff: "--- a/src/price.ts\n+++ b/src/price.ts\n@@ -1 +1,2 @@\n-100\n+150\n+USD\n",
  canUndo: true,
  undone: false,
};
const second = { ...first, id: "f2", path: "src/tax.ts", diff: "" };
const task: LocalTask = {
  id: "turn",
  projectId: "project",
  conversationId: "chat",
  agentId: "codex",
  modelId: "default",
  prompt: "price",
  createdAt: 1,
  status: "completed",
  events: [],
  changes: [first],
};

it("explains automatic guide coverage using the same distinct paths as the change card", () => {
  const changes = Array.from({ length: 25 }, (_, i) => ({
    ...second, id: "c" + i, path: "src/" + i + ".ts",
  }));
  changes.push({ ...changes[0], id: "repeat" });
  const html = renderToStaticMarkup(
    <GuideContext.Provider value={() => {}}>
      <TaskTurn
        task={{
          ...task, changes,
          events: [{ seq: 1, kind: "answer", text: "完成" }],
          guideSummaries: [{ id: "auto", title: "本轮变更 · 更新价格 等 3 个文件", steps: 3, files: 3, automatic: true }],
        }}
        agentName="Codex" modelName="default" busy={false} authorized disabled={false}
        send={async () => undefined} onPreview={() => {}}
      />
    </GuideContext.Provider>,
  );
  expect(html).toContain("本轮 25 个文件 · 精选 3 个");
  expect(html).not.toContain("更新价格 等 3 个文件");
});

function render(overrides: Partial<LocalTask>, authorized = true) {
  return renderToStaticMarkup(
    <TurnChangeCard
      task={{ ...task, ...overrides }}
      authorized={authorized}
      busy={false}
      disabled={false}
      onPreview={() => {}}
      onUndo={() => {}}
    />,
  );
}

it("shows net line counts, groups legacy writes and offers undo only for a complete reversible turn", () => {
  expect(render({ changes: [] })).toBe("");
  const card = render({});
  expect(card).toContain("新增 2 行，删除 1 行");
  expect(card).toContain(">price.ts</bdi>");
  expect(card).not.toContain("<strong");
  expect(card).toContain('title="src/price.ts"');
  expect(card).not.toContain("预览文件变更");
  expect(card).toContain("查看变更");
  expect(card).toContain("撤销本轮变更");
  expect(render({}, false)).not.toContain("撤销本轮变更");
  expect(render({ permission: "read-only" })).not.toContain("撤销本轮变更");
  expect(render({ status: "running" })).not.toContain("撤销本轮变更");
  expect(render({ changeNotice: "有文件已变化" })).not.toContain(
    "撤销本轮变更",
  );
  const mixed = render({ changes: [first, { ...second, canUndo: false }] });
  expect(mixed).toContain("2 个文件已修改");
  expect(mixed).toContain("预览文件变更 src/price.ts");
  expect(mixed).toContain("未记录文件差异");
  expect(mixed).not.toContain("预览文件变更 src/tax.ts");
  expect(mixed.match(/新增 2 行/g)).toHaveLength(1); // Per-file only.
  expect(mixed).not.toContain("撤销本轮变更");
  const old = render({
    changes: [first, { ...first, id: "older", canUndo: false }],
  });
  expect(old).toContain(">price.ts</bdi>");
  expect(old).toContain("2 次编辑");
  expect(old).not.toContain("新增 2 行");
  const undone = render({ changes: [{ ...first, undone: true }] });
  expect(undone).toContain(">price.ts</bdi>");
  expect(undone).toContain("已撤销");
  expect(undone).not.toContain("新增 2 行");
});

it("only shows the edited files summary once the turn has finished", () => {
  for (const status of ["queued", "scheduled", "running", "waiting"] as const) {
    expect(render({ status })).toBe("");
  }
  const completed = render({ status: "completed" });
  expect(completed).toContain(">price.ts</bdi>");
  expect(completed).not.toContain("正在编辑");
  expect(render({ status: "failed" })).toContain(">price.ts</bdi>");
});

it("lists an HTML output by name without inventing a diff, line count or undo", () => {
  const path = "desktop/out/visualizations/best-menu-bar.html";
  const output = { ...second, path, canUndo: false };
  const card = render({ changes: [output] });
  expect(card).toContain(">best-menu-bar.html</bdi>");
  expect(card).not.toContain("1 个文件");
  expect(card).toContain(path);
  expect(card).toContain("未记录文件差异");
  expect(card).not.toContain("查看变更");
  expect(card).not.toContain("撤销本轮变更");
  expect(card).not.toContain("新增 ");
  expect(turnFiles([output, first]).map(previewChange).find(Boolean))
    .toBe(first);
  const withPatch = render({ changes: [{ ...output, diff: first.diff }] });
  expect(withPatch).toContain("新增 2 行，删除 1 行");
  expect(withPatch).toContain("查看变更");
  expect(withPatch).not.toContain("撤销本轮变更");
});

it("shows a single read-only visualization as one net change even with a stale undo flag", () => {
  const path = "desktop/out/visualizations/best-menu-bar.html";
  const diff = "--- /dev/null\n+++ b/" + path + "\n@@ -0,0 +1,233 @@\n" + "+<p>row</p>\n".repeat(233);
  const card = render({ changes: [{ ...first, path, diff }] });
  expect(card).toContain(">best-menu-bar.html</bdi>");
  expect(card).toContain("新增 233 行，删除 0 行");
  expect(card).toContain("+233");
  expect(card).toContain("−0");
  expect(card).toContain("查看变更");
  expect(card).not.toContain("撤销本轮变更");
  expect(card).not.toContain("预览文件变更");
});

it("only resolves a preview for the exact project, task, change and path", () => {
  const target = changeTarget(task, first);
  const unrelated = { ...task, id: "other", conversationId: "other-chat" };
  expect(findChangeTask([unrelated, task], task.projectId, target)).toBe(task);
  expect(findChangeTask([task], "other-project", target)).toBeUndefined();
  expect(findChangeTask([unrelated], task.projectId, target)).toBeUndefined();
  expect(
    findChangeTask([task], task.projectId, { ...target, path: "src/tax.ts" }),
  ).toBeUndefined();
  expect(
    findChangeTask([task], task.projectId, { ...target, changeId: "other" }),
  ).toBeUndefined();
});

it("counts hidden rows, keeps equal basenames distinct and expands from three files", () => {
  const changes = Array.from({ length: 4 }, (_, i) => ({
    ...first,
    id: String(i),
    path: "src/" + i + "/price.ts",
    diff: first.diff.replaceAll("src/price.ts", "src/" + i + "/price.ts"),
  }));
  expect(render({ changes: changes.slice(0, 3) })).not.toContain("另有");
  const card = render({ changes });
  expect(card).toContain("4 个文件已修改");
  expect(card).toContain("新增 8 行，删除 4 行");
  expect(card.match(/预览文件变更/g)).toHaveLength(3);
  expect(card.match(/data-duplicate="true"/g)).toHaveLength(3);
  expect(card).toContain(">price.ts</bdi>");
  expect(card).toContain(">src/2</bdi>");
  expect(card).not.toContain("src/3");
  expect(card).toContain("另有 1 个文件");
  expect(card).toContain('aria-expanded="false"');
  expect(render({ changes, changeNotice: "不完整" })).not.toContain("新增 8 行");
  expect(render({ changes: [...changes, { ...second, diff: "not a patch" }] })).not.toContain("新增 8 行");
});

it("keeps partial undo and notices explicit without presenting a misleading total", () => {
  const reverted = { ...second, undone: true, diff: first.diff.replaceAll("price", "tax") };
  const partial = render({ changes: [first, reverted] });
  expect(partial).toContain("已部分撤销");
  expect(partial).toContain("撤销本轮剩余变更");
  expect(partial).not.toContain("新增 4 行");
  const legacy = render({ changes: [first, { ...first, id: "f3", undone: true }] });
  expect(legacy).toContain("已部分撤销");
  expect(legacy).not.toContain("新增 2 行");
  const warning = render({ changes: [], changeNotice: "未收录完整差异" });
  expect(warning).toContain('role="status"');
  expect(warning).toContain("未收录完整差异");
});

it("suppresses repeated diff output only for complete cards", () => {
  const activity = { id: "diff", action: "diff", state: "completed" } as const;
  const events: LocalTask["events"] = [
    { seq: 1, kind: "file", text: "本轮文件差异", activity },
    { seq: 2, kind: "output", text: first.diff, activity },
  ];
  expect(transcriptBlocks({ ...task, events })).toEqual([]);
  expect(transcriptBlocks({ ...task, events, changes: [] })).toHaveLength(1);
  expect(
    transcriptBlocks({ ...task, events, changeNotice: "部分变更" }),
  ).toHaveLength(1);
});
