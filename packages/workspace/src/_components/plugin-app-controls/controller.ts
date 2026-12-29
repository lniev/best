import {
  pluginAppFieldsSchema,
  pluginAppResultSchema,
  pluginReadAtSchema,
  preparePluginAppReadSchema,
  type PluginAppFields,
  type PluginAppResult,
  type PreparePluginAppRead,
} from "@best/contracts";
import type {
  AppAction,
  AppPanel,
  AppSources,
  AppTool,
} from "../../plugin-app-host";
import { accepts, match, toolSchema } from "../../plugin-app-host/validation";

type Args = PreparePluginAppRead["args"];
type Decision = "allow" | "deny";

// This port stays inside the top-level host or isolated preload. Only the
// platform can turn a live local button event into a one-use App12 gesture.
export type AppControlsPort = Readonly<{
  signal: AbortSignal;
  current(): boolean;
  sources(signal: AbortSignal): Promise<AppSources>;
  input(sources: AppSources, tool: AppTool, event: MouseEvent): Promise<void>;
  prepare(key: string, args: Args, event: MouseEvent): Promise<void>;
  decide(key: string, decision: Decision, event: MouseEvent): Promise<void>;
  close(): void;
}>;
export type AppControls = Readonly<{
  present(panel: AppPanel): void;
  clear(): void;
  unmount(): void;
}>;

export type Screen =
  | { kind: "idle"; notice?: string }
  | { kind: "loading" }
  | { kind: "options"; tools: readonly AppTool[] }
  | { kind: "pending"; action: AppAction }
  | { kind: "input"; tool: AppTool; fields: PluginAppFields }
  | { kind: "approval"; tool: AppTool; args: Args }
  | { kind: "result"; tool: AppTool; output: PluginAppResult["output"] }
  | { kind: "closed"; uncertain?: true };

export function createControls(
  port: AppControlsPort,
  show: (screen: Screen) => void,
) {
  let screen: Screen = { kind: "idle" };
  let scope: AbortController | undefined;
  let sources: AppSources | undefined;
  let chosen: AppTool | undefined;
  let key: string | undefined;
  let due = 0;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let delivery: AppPanel | undefined;
  const used = new WeakSet<MouseEvent>();

  function display(next: Screen) {
    screen = next;
    show(next);
  }
  function release() {
    clearTimeout(timeout);
    due = 0;
    delivery = undefined;
    key = undefined;
    chosen = undefined;
    sources?.signal.removeEventListener("abort", expired);
    sources = undefined;
    const previous = scope;
    scope = undefined;
    previous?.abort();
  }
  function close() {
    if (screen.kind === "closed") return;
    port.signal.removeEventListener("abort", close);
    display(
      screen.kind === "pending" && screen.action === "allow"
        ? { kind: "closed", uncertain: true }
        : { kind: "closed" },
    );
    release();
    try {
      port.close();
    } catch {
      /* A lost host cannot restore a closed panel. */
    }
  }
  function reset(notice?: string) {
    release();
    if (screen.kind !== "closed") display({ kind: "idle", notice });
  }
  function expired() {
    if (screen.kind === "options") reset("工具选择已过期，请重新查询。");
    else close();
  }
  function live() {
    try {
      return (
        screen.kind !== "closed" &&
        !port.signal.aborted &&
        port.current() === true &&
        (!due || Date.now() < due) &&
        (!sources || (!sources.signal.aborted && sources.current() === true))
      );
    } catch {
      return false;
    }
  }
  function click(current: Screen, e: MouseEvent) {
    if (
      screen !== current ||
      !e.isTrusted ||
      e.type !== "click" ||
      e.detail > 1 ||
      used.has(e)
    )
      return false;
    used.add(e);
    if (live()) return true;
    close();
    return false;
  }
  async function query(current: Screen, event: MouseEvent) {
    if (screen.kind !== "idle" || !click(current, event)) return;
    const request = new AbortController();
    scope = request;
    display({ kind: "loading" });
    try {
      const result = await port.sources(request.signal);
      if (scope !== request) return;
      if (!live()) return close();
      if (
        result.signal.aborted ||
        !result.current() ||
        !result.sidebarView ||
        !pluginReadAtSchema.safeParse(result.at).success ||
        result.tools.length > 64 ||
        result.tools.some((tool) => !toolSchema.safeParse(tool).success)
      )
        throw new Error();
      sources = result;
      result.signal.addEventListener("abort", expired, { once: true });
      display({ kind: "options", tools: result.tools });
    } catch {
      if (scope === request) reset("暂时无法核对绑定，请重新查询。");
    }
  }
  function present(panel: AppPanel) {
    if (
      screen.kind !== "pending" ||
      delivery ||
      !live() ||
      !(
        (screen.action === "input" && panel.kind === "input") ||
        (screen.action === "prepare" && panel.kind === "approval") ||
        (screen.action === "allow" && panel.kind === "result")
      )
    ) {
      close();
      throw new Error("查询已失效");
    }
    delivery = structuredClone(panel);
  }
  function clear() {
    delivery = undefined;
    if (screen.kind === "pending") show(screen);
    else if (screen.kind !== "closed") close();
  }
  function arm(ms: number, until = Date.now() + ms) {
    clearTimeout(timeout);
    due = Math.min(Date.now() + ms, until);
    if (!Number.isFinite(due) || Date.now() >= due) throw new Error();
    timeout = setTimeout(close, due - Date.now());
  }

  function finish(action: AppAction, args?: Args) {
    const panel = delivery;
    delivery = undefined;
    if (!chosen || !live()) return close();
    if (action === "deny" && !panel)
      return reset("已拒绝本次查询，未调用工具。");
    if (!panel) return close();
    if (panel.kind === "result") {
      const output = pluginAppResultSchema.shape.output.parse(panel.output);
      arm(30000);
      display({ kind: "result", tool: chosen, output });
      return;
    }
    if (!panel.key) return close();
    arm(30000, Date.parse(panel.expiresAt));
    key = panel.key;
    if (panel.kind === "input") {
      const fields = pluginAppFieldsSchema.parse(panel.fields);
      display({ kind: "input", tool: chosen, fields });
      return;
    }
    if (!match(chosen, panel.tool) || !match(args, panel.args)) return close();
    display({ kind: "approval", tool: chosen, args: panel.args });
  }

  // Lock before calling the host, but keep the exact button mounted until
  // the platform has consumed the native event in this synchronous stack.
  async function run(
    action: AppAction,
    send: () => Promise<void>,
    args?: Args,
  ) {
    const pending: Screen = { kind: "pending", action };
    screen = pending;
    key = undefined;
    try {
      const result = send();
      if (screen === pending) show(pending);
      await result;
      if (screen === pending) finish(action, args);
    } catch {
      close();
    }
  }
  function select(current: Screen, tool: AppTool, event: MouseEvent) {
    const list = sources;
    if (
      screen.kind !== "options" ||
      !list ||
      !list.tools.includes(tool) ||
      !click(current, event)
    )
      return;
    chosen = tool;
    return run("input", () => port.input(list, tool, event));
  }
  function prepare(current: Screen, args: Args, event: MouseEvent) {
    const value = key;
    if (screen.kind !== "input" || !value || !click(current, event)) return;
    const parsed = preparePluginAppReadSchema.shape.args.safeParse(args);
    if (!parsed.success || !accepts(screen.fields, parsed.data)) return close();
    const exact = parsed.data;
    return run(
      "prepare",
      () => port.prepare(value, structuredClone(exact), event),
      exact,
    );
  }
  function decide(current: Screen, decision: Decision, event: MouseEvent) {
    const value = key;
    if (screen.kind !== "approval" || !value || !click(current, event)) return;
    return run(decision, () => port.decide(value, decision, event));
  }
  function cancel(current: Screen) {
    if (current !== screen) return;
    if (screen.kind === "options" || screen.kind === "loading") reset();
    else close();
  }
  port.signal.addEventListener("abort", close, { once: true });
  if (!live()) close();
  else show(screen);
  return { query, select, prepare, decide, cancel, present, clear, close };
}
export type ControlActions = Pick<
  ReturnType<typeof createControls>,
  "query" | "select" | "prepare" | "decide" | "cancel"
>;
