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
  id: "web", name: "Frontend", workspaceId: "workspace", workspaceName: "应用",
  folderPosition: 0, position: 1, authorized: true, favorite: false, kind: "folder", lastOpenedAt: 1,
};
const secondary = { ...main, id: "server", name: "Backend", folderPosition: 1, authorized: false };
const other = { ...main, id: "kit", name: "Kit", workspaceId: "design", workspaceName: "设计", position: 0 };
const loose = { ...main, id: "none", projectless: true as const, name: "private-cwd", workspaceName: undefined };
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

it("keeps the projectless action available with an empty sidebar and hides virtual folder controls", () => {
  const empty = sidebar([]);
  expect(empty).toContain('aria-label="新建无项目会话"');
  expect(empty).toContain('aria-label="添加项目"');
  const html = sidebar([loose], [{ ...task, projectId: loose.id }], {
    sessions: [{ id: "terminal", kind: "terminal", projectId: loose.id, title: "错误终端" }],
  });
  expect(html).toContain('aria-label="无项目"');
  expect(html).toContain("查看接口");
  expect(html).not.toMatch(/管理项目|错误终端|private-cwd|新建终端/);
});

it("renders logical roots in order and keeps each folder, its authorization and the selected thread", () => {
  const html = sidebar([secondary, main, other], [task], {
    projectId: secondary.id, conversationId: task.conversationId,
  });
  expect(html).toMatch(/管理项目 设计.*管理项目 应用.*Frontend.*主目录.*Backend.*只读.*查看接口/s);
  expect(html.match(/data-sidebar-row="project"/g)).toHaveLength(2);
  expect(html.match(/data-sidebar-row="workspace"/g)).toHaveLength(2);
  expect(html.match(/data-sidebar-row="conversation"/g)).toHaveLength(1);
  expect(html).toMatch(/<\/button><div[^>]*><button[^>]*aria-label="管理会话 查看接口"/);
  expect(html).toMatch(/data-history-key="chat:thread"[^>]*aria-current="page"/);
  expect(html.match(/draggable="true"/g)).toHaveLength(3);
  expect(sidebar([main, other], [task], { disabled: true })).not.toContain('draggable="true"');
  const filtered = sidebar([main, secondary, other], [task], { query: "查看接口" });
  expect(filtered).toContain("管理项目 应用");
  expect(filtered).toContain("Backend");
  expect(filtered).not.toContain("管理项目 设计");
});
