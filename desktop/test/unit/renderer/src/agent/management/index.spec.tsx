import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AgentManagement as SharedAgentManagement } from "@best/workspace";
import { AgentManagement } from "../../../../../../src/renderer/src/agent/management";

const common = {
  models: [{ id: "cloud-model", name: "平台模型甲", isDefault: true }],
  busy: false,
  disabled: false,
  checkingModels: false,
  reloadModels() {},
  onChat() {},
};

it("shows cloud models and no local commands when no desktop host is connected", () => {
  const html = renderToStaticMarkup(<SharedAgentManagement {...common} />);
  expect(html).toContain("平台模型甲");
  expect(html).toContain("平台默认");
  expect(html).toContain("用 Everon Cloud 新建会话");
  expect(html).toContain("刷新模型");
  expect(html).not.toMatch(/重新检测|选择程序|默认 Agent|搜索 Agent|本机/);
});

it("adds local choices and settings without a second cloud entry in the desktop host", () => {
  const html = renderToStaticMarkup(
    <AgentManagement
      {...common}
      send={async () => undefined}
      snapshot={{
        userId: 1,
        revision: 1,
        defaultAgentId: "codex",
        agents: [
          {
            id: "codex",
            name: "Codex",
            available: true,
            resume: true,
            models: [],
          },
        ],
        projects: [],
        tasks: [],
      }}
    />,
  );
  expect(html.match(/data-agent="cloud"/g)).toHaveLength(1);
  expect(html).toContain("重新检测");
  expect(html).toContain("默认 Agent");
  expect(html).toContain("搜索 Agent");
  expect(html).toContain("Codex 启用状态");
  expect(html).toContain("用 Codex 新建会话");
});

it("不显示已下线的默认引擎", () => {
  const snapshot = {
    userId: 1,
    revision: 1,
    defaultAgentId: "best-local" as const,
    agents: [
      {
        id: "best-local" as const,
        name: "Best Local",
        available: true,
        resume: true,
        models: [],
      },
    ],
    projects: [],
    tasks: [],
  };
  const html = renderToStaticMarkup(
    <AgentManagement
      {...common}
      send={async () => undefined}
      snapshot={snapshot}
    />,
  );

  expect(html).not.toContain("best-local");
  expect(html).not.toContain("Best Local");
  expect(html).not.toContain("Everon Local");
  expect(html).toContain("Everon Cloud");
  expect(html).toContain("请选择可用的 Agent");
  expect(html).not.toMatch(/<option[^>]*value="cloud"[^>]*selected/);
});
