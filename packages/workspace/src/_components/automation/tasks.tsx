import { Button, IconButton } from "@best/ui/button";
import { useState } from "react";
import { ChevronRight, Plus } from "lucide-react";
import type { ActionItem } from "@best/contracts";
import { ManagementFilters, ManagementHeader, ManagementSearch } from "../management";
import { FeedbackState } from "../feedback";
import { TaskRow } from "./board-rows";
import { adjacent, dateTime, dayOf, Heading, useBoard } from "./model";
import css from "./pages.module.css";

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

export function TaskRows({ items, compact = false }: { items: ActionItem[]; compact?: boolean }) {
  const { api, data, modal, send, open, go, today, now } = useBoard();
  const runs = new Map(data.runs.map((r) => [r.id, r]));
  return (
    <ul className={css.list}>
      {items.map((item) => {
        const run = item.runId ? runs.get(item.runId) : undefined;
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
          <li key={item.id}>
            <TaskRow
              item={item}
              run={run}
              compact={compact}
              now={now}
              busy={api.busy}
              onOpen={() => {
                if (run) open(run);
                else if (item.runId) go({ page: "run", id: item.runId });
                else edit();
              }}
              onStatus={status}
              onEdit={edit}
              onDefer={tomorrow}
              onRemove={() => modal({ type: "removeItem", item })}
            />
          </li>
        );
      })}
    </ul>
  );
}

export function Tasks() {
  const { data, modal, today } = useBoard();
  const [filter, setFilter] = useState<ActionItem["status"]>("open");
  const [term, search] = useState("");
  const statuses = ["open", "done", "ignored"] as const;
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
      <ManagementHeader
        title="待我处理"
        actions={
          <Button type="button" onClick={() => modal({ type: "item" })}>
            <Plus aria-hidden />
            新建待办
          </Button>
        }
      />
      <div className={css.filters}>
        <ManagementFilters<typeof filter>
          label="待办状态"
          value={filter}
          options={statuses.map((value) => ({
            value,
            label: counts[value],
            count: data.items.filter((item) => item.status === value).length,
          }))}
          onChange={setFilter}
        />
        <ManagementSearch label="搜索待办" value={term} onChange={search} />
      </div>
      {items.length === 0 ? (
        <FeedbackState
          tone="empty"
          title={
            term.trim()
              ? "没有匹配的待办"
              : filter === "open"
                ? "暂时没有待处理事项"
                : "暂无" + counts[filter] + "的事项"
          }
          description={
            !term.trim() && filter === "open" && "订阅产生的待办和你手动记录的事项都会出现在这里。"
          }
          actions={!!term.trim() && (
            <Button type="button" variant="outline" onClick={() => search("")}>
              清空搜索条件
            </Button>
          )}
        />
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
        <IconButton
          type="button"
          title="新建待办"
          aria-label="新建待办"
          onClick={() => modal({ type: "item" })}
        >
          <Plus aria-hidden />
        </IconButton>
        <Button type="button" variant="ghost" size="sm" onClick={() => go({ page: "tasks" })}>
          全部待办 <ChevronRight aria-hidden />
        </Button>
      </Heading>
      {items.length > 0 ? (
        <TaskRows items={items.slice(0, 5)} compact />
      ) : (
        <FeedbackState tone="success" compact title="这一天没有待处理事项" />
      )}
      {items.length > 5 && (
        <Button type="button" variant="ghost" size="sm" onClick={() => go({ page: "tasks" })}>
          还有 {items.length - 5} 项待处理 <ChevronRight aria-hidden />
        </Button>
      )}
    </>
  );
}
