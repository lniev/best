import { createContext, useContext, type ReactNode } from "react";
import {
  Activity,
  BookOpen,
  Brain,
  ChartNoAxesCombined,
  CodeXml,
  Newspaper,
  Star,
  type LucideIcon,
} from "lucide-react";
import type {
  ActionItem,
  AutomationCommand,
  AutomationProposal,
  AutomationRun,
  AutomationSnapshot,
  AutomationSpec,
  AutomationSubscription,
} from "@best/contracts";
import type { useAutomation } from "./use-automation";
import css from "./automation.module.css";

export type Kind = AutomationSpec["kind"];
export const kinds = {
  learn: { name: "学习文章", Icon: BookOpen, action: "开始阅读" },
  review: { name: "知识复习", Icon: Brain, action: "开始复习" },
  report: { name: "数据报告", Icon: ChartNoAxesCombined, action: "查看报告" },
  news: { name: "资讯简报", Icon: Newspaper, action: "阅读本期" },
  check: { name: "代码巡检", Icon: CodeXml, action: "查看巡检" },
  service: { name: "服务监测", Icon: Activity, action: "查看监测" },
} satisfies Record<Kind, { name: string; Icon: LucideIcon; action: string }>;

export const statuses = {
  queued: "等待执行",
  running: "执行中",
  completed: "已完成",
  failed: "执行失败",
  skipped: "已跳过",
};
export const actions = {
  none: "仅发送更新",
  always: "每次生成待办",
  alert: "出现异常才生成待办",
};
export const storage = {
  none: "仅存订阅记录",
  cloud: "云端资料空间",
  local: "本机个人目录",
  project: "项目目录",
};
export const days = ["一", "二", "三", "四", "五", "六", "日"];
export const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";

const pad = (n: number) => String(n).padStart(2, "0");
export function dayOf(date: Date) {
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-");
}
export function dayTime(iso: string) {
  const date = new Date(iso);
  return dayOf(date) + "T" + clock(iso);
}
export function clock(iso: string) {
  const date = new Date(iso);
  return pad(date.getHours()) + ":" + pad(date.getMinutes());
}
export function dateTime(iso: string) {
  const date = new Date(iso);
  return (
    date.toLocaleDateString("zh-CN", { year: "numeric", month: "numeric", day: "numeric" }) +
    " " +
    clock(iso)
  );
}
export function adjacent(day: string, delta: number) {
  const date = new Date(day + "T12:00:00");
  date.setDate(date.getDate() + delta);
  return dayOf(date);
}
export function schedule(s: AutomationSpec) {
  const f =
    s.cycle === "daily"
      ? "每天"
      : s.cycle === "weekdays"
        ? "工作日"
        : "每周" + days[s.weekday - 1];
  return f + " " + s.time + (s.timezone === zone() ? "" : " · " + s.timezone);
}
export function blank(): AutomationSpec {
  return {
    name: "",
    kind: "learn",
    prompt: "",
    cycle: "daily",
    weekday: 1,
    time: "08:30",
    timezone: zone(),
    executor: "cloud",
    storage: "none",
    action: "none",
    catchUp: true,
  };
}
export function copySpec(s: AutomationSubscription): AutomationSpec {
  const {
    id: _id,
    version: _version,
    enabled: _enabled,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    nextRunAt: _next,
    ...spec
  } = s;
  return spec;
}

export type Page =
  | { page: "today"; day: string }
  | { page: "subscriptions" | "tasks" | "saved" }
  | { page: "subscription" | "run"; id: string };
export type Modal =
  | { type: "new" }
  | { type: "editor"; proposal: AutomationProposal }
  | { type: "item"; item?: ActionItem }
  | { type: "removeItem"; item: ActionItem }
  | { type: "removeSub"; subscription: AutomationSubscription };

export type BoardState = {
  api: ReturnType<typeof useAutomation>;
  data: AutomationSnapshot;
  today: string;
  now: Date;
  page: Page;
  go(page: Page): void;
  modal(m: Modal | null): void;
  ask(text?: string, draft?: AutomationProposal): void;
  onChat(text: string): void;
  onSpace?: () => void;
  send(c: AutomationCommand, message?: string): Promise<boolean>;
  open(run: AutomationRun): void;
};

export const BoardContext = createContext<BoardState | null>(null);
export function useBoard() {
  const value = useContext(BoardContext);
  if (!value) throw Error("未找到今日工作台");
  return value;
}

export function SymbolBox({ kind, plain = false }: { kind: Kind; plain?: boolean }) {
  const { Icon } = kinds[kind];
  return (
    <span className={plain ? css.symbol : css.box} data-kind={kind}>
      <Icon size={plain ? 16 : 18} aria-hidden />
    </span>
  );
}
export function IconButton({
  label,
  Icon,
  disabled,
  onClick,
  pressed,
}: {
  label: string;
  Icon: LucideIcon;
  disabled?: boolean;
  onClick: () => void;
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      className={css.icon}
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      aria-pressed={pressed}
    >
      <Icon size={16} aria-hidden />
    </button>
  );
}
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className={css.empty}>
      <strong>{title}</strong>
      {children}
    </div>
  );
}
export function Heading({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children?: ReactNode;
}) {
  return (
    <div className={css.heading}>
      <h2>{title}</h2>
      {count !== undefined && <span className={css.number}>{count}</span>}
      <div className={css.spacer} />
      {children}
    </div>
  );
}
export function StarButton({ run }: { run: AutomationRun }) {
  const { api, send } = useBoard();
  const label = run.starred ? "取消收藏" : "收藏本期";
  return (
    <button
      type="button"
      className={css.icon}
      disabled={api.busy}
      aria-pressed={run.starred}
      title={label}
      aria-label={label}
      onClick={() => void send({ op: "mark", id: run.id, starred: !run.starred })}
    >
      <Star size={16} fill={run.starred ? "currentColor" : "none"} aria-hidden />
    </button>
  );
}
