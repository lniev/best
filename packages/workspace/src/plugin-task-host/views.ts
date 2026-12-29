import { pluginResourcesSchema, pluginSdkIdSchema } from "@best/contracts";
import { z } from "zod";
import {
  bindPluginChannel,
  type PackageTarget,
  type ViewHost,
} from "../plugin-runtime";
import { TaskError, type TaskHost } from "../plugin-tasks";
import { anchorSchema, findRow, matchesAnchor } from "./actions";
import { requireLive, sameTarget, type Authority } from "./authority";
import type {
  PluginTaskApproval,
  PluginTaskHost,
  PluginTaskIntent,
  PluginTaskPlatform,
  PluginTaskView,
} from "./types";

const target = pluginResourcesSchema.omit({ files: true });
const taskId = pluginSdkIdSchema;
const intentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("sidebar"), target }),
  z.strictObject({ kind: z.literal("chat"), target, anchor: anchorSchema }),
  z.strictObject({ kind: z.literal("list"), taskId }),
  z.strictObject({ kind: z.literal("card"), taskId, anchor: anchorSchema }),
]);

// The private link variant is never accepted by the public intent parser.
type Linked = { kind: "link"; from: PackageTarget; target: PackageTarget };
function destination(
  auth: Authority,
  kernel: TaskHost,
  intent: PluginTaskIntent | Linked,
) {
  if (intent.kind === "link") {
    if (
      !auth.page(intent.target) ||
      !auth.authorize(intent.from, {
        action: "views.open",
        target: intent.target.viewId,
      })
    )
      throw new TaskError("DENIED");
    return intent.target;
  }
  if ("taskId" in intent) {
    const row = findRow(kernel, intent.taskId);
    if (
      !row.canOpen ||
      (intent.kind === "card" && !matchesAnchor(row, intent.anchor))
    )
      throw new TaskError("DENIED");
    return row.target;
  }
  const item = auth.page(intent.target);
  const allowed =
    intent.kind === "sidebar"
      ? item?.openViews.includes(intent.target.viewId)
      : item?.sdk?.chatPanels.includes(intent.target.viewId);
  if (!allowed) throw new TaskError("DENIED");
  return intent.target;
}

// An approved jump can prepare one independent SDK page. Only transfer
// ownership after the platform accepts it while the source is still live.
async function openNext(
  source: PluginTaskPlatform,
  next: PackageTarget,
  channel: AbortSignal,
  current: () => boolean,
  issue?: () => Promise<PluginTaskView>,
) {
  let pending = true;
  let issued: Promise<PluginTaskView> | undefined;
  const prepareNext = async () => {
    if (!issue || !pending || issued || channel.aborted || !current())
      throw new TaskError("DENIED");
    issued = issue();
    return issued;
  };
  const abandon = () => {
    void issued?.then(
      (ticket) => ticket.close(),
      () => {},
    );
  };
  channel.addEventListener("abort", abandon, { once: true });
  let opened = false;
  try {
    opened =
      (await source.openView(
        next,
        channel,
        issue ? prepareNext : undefined,
      )) === true &&
      !channel.aborted &&
      current();
    return opened;
  } finally {
    pending = false;
    channel.removeEventListener("abort", abandon);
    if (!opened) abandon();
  }
}

type ActiveView = { target: PackageTarget; current(): boolean; close(): void };
type PageApproval = Extract<PluginTaskApproval, { kind: "call" | "cancel" }>;

export function views(auth: Authority) {
  const live = new Set<ActiveView>();
  const instances = new Map<string, ActiveView>();
  const upgrading = new Set<string>();

  function invalidate(id?: string) {
    for (const view of [...live]) {
      if (id ? view.target.installationId === id : !view.current())
        view.close();
    }
  }
  async function approve(action: PageApproval, signal: AbortSignal) {
    const view = instances.get(action.instanceId);
    return (
      !!view &&
      sameTarget(view.target, action.target) &&
      view.current() &&
      (await auth.approve(action, signal)) &&
      !signal.aborted &&
      view.current()
    );
  }

  function prepareView(
    kernel: TaskHost,
    active: (signal: AbortSignal) => AbortSignal,
  ): PluginTaskHost["prepare"] {
    return async (raw, outer) => {
      const parsed = intentSchema.safeParse(raw);
      if (!parsed.success) throw new TaskError("INVALID_REQUEST");
      return prepare(Object.freeze(parsed.data), outer);
    };
    async function prepare(
      intent: PluginTaskIntent | Linked,
      outer: AbortSignal,
    ): Promise<PluginTaskView> {
      if ("anchor" in intent) Object.freeze(intent.anchor);
      const controller = new AbortController();
      const signal = AbortSignal.any([active(outer), controller.signal]);
      requireLive(signal);
      const target = Object.freeze(destination(auth, kernel, intent));
      if (upgrading.has(target.installationId) || live.size >= 32)
        throw new TaskError("NOT_READY");
      const resumeTaskId = "taskId" in intent ? intent.taskId : undefined;
      let platform: PluginTaskPlatform | undefined;
      let instanceId: string | undefined;
      const close = () => controller.abort();

      function current() {
        if (signal.aborted || upgrading.has(target.installationId))
          return false;
        try {
          return (
            (!platform || platform.current() === true) &&
            !!auth.page(target) &&
            sameTarget(target, destination(auth, kernel, intent))
          );
        } catch {
          return false;
        }
      }
      const view = { target, current, close };
      live.add(view);
      signal.addEventListener(
        "abort",
        () => {
          live.delete(view);
          if (instanceId && instances.get(instanceId) === view)
            instances.delete(instanceId);
        },
        { once: true },
      );
      try {
        if (
          intent.kind !== "link" &&
          !(await auth.approve({ kind: "launch", intent, target }, signal))
        )
          throw new TaskError("DENIED");
        const origin =
          "anchor" in intent
            ? await kernel.anchor(intent.anchor, signal)
            : undefined;
        if (!current()) throw new TaskError("STALE_CONTEXT");

        const attach: PluginTaskView["attach"] = (runtime, link, source) => {
          if (
            platform ||
            runtime.sdk !== true ||
            !current() ||
            instances.has(runtime.instanceId)
          ) {
            close();
            link.close();
            throw new TaskError("STALE_CONTEXT");
          }
          platform = source;
          const id = runtime.instanceId;
          instanceId = id;
          instances.set(id, view);
          // Only T can redeem the actual document, source and challenge. The
          // private binding and any anchor are consumed at handshake, not load.
          const host: ViewHost = {
            current,
            disconnected: close,
            taskErrorCode: (e) => (e instanceof TaskError ? e.code : undefined),
            context() {
              const { locale, theme, platform } = source.context();
              return {
                locale,
                theme,
                platform,
                ...(resumeTaskId ? { taskId: resumeTaskId } : {}),
              };
            },
            authorize(c) {
              if (c.action === "host.call") {
                if (!auth.hostCall || source.context().platform !== "desktop")
                  return "unsupported";
                return !resumeTaskId && current() && auth.authorize(target, c);
              }
              if (c.action !== "views.open" && !auth.registered)
                return "unsupported";
              if (resumeTaskId && c.action === "services.call") return false;
              return current() && auth.authorize(target, c);
            },
            async hostCall(input, channel) {
              const run = auth.hostCall;
              if (!run || source.context().platform !== "desktop")
                throw new TaskError("UNSUPPORTED");
              const allowed = () =>
                !resumeTaskId &&
                !channel.aborted &&
                current() &&
                auth.authorize(target, {
                  action: "host.call",
                  target: input.action,
                });
              if (!allowed()) throw new TaskError("DENIED");
              const result = await run(target, input, channel, id);
              if (!allowed()) throw new TaskError("ACCESS_REVOKED");
              return result;
            },
            bindTasks(channel) {
              if (!current()) throw new TaskError("STALE_CONTEXT");
              return kernel.bind({
                target,
                instanceId: id,
                signal: channel,
                origin,
                resumeTaskId,
              });
            },
            async approveOpen(viewId, channel) {
              return (
                current() &&
                auth.approve(
                  { kind: "open", target, instanceId: id, viewId },
                  channel,
                )
              );
            },
            async openView(viewId, channel) {
              if (
                !current() ||
                channel.aborted ||
                !auth.authorize(target, {
                  action: "views.open",
                  target: viewId,
                })
              )
                return false;
              const next = Object.freeze({ ...target, viewId });
              return openNext(
                source,
                next,
                channel,
                current,
                auth.page(next)
                  ? () =>
                      prepare(
                        { kind: "link", target: next, from: target },
                        outer,
                      )
                  : undefined,
              );
            },
          };
          try {
            bindPluginChannel(runtime, target, link, host, signal, (status) => {
              try {
                source.onStatus(status);
              } finally {
                if (status !== "ready") close();
              }
            });
          } catch {
            close();
            link.close();
            throw new TaskError("NOT_READY");
          }
        };
        return Object.freeze({ target, signal, close, attach });
      } catch (error) {
        close();
        throw error;
      }
    }
  }
  return { prepareView, approve, invalidate, upgrading };
}
