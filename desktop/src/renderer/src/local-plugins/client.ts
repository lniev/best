import type { LocalCommand, LocalIssue, LocalReply } from "../../../shared/local-plugins";
import type { DiffViewHost } from "../document-diff/session";

type Command<T> = T extends { n: number } ? Omit<T, "n"> : never;
export type Action = Command<LocalCommand>;
export type Catalog = Extract<LocalReply, { items: unknown }>;
export type PanelState = {
  data?: Catalog;
  issue?: LocalIssue;
  pending?: LocalCommand["action"];
  viewing?: DiffViewHost;
  disconnected?: boolean;
};

export const progressing = (state: string) =>
  ["pending", "running", "cancelling", "clearing"].includes(state);

export function newOrder(pins: number[], row: number, change: "pin" | "unpin" | "up" | "down") {
  const order = pins.filter((id) => id !== row);
  if (change === "unpin") return order;
  const position = change === "pin" ? order.length : pins.indexOf(row) + (change === "up" ? -1 : 1);
  order.splice(Math.max(0, position), 0, row);
  return order;
}

type Item = Catalog["items"][number];

export function isReader(item: Item) {
  return item.kind === undefined || item.kind === "local-reader";
}

export function webAction(data: Catalog, item: Item) {
  if (item.kind !== "local-web" || !item.enabled) return;
  if (item.webState === "opening" || item.webState === "open") return "stopWeb";
  if (item.webState === "idle" && data.webOpen === null) return "openWeb";
}

// Web opening can wait on native approval. Read the current view's new row
// number before allowing a stop. Never infer a live instance from a click.
export function connectLocal(
  port: MessagePort,
  render: (state: PanelState) => void,
  focus: (task: number) => void,
) {
  let sequence = 0;
  let pending: LocalCommand | undefined;
  let webPoll: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let data: Catalog | undefined;
  let issue: LocalIssue | undefined;
  let opening: number | undefined;
  let viewer: DiffViewHost | undefined;
  let returned: number | undefined;
  let active = true;
  let previousReadFailed = false;

  function paint() {
    if (active)
      render({
        data,
        issue,
        pending: pending?.action,
        viewing: opening && pending?.action !== "view" ? viewer : undefined,
      });
  }
  function stop() {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    port.onmessage = null;
    port.onmessageerror = null;
    port.removeEventListener("close", end);
    pending = undefined;
    webPoll = undefined;
    data = undefined;
    opening = undefined;
    viewer = undefined;
    try {
      port.postMessage({ n: ++sequence, action: "leave" });
    } catch {
      /* Already disconnected. */
    } finally {
      port.close();
    }
  }
  function end() {
    if (!active) return;
    stop();
    render({ issue: "stale", disconnected: true });
  }
  function request(action: Action) {
    const stopping = action.action === "stopWeb" && pending?.action === "openWeb";
    if (
      !active ||
      (pending && !stopping && (pending.action !== "read" || action.action === "read")) ||
      (opening && action.action !== "read") ||
      action.action === "leave"
    )
      return;
    if (action.action !== "read" && !data) return;
    if (action.action === "installWeb" && data?.webInstall !== null) return;
    if ("row" in action && data) {
      const item = data.items.find((i) => i.row === action.row);
      if (!item || (action.action === "compare" && !isReader(item))) return;
      if (
        (action.action === "openWeb" || action.action === "stopWeb") &&
        webAction(data, item) !== action.action
      )
        return;
    }
    webPoll = undefined;
    clearTimeout(timer);
    if (action.action !== "read") returned = undefined;
    if (action.action === "view") opening = action.task;
    pending = { ...action, n: ++sequence };
    if (action.action !== "read") issue = undefined;
    try {
      port.postMessage(pending);
    } catch {
      end();
      return;
    }
    if (action.action !== "read" || !data) paint();
    if (action.action === "openWeb" || action.action === "stopWeb") refresh();
  }
  function refresh() {
    if (!active || webPoll !== undefined) return;
    clearTimeout(timer);
    if (pending?.action === "openWeb" || pending?.action === "stopWeb") {
      timer = setTimeout(() => {
        webPoll = ++sequence;
        try {
          port.postMessage({ action: "read", n: webPoll });
        } catch {
          end();
        }
      }, 400);
    } else if (
      !pending &&
      (opening ||
        data?.tasks.some((t) => progressing(t.state)) ||
        data?.items.some(
          (i) =>
            i.kind === "local-web" &&
            (i.webState === "open" || i.webState === "opening" || i.webState === "stopping"),
        ))
    ) {
      timer = setTimeout(() => request({ action: "read" }), 800);
    }
  }
  port.onmessage = ({ data: reply, ports }: MessageEvent<LocalReply>) => {
    for (const extra of ports) extra.close();
    if (!active) return;
    if (ports.length || !reply || typeof reply !== "object") return end();
    if ("focus" in reply) {
      if (returned === reply.focus && !viewer) {
        returned = undefined;
        paint();
        focus(reply.focus);
        refresh();
      }
      return;
    }
    if (!Number.isSafeInteger(reply.n) || reply.n < 1) return end();
    if (reply.n > sequence) return end();
    // Authority loss applies to the entire port, even if stop superseded open.
    if ("issue" in reply && (reply.issue === "offline" || reply.issue === "blocked")) {
      stop();
      render({ issue: reply.issue, disconnected: reply.issue !== "blocked" });
      return;
    }
    if (!pending || (reply.n !== pending.n && reply.n !== webPoll)) return;
    const polling = reply.n === webPoll;
    webPoll = undefined;
    const op = polling ? "read" : pending.action;
    if (!polling) pending = undefined;
    if ("issue" in reply) {
      issue = reply.issue;
      if (polling) {
        stop();
        render({ issue, disconnected: true });
        return;
      }
      if (op === "view") {
        if (viewer) return end();
        opening = undefined;
      }
      if (op === "read") {
        if (viewer) return end();
        data = undefined;
      } else {
        data = undefined;
        paint();
        request({ action: "read" });
        return;
      }
    } else {
      if (!Array.isArray(reply.items) || !Array.isArray(reply.pins) || !Array.isArray(reply.tasks))
        return end();
      const readers = new Set(reply.items.filter(isReader).map((item) => item.row));
      data = { ...reply, tasks: reply.tasks.filter((task) => readers.has(task.row)) };
      if (op !== "read" || previousReadFailed) issue = undefined;
    }
    previousReadFailed = !data;
    paint();
    refresh();
  };
  port.onmessageerror = end;
  port.addEventListener("close", end);
  request({ action: "read" });
  return {
    request,
    stop,
    mount(host: DiffViewHost) {
      if (!active || !opening || viewer) {
        queueMicrotask(() => host.back());
        return () => {};
      }
      viewer = host;
      paint();
      return () => {
        if (viewer !== host) return;
        viewer = undefined;
        if (active) {
          // A revoked view does not receive a return-focus message.
          returned = opening;
          opening = undefined;
          paint();
          refresh();
        }
      };
    },
  };
}
