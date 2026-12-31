import { Fragment, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { LocalProject, LocalSnapshot, LocalTask } from "@best/desktop-sdk";
import type { HistoryViewport } from "../../../../../src/renderer/src/agent/history-viewport";
import { ProjectHistory } from "../../../../../src/renderer/src/agent/project-history";
import { createSidebarSource } from "../../../../../src/renderer/src/agent/sidebar-source";

// Render the same visible rows without needing browser layout measurements.
vi.mock("../../../../../src/renderer/src/agent/history-viewport", () => ({
  HistoryViewport: ({ rows, render }: ComponentProps<typeof HistoryViewport>) =>
    rows.map((row) => <Fragment key={row.key}>{render(row)}</Fragment>),
}));

const main: LocalProject = {
  id: "web", name: "Frontend", alias: "应用", kind: "worktree",
  authorized: true, favorite: false, lastOpenedAt: 1,
};
const secondary: LocalProject = {
  ...main, id: "branch", name: "Feature", alias: "分支目录", authorized: false,
  isLinkedWorktree: true, parentProjectId: main.id,
};
const other: LocalProject = { ...main, id: "kit", name: "Kit", alias: "设计", favorite: true };
const task: LocalTask = {
  id: "one", projectId: secondary.id, conversationId: "thread", agentId: "codex", modelId: "default",
  status: "completed", createdAt: 1, prompt: "查看接口", changes: [], events: [],
};

function sidebar(
  projects: LocalProject[],
  tasks: LocalTask[] = [],
  props: Partial<ComponentProps<typeof ProjectHistory>> = {},
) {
  const source = createSidebarSource();
  const snapshot: LocalSnapshot = { userId: 7, revision: 1, projects, tasks, agents: [] };
  source.update(snapshot);
  return renderToStaticMarkup(
    <ProjectHistory
      source={source} dispatch={vi.fn()} active disabled={false} query=""
      sessions={[]} owners={new Map()} cloud={[]} cloudBusy={false}
      {...props}
    />,
  );
}

it("keeps project creation available in an empty sidebar", () => {
  const empty = sidebar([]);
  expect(empty).toContain('aria-label="添加项目"');
  expect(empty).toContain("尚未添加项目");
});

it("renders projects, linked worktrees, and their conversations as distinct sidebar rows", () => {
  const html = sidebar([secondary, main, other], [task], {
    projectId: secondary.id, conversationId: task.conversationId,
  });
  expect(html).toMatch(/管理项目 设计.*管理项目 应用.*主工作树.*分支目录.*只读.*查看接口/s);
  expect(html.match(/data-sidebar-row="project"/g)).toHaveLength(2);
  expect(html.match(/data-sidebar-row="workspace"/g)).toHaveLength(2);
  expect(html.match(/data-sidebar-row="conversation"/g)).toHaveLength(1);
  expect(html).toMatch(/<\/button><div[^>]*><button[^>]*aria-label="管理会话 查看接口"/);
  expect(html).toMatch(/data-history-key="chat:thread"[^>]*aria-current="page"/);
  const filtered = sidebar([main, secondary, other], [task], { query: "查看接口" });
  expect(filtered).toContain("管理项目 应用");
  expect(filtered).toContain("分支目录");
  expect(filtered).not.toContain("管理项目 设计");
});
