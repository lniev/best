import { it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SkillUses } from "../../../../../src/renderer/src/agent/chat-skills";
import type { LocalTask } from "@best/desktop-sdk";

const task: LocalTask = {
  id: "test",
  agentId: "codex",
  projectId: "p",
  modelId: "default",
  createdAt: 1,
  status: "completed",
  events: [],
  changes: [],
  conversationId: "chat",
  prompt: "review-code",
};

const revision = "a".repeat(64);

it("renders empty when task has no skillUses", () => {
  const html = renderToStaticMarkup(<SkillUses task={task} />);
  expect(html.trim()).toBe("");
});

it("renders escaped skill uses with modes, sources and revision", () => {
  const withUses: LocalTask = {
    ...task,
    skillUses: [
      {
        name: "整理<代码>",
        slug: "review-code",
        revision,
        sources: ["笔记", "本机"],
        mode: "manual" as const,
        references: ["refs/<doc>.md"],
      },
      {
        name: "自动审查",
        slug: "auto-check",
        revision: "b".repeat(64),
        sources: ["项目"],
        mode: "auto" as const,
        references: [],
      },
    ],
  };
  const html = renderToStaticMarkup(<SkillUses task={withUses} />);
  expect(html).toContain("<details");
  expect(html).toContain("整理&lt;代码&gt;");
  expect(html).toContain("refs/&lt;doc&gt;.md");
  expect(html).toContain("自动");
  expect(html).toContain("手动");
  expect(html).toContain("笔记");
  expect(html).toContain("本机");
  expect(html).toContain("项目");
  expect(html).toContain(revision.slice(0, 12));
  expect(html).not.toContain("href");
  expect(html).not.toMatch(/<details[^>]*\bopen\b/);
});
