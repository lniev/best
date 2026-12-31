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
import { TaskTurn } from "../../../../../src/renderer/src/agent/transcript";

function renderTurn(task: LocalTask) {
  return renderToStaticMarkup(
    <TaskTurn
      task={task}
      agentName="Kimi Code"
      modelName={task.modelId}
      busy={false}
      disabled={false}
      authorized={false}
      send={vi.fn()}
      onPreview={vi.fn()}
    />,
  );
}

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
  it("keeps the displayed model's usage during verification without enabling compaction", () => {
    const { popover, send } = controls({ model: undefined, displayModelId: "m" });
    expect(popover.usage).toEqual(usage);
    expect(popover.compact).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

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

  it("shows a cache hit count relative to input, distinguishes zero and explains a missing rate", () => {
    const render = (cached?: number) => renderToStaticMarkup(
      <ContextUsageStats usage={{ input: 2000, output: 500, total: 2500, cached }} popup />,
    );
    expect(render(1500)).toMatch(/缓存命中.*1,500.*75%/);
    expect(render(0)).toMatch(/缓存命中.*>0<.*0%/);
    expect(render()).toMatch(/缓存命中.*未上报.*输出速度.*暂无有效读数/);
    const pending = renderToStaticMarkup(<ContextUsageStats usage={{ used: 400, window: 1000 }} popup measuring />);
    expect(pending).toContain("等待模型输出");
    expect(pending).not.toContain("0 tok/s");
  });

  it("includes reported reasoning in both views without adding it or cached tokens to the turn total", () => {
    const counts = { input: 2000, output: 520, total: 2520, cached: 880, reasoning: 270, scope: "turn" as const };
    for (const popup of [true, false]) {
      const html = renderToStaticMarkup(<ContextUsageStats usage={counts} popup={popup} />);
      expect(html).toMatch(/本轮消耗.*2,520.*输入.*2,000.*输出.*520.*推理.*270.*缓存命中.*880/);
    }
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
      { unavailable: "当前 Agent 不可用" },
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

describe("Kimi context controls", () => {
  const agent: LocalAgentInfo = {
    id: "kimi",
    name: "Kimi Code",
    models: [{ id: "m", name: "current" }],
    resume: true,
    available: true,
    autoCompact: false,
  };
  const kimi = turn({ agentId: "kimi", usage: { ...usage, scope: "session" } });
  it.each([false, true])("only asks for the selected Kimi reading on open (side=%s)", (side) => {
    const result = controls({ agent, agentTurns: [kimi] }, side);
    expect(result.send).not.toHaveBeenCalled();
    result.popover.onReadUsage?.();
    expect(result.send).toHaveBeenCalledExactlyOnceWith({ op: "refreshKimiUsage", taskId: kimi.id });
    const complete = { ...kimi, usage: { ...kimi.usage!, cached: 0, speedSource: "decode" as const } };
    expect(controls({ agent, agentTurns: [complete] }, side).popover.onReadUsage).toBeUndefined();
    expect(controls({ agent, agentTurns: [kimi], pending: true }, side).popover.onReadUsage).toBeUndefined();
  });
  it.each([false, true])("renders only the active Kimi rate without reusing a prior reading (side=%s)", (side) => {
    const live = turn({ agentId: "kimi", status: "running", id: "live" });
    function show(running: LocalTask) {
      const { popover } = controls({ agent, pending: true, running, agentTurns: [kimi, running] }, side);
      return renderToStaticMarkup(<ContextUsageStats {...popover} popup />);
    }
    const generating = { ...live, liveOutputRate: { phase: "generating" as const, tokensPerSecond: 61.24 } };
    expect(show(generating)).toContain("约 61.2 tok/s");
    expect(show(generating)).not.toContain("42.6");
    expect(show({ ...generating, status: "waiting" })).toContain("等待审批 · 已暂停");
    expect(show({ ...live, liveOutputRate: { phase: "tool" } })).toContain("工具执行中 · 已暂停");
    expect(show({ ...generating, modelId: "other" })).not.toContain("61.2");
    const { popover } = controls({ agent, agentTurns: [{ ...kimi, usage: { ...usage, speedSource: "decode" } }] }, side);
    const settled = renderToStaticMarkup(<ContextUsageStats {...popover} popup />);
    expect(settled).toContain("42.6 tok/s");
    expect(settled).not.toContain("约 42.6");
  });
  const start = {
    seq: 1,
    kind: "compact",
    text: "正在压缩上下文",
    activity: { action: "compact", id: "kc", state: "running" },
  } as const;
  const done = {
    ...start,
    seq: 2,
    text: "上下文已压缩 · 13,868 → 25,641 Token",
    activity: { ...start.activity, state: "completed" },
  } as const;

  it.each([false, true])(
    "targets Kimi's last completed model and thread (side=%s)",
    (side) => {
      const previous = { ...kimi, modelId: "last" };
      const foreign = turn({ usage, modelId: "m" });
      const { send, submit, matches, popover, show } = controls(
        {
          agent,
          agentTurns: [previous, foreign],
        },
        side,
      );
      const edit = vi.fn();
      expect(popover.usage).toBeUndefined();
      expect(matches(" /usage ")).toBe(true);
      expect(submit("/usage", edit)).toBe(true);
      expect(show).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
      expect(submit("/compact", edit)).toBe(true);
      expect(send).toHaveBeenCalledExactlyOnceWith({
        op: "start",
        ...(side && { side: true }),
        agentId: "kimi",
        modelId: "last",
        projectId: "project",
        conversationId: "thread",
        taskId: expect.any(String),
        permission: "read-only",
        prompt: "压缩上下文",
        compact: true,
      });
      expect(submit("/auto-compact", edit)).toBe(true);
      expect(send).toHaveBeenLastCalledWith({
        op: "setAutoCompact",
        agentId: "kimi",
        enabled: true,
      });
      popover.setAutoCompact?.(false);
      expect(send).toHaveBeenLastCalledWith({
        op: "setAutoCompact",
        agentId: "kimi",
        enabled: false,
      });
    },
  );

  it("does not compact unavailable, empty, busy or foreign sessions", () => {
    for (const blocked of [
      { agentTurns: [] },
      { agentTurns: [turn({})] },
      { agentTurns: [{ ...kimi, resumeIssue: "会话已失效" }] },
      { agent: { ...agent, resume: false } },
      { agent: { ...agent, available: false } },
      {
        pending: true,
        running: { ...turn({ status: "running" }), compact: true },
      },
    ]) {
      const { popover, send, show, commands } = controls({
        agent,
        agentTurns: [kimi],
        ...blocked,
      });
      expect(popover.compacting).toBe(false);
      expect(popover.compact).toBeUndefined();
      expect(popover.compactDisabledReason).toBeTruthy();
      filterCommands(commands, "compact")[0].run();
      expect(send).not.toHaveBeenCalled();
      expect(show).toHaveBeenCalledOnce();
    }
  });

  it("shows a native compaction boundary with the reported counts even in a collapsed activity group", () => {
    const running = turn({
      agentId: "kimi",
      status: "running",
      events: [start],
    });
    expect(controls({ agent, running, pending: true }).popover.compacting).toBe(
      true,
    );
    const native = {
      ...running,
      status: "completed" as const,
      events: [start, done],
    };
    const markup = renderTurn(native);
    expect(markup).toContain(done.text);
    expect(markup).not.toContain("正在压缩");
    expect(markup).not.toContain("data-activity-trigger");
    const reading = contextReading([kimi, native], "m");
    expect(reading.compressed).toBe(true);
    expect(reading.usage?.used).toBeUndefined();
    expect(reading.usage?.total).toBe(usage.total);
    expect(reading.usage?.tokensPerSecond).toBeUndefined();
    const measured = { used: 25641, window: 128000 };
    expect(contextReading([kimi, { ...native, usage: measured }], "m")).toEqual(
      { usage: measured, stale: false, compressed: true },
    );
    const stats = renderToStaticMarkup(<ContextUsageStats usage={measured} />);
    expect(stats).toContain("25,641");
    expect(stats).not.toContain("累计消耗");
  });

  it("treats a provider cancellation as cancelled even if command execution rejected", () => {
    const task = turn({
      agentId: "kimi",
      compact: true,
      status: "failed",
      events: [
        start,
        { ...done, activity: { ...done.activity, state: "cancelled" } },
      ],
    });
    const html = renderTurn(task);
    expect(html).toContain("已取消压缩");
    expect(html).not.toContain(done.text);
    expect(contextReading([kimi, task], "m").compressed).toBe(false);
  });

  it("uses a fresh Kimi session total after compaction without adding the displayed token counts", () => {
    const fresh = {
      used: 25641,
      window: 128000,
      scope: "session" as const,
      input: 31000,
      output: 100,
      total: 31100,
    };
    const result = contextReading(
      [kimi, { ...kimi, compact: true, usage: fresh, events: [start, done] }],
      "m",
    );
    expect(result).toEqual({ usage: fresh, compressed: true, stale: false });
    const html = renderToStaticMarkup(<ContextUsageStats {...result} popup />);
    expect(html).toContain("25,641");
    expect(html).toContain("31,100");
    expect(html).not.toContain("13,868");
    expect(html).not.toContain("328,410");
  });

  it.each([
    ["running", "正在压缩上下文"],
    ["failed", "压缩失败"],
    ["cancelled", "已取消压缩"],
    ["interrupted", "压缩已中断"],
    ["completed", done.text],
  ] as const)(
    "renders a single %s compact row, without a question or private summary",
    (status, label) => {
      const task = turn({
        agentId: "kimi",
        compact: true,
        status,
        prompt: "not a question",
        events: [
          start,
          ...(status === "completed" ? [done] : []),
          { kind: "summary", seq: 3, text: "private summary" },
          ...(status === "failed"
            ? [{ seq: 4, kind: "error" as const, text: "原生会话已过期" }]
            : []),
        ],
      });
      const html = renderTurn(task);
      expect(html).toContain(label);
      expect(html).not.toContain("not a question");
      expect(html).not.toContain("private summary");
      if (status === "failed") expect(html).toContain("原生会话已过期");
      const reading = contextReading([kimi, task], "m");
      expect(reading.usage?.used).toBe(
        status === "completed" ? undefined : usage.used,
      );
      expect(reading.stale).toBe(true);
    },
  );
});
