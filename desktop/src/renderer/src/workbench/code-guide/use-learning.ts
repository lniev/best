import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LocalAgentBridge, LocalSnapshot } from "@best/desktop-sdk";
import type { GuideLearningRequest, GuideOverview, GuideSettings } from "@best/contracts";
import type { LearningSession as ReaderSession } from "@best/workspace/code-guide";
import { prerequisitePlan } from "../../../../shared/prerequisites";

export interface LearningSession extends ReaderSession {
  settings(value: GuideSettings): Promise<GuideOverview | undefined>;
  edit(request: Extract<GuideLearningRequest, { op: "merge" | "split" }>): Promise<boolean>;
}

type Op = "overview" | "settings" | "rate" | "merge" | "split";
type View = { scope: string; overview?: GuideOverview; pending: boolean; error?: string };
type Notify = { scope: string; user: string; op: Op; projectId: string; src: number };
const ERR = { overview: "学习数据加载失败，请稍后重试", write: "学习进度保存失败，请稍后重试" } as const;
const BUSY = "操作进行中，请稍候";
const listeners = new Set<(n: Notify) => void>();
const fail = (e: unknown, f: string) => (e instanceof Error && e.message.trim() ? `${f}：${e.message}` : f);
let nextId = 0;

// Slash commands already have the project's settings in the workbench
// snapshot. Don't load the entire knowledge map for each open composer.
export async function saveGuideMode(
  bridge: LocalAgentBridge,
  userId: LocalSnapshot["userId"],
  project: LocalSnapshot["projects"][number],
  auto: GuideSettings["auto"],
) {
  if (!project.authorized || !bridge.guideLearning) throw new Error("项目不可用");
  await bridge.guideLearning({
    op: "settings",
    projectId: project.id,
    settings: { auto, depth: project.guideSettings?.depth ?? "adaptive" },
  });
  const user = userId + "\u0000";
  listeners.forEach((notify) => notify({
    scope: user + project.id, user, op: "settings", projectId: project.id, src: 0,
  }));
}

export function useLearning(bridge: LocalAgentBridge, projectId: string, enabled: boolean, snapshot: LocalSnapshot): LearningSession {
  const userId = snapshot.userId;
  const active = enabled && Boolean(bridge.guideLearning) && Boolean(projectId);
  const scope = `${userId}\u0000${projectId}`;
  const user = `${userId}\u0000`;
  const guideIds = enabled
    ? snapshot.tasks
        .filter((t) => t.status === "completed" && t.guideSummaries?.length)
        .map((t) => t.id)
        .join(",")
    : "";
  const [id] = useState(() => ++nextId);
  const [view, setView] = useState<View>({ scope, pending: false });
  const token = useRef({ scope: "", user: "", epoch: 0, seq: 0, busy: false, queued: false, busyOwner: "" });
  const ticket = useRef({ id, scope, user, projectId, active, bridge });
  const runRef = useRef<(op: Op, request: GuideLearningRequest) => Promise<GuideOverview | undefined>>(
    () => Promise.resolve(undefined),
  );
  const sync = useCallback(
    () => void (ticket.current = { id, scope, user, projectId, active, bridge }),
    [id, scope, user, projectId, active, bridge],
  );
  // 渲染后同步最新参数，run 始终读取最新 enabled/scope/bridge。
  useEffect(sync);

  const run = useCallback((op: Op, request: GuideLearningRequest): Promise<GuideOverview | undefined> => {
    const { id: who, scope: s, user: u, projectId: p, active: on, bridge: b } = ticket.current;
    const call = b.guideLearning;
    const t = token.current;
    if (!on || !call || t.scope !== s || t.user !== u) return Promise.resolve(undefined);
    if (t.busy) {
      if (op === "overview") {
        // 已在读的面板收到刷新：排队到读结束后补读一次，不并发、不丢失、不重发写入。
        t.queued = true;
        return Promise.resolve(undefined);
      }
      setView((v) => ({ ...v, error: BUSY }));
      return Promise.resolve(undefined);
    }
    const epoch = t.epoch;
    const seq = ++t.seq;
    t.busy = true;
    t.busyOwner = s;
    setView((v): View => ({ scope: s, overview: v.scope === s ? v.overview : undefined, pending: true, error: undefined }));
    const live = () => t.scope === s && t.user === u && t.epoch === epoch && t.seq === seq;
    // 写操作可能作用于其他项目：返回的概览只在请求项目即当前项目时才覆盖当前面板，避免串项目。
    const owns = () => op === "overview" || request.projectId === p;
    // 跨项目写操作成功后需要本面板补读当前概览（合并进排队刷新，不重放写入）。
    const stale = op !== "overview" && request.projectId !== p;
    // 读结束（成功或失败）后若有排队的刷新则补读一次；scope 切换时状态已重置，不会误触。
    const flushQueued = () => {
      t.busy = false;
      t.busyOwner = "";
      if (t.queued && ticket.current.scope === s) {
        t.queued = false;
        void runRef.current("overview", { op: "overview", projectId: p });
      }
    };
    // 无论所属面板是否仍存活，跨面板写操作完成后都通知同账号的其他面板刷新最新概览。
    const broadcast = () => {
      if (op !== "overview") listeners.forEach((l) => l({ scope: s, user: u, op, projectId: request.projectId, src: who }));
    };
    return Promise.resolve()
      .then(() => call.call(b, request))
      .then(
        (next) => {
          if (t.epoch !== epoch) return undefined;
          if (live()) {
            if (owns()) {
              setView({ scope: s, overview: next, pending: false, error: undefined });
            } else {
              setView((v): View => ({ ...v, pending: false, error: undefined }));
              t.queued = true;
            }
            flushQueued();
          } else if (t.busy && t.busyOwner === s) {
            // 写操作期间因排队刷新/定时器重读而推进了 seq：写结果仍属于当前项目则落盘，并释放锁。
            t.busy = false;
            t.busyOwner = "";
            if (owns()) setView((v): View => (v.scope === s ? { ...v, overview: next, error: undefined } : v));
            if (stale) void runRef.current("overview", { op: "overview", projectId: p });
          }
          broadcast();
          return next;
        },
        (cause) => {
          if (t.epoch !== epoch) return undefined;
          if (live()) {
            t.busy = false;
            t.busyOwner = "";
            setView((v): View => ({ ...v, error: fail(cause, op === "overview" ? ERR.overview : ERR.write), pending: false }));
            flushQueued();
          } else if (t.busy && t.busyOwner === s) {
            t.busy = false;
            t.busyOwner = "";
            setView((v): View => (v.scope === s ? { ...v, error: fail(cause, op === "overview" ? ERR.overview : ERR.write), pending: false } : v));
            if (t.queued && ticket.current.scope === s) {
              t.queued = false;
              void runRef.current("overview", { op: "overview", projectId: p });
            }
          }
          return undefined;
        },
      );
  }, []);
  useEffect(() => {
    runRef.current = run;
  }, [run]);
  const refresh = useCallback(() => void run("overview", { op: "overview", projectId }), [projectId, run]);
  const settings = useCallback((v: GuideSettings) => run("settings", { op: "settings", projectId, settings: v }), [projectId, run]);
  // 评分必须使用原目标项目：与当前已打开导读项目不一致时明确拒绝，不覆盖 projectId。
  const rate = useCallback(
    (r: Extract<GuideLearningRequest, { op: "rate" }>) =>
      r.projectId === projectId ? run("rate", { ...r, op: "rate" }) : Promise.resolve(undefined),
    [projectId, run],
  );
  // 合并/拆分使用请求自身的 projectId，不以当前项目 projectId 覆盖；
  // 请求不可重放：同一操作只调用一次 guideLearning，是否成功由结果概览判定，失败保留对话并由界面展示错误。
  const edit = useCallback(
    async (r: Extract<GuideLearningRequest, { op: "merge" | "split" }>): Promise<boolean> => {
      const next = await run(r.op, r);
      return next !== undefined;
    },
    [run],
  );

  useEffect(() => {
    const t = token.current;
    t.epoch += 1;
    t.scope = scope;
    t.user = user;
    t.seq = 0;
    t.busy = false;
    t.busyOwner = "";
    t.queued = false;
    if (!active) return;
    const epoch = t.epoch;
    const live = () => t.epoch === epoch && t.scope === scope;
    const tick = () => live() && refresh();
    const onNotify = (n: Notify) => {
      if (n.src === id || n.user !== user) return;
      if (n.op === "settings" && n.projectId !== projectId) return;
      tick();
    };
    listeners.add(onNotify);
    queueMicrotask(tick);
    window.addEventListener("focus", tick);
    return () => {
      t.epoch += 1;
      listeners.delete(onNotify);
      window.removeEventListener("focus", tick);
    };
  }, [scope, user, active, refresh, id, guideIds, projectId]);

  useEffect(() => {
    const t = token.current;
    if (!active || t.scope !== scope) return;
    const now = Date.now();
    const due = (view.overview?.topics ?? []).reduce(
      (min, topic) => (topic.due !== undefined && topic.due > now ? Math.min(min, topic.due) : min),
      Infinity,
    );
    if (!Number.isFinite(due)) return;
    const epoch = t.epoch;
    const delay = Math.max(100, Math.min(2147000000, due - now + 100));
    const timer = setTimeout(() => t.epoch === epoch && t.scope === scope && refresh(), delay);
    return () => clearTimeout(timer);
  }, [scope, active, refresh, view.overview]);

  const show = active && view.scope === scope;
  const overview = show ? view.overview : undefined;
  const pending = show ? view.pending : false;
  const error = show ? view.error : undefined;
  return useMemo(
    () => ({ overview, pending, error, refresh, settings, rate, edit, prerequisitePlan }),
    [overview, pending, error, refresh, settings, rate, edit],
  );
}
