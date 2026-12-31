import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { LocalTask, LocalSnapshot } from "@best/desktop-sdk";
import { approvalLocation } from "../../../../../src/renderer/src/workbench/approval-location";
import { TaskTurn } from "../../../../../src/renderer/src/agent/transcript";
import {
  LiveApproval,
  TaskApproval,
} from "../../../../../src/renderer/src/agent/task-approval";

const task: LocalTask = {
  id: "first",
  agentId: "kimi",
  modelId: "default",
  conversationId: "side",
  projectId: "project",
  createdAt: 1,
  status: "waiting",
  prompt: "check",
  events: [],
  changes: [],
};
const request = {
  id: "live",
  taskId: "first",
  title: "执行命令",
  detail: "ls <input>",
  source: "Kimi · Atlas",
  remember: "仅允许本会话执行命令",
};
const project = {
  id: "project",
  name: "Atlas",
  authorized: true,
  kind: "folder",
  favorite: false,
  lastOpenedAt: 0,
} as const;
const snapshot: LocalSnapshot = {
  userId: 1,
  agents: [],
  revision: 1,
  projects: [project],
  tasks: [task],
  approval: request,
};
const side = {
  id: "tool",
  kind: "side",
  conversationId: "side",
  projectId: "project",
} as const;
const tools = { open: true, active: "tool", ratio: 500, tabs: [side] };
const main = {
  kind: "local",
  projectId: "project",
  conversationId: "main",
} as const;

it("targets just the owning composer, offering a route back when the side tab is hidden", () => {
  expect(approvalLocation(snapshot, main, tools, false)).toMatchObject({
    main: false,
    side,
    visible: true,
  });
  expect(
    approvalLocation(snapshot, main, { ...tools, open: false }, false),
  ).toMatchObject({ main: false, side, visible: false });
  const duplicate = { ...main, conversationId: "side" };
  expect(approvalLocation(snapshot, duplicate, tools, false)?.main).toBe(true);
  expect(approvalLocation(snapshot, duplicate, tools, true)?.main).toBe(false);
  expect(
    approvalLocation(
      snapshot,
      main,
      { ...tools, active: "other", split: "tool" },
      false,
    )?.visible,
  ).toBe(true);
  expect(
    approvalLocation(
      { ...snapshot, projects: [{ ...project, authorized: false }] },
      main,
      tools,
      false,
    ),
  ).toBeUndefined();
  expect(
    approvalLocation(
      { ...snapshot, tasks: [{ ...task, status: "completed" }] },
      main,
      tools,
      false,
    ),
  ).toBeUndefined();
});

it("renders a live question only in its owning composer without permission buttons", () => {
  const row = { ...task, agentId: "claude" as const };
  const approval = {
    ...request, title: "请回答问题", source: "Claude Code", detail: "", remember: undefined,
    questions: [{
      question: "保留哪些功能？", header: "范围", multiSelect: false,
      options: [{ label: "全部", description: "保留现有功能" }, { label: "精简", description: "" }],
    }],
  };
  const history = renderToStaticMarkup(
    <LiveApproval.Provider value={approval}>
      <TaskTurn
        task={{ ...row, events: [{
          seq: 1, kind: "progress", text: "向你提问",
          activity: { id: "q1", action: "tool", state: "running" },
        }] }}
        agentName="Claude Code" modelName="默认" busy={false} disabled={false}
        authorized send={vi.fn()} onPreview={vi.fn()}
      />
    </LiveApproval.Provider>,
  );
  expect(history).toContain("等待回答");
  expect(history).not.toMatch(/等待确认|data-question-id|data-approval-choice/);
  for (const current of [main, { ...main, conversationId: row.conversationId }]) {
    const location = approvalLocation({ ...snapshot, tasks: [row], approval }, current, tools, false)!;
    const cards = [location.main, !location.main && !!location.side].map(owns =>
      renderToStaticMarkup(
        <LiveApproval.Provider value={owns ? location.request : undefined}>
          <TaskApproval task={row} disabled={false} send={vi.fn()} />
        </LiveApproval.Provider>,
      )).join("");
    expect(cards.match(/data-approval-card="question"/g)).toHaveLength(1);
    expect(cards).toContain("保留哪些功能？");
    expect(cards).toContain('data-question-action="submit"');
    expect(cards).not.toMatch(/data-approval-choice|仅本次允许|拒绝|<pre/);
  }
});

it("binds each choice to a live ID and suppresses session access when the request is one-time only", () => {
  function render(row: LocalTask, approval?: LocalSnapshot["approval"]) {
    return renderToStaticMarkup(
      <LiveApproval.Provider value={approval}>
        <TaskApproval task={row} disabled={false} send={() => {}} />
      </LiveApproval.Provider>,
    );
  }
  expect(render(task)).toBe("");
  expect(render({ ...task, status: "completed" }, request)).toBe("");
  expect(render({ ...task, id: "other" }, request)).toBe("");
  const body = render(task, request);
  expect(body).toContain("ls &lt;input&gt;");
  expect(body).not.toContain("继续确认");
  expect(body.match(/data-approval-id="live"/g)).toHaveLength(3);
  for (const choice of ["session", "once", "deny"])
    expect(body).toContain('data-approval-choice="' + choice + '"');
  const once = render(task, { ...request, remember: undefined });
  expect(once).not.toContain('data-approval-choice="session"');
  expect(once.match(/data-approval-id="live"/g)).toHaveLength(2);
  const scoped = render(task, {
    ...request,
    persist: "本项目所有任务执行命令均被允许",
  });
  expect(scoped).toContain("本项目所有任务执行命令均被允许");
  expect(scoped).not.toContain("仅允许本会话执行命令");
  expect(scoped).not.toContain("此请求仅允许本次授权。");
  expect(
    [...scoped.matchAll(/data-approval-choice="(\w+)"/g)].map((m) => m[1]),
  ).toEqual(["deny", "once", "session", "project"]);
  expect(scoped.match(/data-approval-id="live"/g)).toHaveLength(4);
  const scopedButton = scoped.match(
    /<button[^>]*data-approval-choice="project"[^>]*>([^<]*)<\/button>/,
  );
  expect(scopedButton?.[0]).toContain('data-approval-id="live"');
  expect(scopedButton?.[1]).toBe("本项目始终允许");
  expect(scopedButton?.[0]).toContain('data-primary="true"');
  const networked = render(task, {
    ...request,
    persist: "本项目所有任务执行命令均被允许",
    allowNetwork: true,
  });
  expect(networked).not.toContain('data-approval-choice="project"');
  expect(networked).not.toContain("本项目所有任务执行命令均被允许");
  expect(networked).toContain("仅允许本会话执行命令");
  expect(networked).toContain('data-approval-choice="session"');
  expect(networked).toContain('data-approval-choice="once"');
  expect(networked.match(/data-approval-id="live"/g)).toHaveLength(3);
});

it("shows the remaining host deadline and disables stale decisions without submitting one", () => {
  const send = vi.fn();
  const render = (expiresAt: number) => renderToStaticMarkup(
    <LiveApproval.Provider value={{ ...request, expiresAt }}>
      <TaskApproval task={task} disabled={false} send={send} />
    </LiveApproval.Provider>,
  );
  vi.useFakeTimers();
  try {
    const expiresAt = Date.now() + 300_000;
    expect(render(expiresAt)).toContain("5:00 后失效");
    vi.advanceTimersByTime(276_000);
    expect(render(expiresAt)).toContain("0:24 后失效");
    vi.advanceTimersByTime(24_000);
    const expired = render(expiresAt);
    expect(expired).toContain("审批已超时");
    expect(expired.match(/<button[^>]*disabled/g)).toHaveLength(3);
    expect(send).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
