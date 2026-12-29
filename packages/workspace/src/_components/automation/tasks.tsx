import { useState } from "react";
import {
  Check,
  ChevronRight,
  CircleCheck,
  ListChecks,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  AlarmClockPlus,
  CircleSlash,
} from "lucide-react";
import type { ActionItem } from "@best/contracts";
import {
  adjacent,
  dayOf,
  dateTime,
  Empty,
  Heading,
  IconButton,
  SymbolBox,
  useBoard,
} from "./model";
import css from "./automation.module.css";

function taskOrder(a: ActionItem, b: ActionItem) {
  if (!a.dueAt && b.dueAt) return 1;
  if (!b.dueAt && a.dueAt) return -1;
  return Date.parse(a.dueAt ?? a.createdAt) - Date.parse(b.dueAt ?? b.createdAt);
}
export function pendingOn(items: ActionItem[], day: string, today: string) {
  return items
    .filter((item) => {
      if (item.status !== "open") return false;
      const date = dayOf(new Date(item.dueAt ?? item.createdAt));
      return day === today ? date <= today : date === day;
    })
    .sort(taskOrder);
}

export function TaskRows({
  items,
  compact = false,
}: {
  items: ActionItem[];
  compact?: boolean;
}) {
  const { api, data, modal, send, open, go, today, now } = useBoard();
  const runs = new Map(data.runs.map((r) => [r.id, r]));
  return (
    <div className={css.stack}>
      {items.map((item) => {
        const run = item.runId ? runs.get(item.runId) : undefined;
        const alert = run?.output?.alert;
        const pending = item.status === "open";
        const overdue = pending && item.dueAt && Date.parse(item.dueAt) < now.getTime();
        const status = (status: ActionItem["status"]) =>
          void send(
            { op: "itemStatus", id: item.id, version: item.version, status },
            status === "done"
              ? "待办已完成"
              : status === "ignored"
                ? "已忽略这条待办"
                : "已重新加入待办",
          );
        const edit = () => modal({ type: "item", item });
        const tomorrow = () => {
          const current =
            item.dueAt && dayOf(new Date(item.dueAt)) >= today
              ? new Date(item.dueAt)
              : new Date(adjacent(today, 1) + "T09:00");
          if (item.dueAt && dayOf(new Date(item.dueAt)) >= today)
            current.setDate(current.getDate() + 1);
          void send(
            {
              op: "editItem",
              id: item.id,
              version: item.version,
              item: { title: item.title, detail: item.detail, dueAt: current.toISOString() },
            },
            "已延期至 " + dateTime(current.toISOString()),
          );
        };
        return (
          <div key={item.id} className={css.task} data-compact={compact}>
            {run ? (
              <SymbolBox kind={run.kind} />
            ) : (
              <span className={css.box}>
                <ListChecks size={18} />
              </span>
            )}
            <button
              type="button"
              className={css.taskBody}
              onClick={() => {
                if (run) open(run);
                else if (item.runId) go({ page: "run", id: item.runId });
                else edit();
              }}
            >
              <span className={css.row}>
                <strong className={css.cut}>{item.title}</strong>
                {alert && <small className={css.alertTag}>异常</small>}
              </span>
              {item.detail && <span className={css.truncate}>{item.detail}</span>}
              <span className={css.meta}>
                {run && <span className={css.cut}>{run.name}</span>}
                {item.dueAt && (
                  <span className={overdue ? css.hot : ""}>
                    {overdue ? "已逾期 · " : ""}
                    {dateTime(item.dueAt)}
                  </span>
                )}
                {!item.dueAt && !run && <span>未设截止时间</span>}
              </span>
            </button>
            <div className={css.tools}>
              {compact && run ? (
                <button type="button" className={css.small} onClick={() => open(run)}>
                  {alert ? "查看异常" : run.kind === "review" ? "开始复习" : "查看内容"}
                </button>
              ) : null}
              {!compact && <IconButton Icon={Pencil} label="编辑待办" onClick={edit} />}
              {pending ? (
                <>
                  <IconButton
                    Icon={AlarmClockPlus}
                    disabled={api.busy}
                    label="延期一天"
                    onClick={tomorrow}
                  />
                  {!compact && (
                    <IconButton
                      Icon={CircleSlash}
                      disabled={api.busy}
                      label="忽略待办"
                      onClick={() => status("ignored")}
                    />
                  )}
                  <button
                    className={css.complete}
                    type="button"
                    title="标记完成"
                    aria-label={"完成待办 " + item.title}
                    disabled={api.busy}
                    onClick={() => status("done")}
                  >
                    <Check size={15} /> 完成
                  </button>
                </>
              ) : (
                <IconButton
                  Icon={RotateCcw}
                  label="重新打开"
                  disabled={api.busy}
                  onClick={() => status("open")}
                />
              )}
              {!compact && (
                <IconButton
                  Icon={Trash2}
                  label="删除待办"
                  disabled={api.busy}
                  onClick={() => modal({ type: "removeItem", item })}
                />
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
export function Tasks() {
  const { data, modal, today } = useBoard();
  const [filter, setFilter] = useState<ActionItem["status"]>("open");
  const [term, search] = useState("");
  const counts: Record<ActionItem["status"], string> = {
    open: "待处理",
    done: "已完成",
    ignored: "已忽略",
  };
  const items = data.items
    .filter(
      (t) =>
        t.status === filter &&
        (t.title + " " + t.detail).toLowerCase().includes(term.trim().toLowerCase()),
    )
    .sort(taskOrder);
  const later = (item: ActionItem) => !!item.dueAt && dayOf(new Date(item.dueAt)) > today;
  const current = filter === "open" ? items.filter((t) => !later(t)) : items;
  const future = filter === "open" ? items.filter(later) : [];
  return (
    <>
      <div className={css.spread}>
        <h1>待我处理</h1>
        <button className={css.primary} onClick={() => modal({ type: "item" })}>
          <Plus />
          新建待办
        </button>
      </div>
      <div className={css.filters}>
        <div className={css.tabs}>
          {(["open", "done", "ignored"] as const).map((k) => (
            <button key={k} aria-pressed={filter === k} onClick={() => setFilter(k)}>
              {counts[k]} <span>{data.items.filter((t) => t.status === k).length}</span>
            </button>
          ))}
        </div>
        <label className={css.search}>
          <Search size={15} />
          <input
            type="search"
            placeholder="搜索待办"
            aria-label="搜索待办"
            value={term}
            onChange={(e) => search(e.target.value)}
          />
        </label>
      </div>
      {items.length === 0 ? (
        <Empty
          title={
            term
              ? "没有匹配的待办"
              : filter === "open"
                ? "暂时没有待处理事项"
                : "暂无" + counts[filter] + "的事项"
          }
        >
          {filter === "open" && !term && <p>订阅产生的待办和你手动记录的事项都会出现在这里。</p>}
        </Empty>
      ) : null}
      {current.length > 0 && (
        <>
          {filter === "open" && <Heading title="今天和更早" count={current.length} />}
          <TaskRows items={current} />
        </>
      )}
      {future.length > 0 && (
        <>
          <Heading title="接下来" count={future.length} />
          <TaskRows items={future} />
        </>
      )}
    </>
  );
}

export function TodayTasks({ day }: { day: string }) {
  const { today, data, go, modal } = useBoard();
  const items = pendingOn(data.items, day, today);
  return (
    <>
      <Heading title="待我处理" count={items.length}>
        <IconButton label="新建待办" Icon={Plus} onClick={() => modal({ type: "item" })} />
        <button className={css.link} onClick={() => go({ page: "tasks" })}>
          全部待办 <ChevronRight size={14} />
        </button>
      </Heading>
      {items.length > 0 ? (
        <TaskRows items={items.slice(0, 5)} compact />
      ) : (
        <div className={css.emptyTasks}>
          <CircleCheck size={18} />
          这一天没有待处理事项
        </div>
      )}
      {items.length > 5 && (
        <button className={css.link} onClick={() => go({ page: "tasks" })}>
          还有 {items.length - 5} 项待处理 <ChevronRight size={14} />
        </button>
      )}
    </>
  );
}
