import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { LocalAgentInfo, LocalTask } from "@best/desktop-sdk";
import {
  ContextUsagePopover,
  ContextUsageStats,
  filterCommands,
} from "@best/workspace/context";
import {
  contextControls,
  contextReading,
} from "../../../../../src/renderer/src/agent/context-usage";

const usage = {
  used: 194560,
  window: 256000,
  input: 286210,
  output: 42200,
  total: 328410,
  tokensPerSecond: 42.6,
};

function turn(fields: Partial<LocalTask>): LocalTask {
  return {
    id: "one",
    projectId: "project",
    conversationId: "thread",
    modelId: "m",
    agentId: "codex",
    status: "completed",
    createdAt: 1,
    prompt: "prompt",
    changes: [],
    events: [],
    ...fields,
  };
}

function controls(
  overrides: Partial<Parameters<typeof contextControls>[0]> = {},
  side = false,
) {
  const model = { id: "m", name: "model" };
  const agent: LocalAgentInfo = {
    id: "codex",
    name: "Codex",
    models: [model],
    available: true,
    resume: true,
    autoCompact: false,
  };
  const send = vi.fn();
  const show = vi.fn();
  const context = contextControls(
    {
      agent,
      model,
      pending: false,
      running: undefined,
      atLimit: false,
      unavailable: undefined,
      agentTurns: [turn({ usage })],
      ...overrides,
    },
    {
      permission: "read-only",
      disabled: false,
      authorized: true,
      send,
      show,
      side,
    },
  );
  return { ...context, send, show };
}

describe("context meter", () => {
  it("uses the current model's latest reading without summing cumulative totals", () => {
    const history = [
      turn({ usage: { ...usage, total: 12 } }),
      turn({ usage }),
      turn({ status: "queued" }),
      turn({ status: "scheduled" }),
    ];
    expect(contextReading(history, "m")).toEqual({
      usage,
      stale: false,
      compressed: false,
    });
    expect(contextReading(history, "other")).toEqual({});
    const html = renderToStaticMarkup(
      <ContextUsageStats {...contextReading(history, "m")} popup />,
    );
    for (const value of [
      "76%",
      "194,560",
      "61,440",
      "256,000",
      "累计消耗",
      "328,410",
      "42.6 tok/s",
    ])
      expect(html).toContain(value);
    const inspector = renderToStaticMarkup(<ContextUsageStats usage={usage} />);
    expect(inspector).not.toContain("tok/s");
  });

  it("marks a previous reading while a new turn is running and hides old speed", () => {
    const result = contextReading(
      [turn({ usage }), turn({ status: "running" })],
      "m",
    );
    expect(result.stale).toBe(true);
    const html = renderToStaticMarkup(<ContextUsageStats {...result} popup />);
    expect(html).toContain("上次记录");
    expect(html).not.toContain("42.6");
  });

  it("colors the ring and progress at 70% and 90% without rounding up", () => {
    for (const [used, level] of [
      [699, undefined],
      [700, "warn"],
      [899, "warn"],
      [900, "danger"],
    ] as const) {
      const value = { used, window: 1000 };
      const ring = renderToStaticMarkup(<ContextUsagePopover usage={value} />);
      const stats = renderToStaticMarkup(<ContextUsageStats usage={value} />);
      for (const markup of [ring, stats]) {
        if (level) expect(markup).toContain('data-level="' + level + '"');
        else expect(markup).not.toContain("data-level");
      }
    }
  });

  it("does not revive an old window across a manual or native compaction", () => {
    const done = turn({ compact: true });
    const native = turn({
      events: [{ kind: "compact", seq: 1, text: "上下文已压缩" }],
    });
    for (const task of [done, native]) {
      const history = [turn({ usage }), task, turn({ status: "queued" })];
      expect(contextReading(history, "m")).toEqual({
        compressed: true,
        stale: true,
        usage: { input: usage.input, output: usage.output, total: usage.total },
      });
      expect(
        contextReading(
          [turn({ usage: { ...usage, scope: "turn" } }), task],
          "m",
        ),
      ).toEqual({ compressed: true });
      expect(contextReading([...history, turn({ usage })], "m")).toEqual({
        usage,
        stale: false,
        compressed: false,
      });
    }
    const counters = { total: 120, input: 90, output: 30 };
    const reading = contextReading(
      [turn({ usage }), { ...native, usage: counters }],
      "m",
    );
    expect(reading.usage).toEqual(counters);
    expect(renderToStaticMarkup(<ContextUsageStats {...reading} />)).toContain(
      "等待新的窗口用量",
    );
  });

  it("distinguishes missing values, estimates, exact zero and per-turn counts", () => {
    const empty = renderToStaticMarkup(<ContextUsageStats />);
    expect(empty).toContain("尚未收到用量数据");
    expect(empty).not.toContain("0%");
    const onlyWindow = renderToStaticMarkup(
      <ContextUsageStats usage={{ used: 0, window: 100 }} />,
    );
    expect(onlyWindow).toContain("0%");
    expect(onlyWindow).not.toContain("累计消耗");
    const estimate = renderToStaticMarkup(
      <ContextUsageStats
        usage={{ ...usage, estimated: true, scope: "turn" }}
      />,
    );
    expect(estimate).toContain("约 76%");
    expect(estimate).toContain("本轮消耗");
    const partial = renderToStaticMarkup(
      <ContextUsageStats usage={{ input: 1, output: 2, total: 3 }} />,
    );
    expect(partial).toContain("暂未获得完整");
    expect(partial).not.toContain("<progress");
  });
});

describe("local context controls", () => {
  it("offers the meter with no reading or compaction support and never sends fake actions", () => {
    const { commands, popover, show, send, submit } = controls({
      agent: {
        id: "kimi",
        name: "Kimi",
        models: [],
        available: true,
        resume: true,
      },
      agentTurns: [],
    });
    expect(commands.map((item) => item.name)).toEqual(["usage"]);
    const html = renderToStaticMarkup(<ContextUsagePopover {...popover} />);
    expect(html).toContain('aria-label="上下文用量"');
    expect(popover.setAutoCompact).toBeUndefined();
    expect(popover.compact).toBeUndefined();
    commands[0].run();
    const edit = vi.fn();
    expect(submit("/compact", edit)).toBe(true);
    expect(submit("/auto-compact", edit)).toBe(true);
    expect(submit("请解释 /compact", edit)).toBe(false);
    expect(show).toHaveBeenCalledTimes(3);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the slash action and switch bound to the same snapshot setting", () => {
    const { commands, popover, send } = controls();
    expect(popover.autoCompact).toBe(false);
    commands.find((cmd) => cmd.name === "auto-compact")?.run();
    popover.setAutoCompact?.(false);
    expect(send.mock.calls).toEqual([
      [{ op: "setAutoCompact", agentId: "codex", enabled: true }],
      [{ op: "setAutoCompact", agentId: "codex", enabled: false }],
    ]);
  });

  it("keeps /compact ahead of /auto-compact while blocked", () => {
    for (const reason of [
      { pending: true },
      { atLimit: true },
      { agentTurns: [] },
    ]) {
      const { commands, popover, show, send } = controls(reason);
      expect(popover.compact).toBeUndefined();
      filterCommands(commands, "compact")[0].run();
      expect(show).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
    }
  });

  it("targets the existing side thread without carrying a draft or granting permissions", () => {
    const { popover, send } = controls({}, true);
    popover.compact?.();
    expect(send).toHaveBeenCalledExactlyOnceWith({
      op: "start",
      side: true,
      agentId: "codex",
      conversationId: "thread",
      projectId: "project",
      modelId: "m",
      compact: true,
      prompt: "压缩上下文",
      permission: "read-only",
      taskId: expect.any(String),
    });
  });
});
