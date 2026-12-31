import { useRef } from "react";
import type { ActionItem, AutomationRun, AutomationSubscription } from "@best/contracts";
import { Button, IconButton } from "@best/ui/button";
import { Menu } from "@best/ui/menu";
import {
  AlarmClockPlus,
  ArrowRight,
  Check,
  CircleSlash,
  Clock3,
  Ellipsis,
  ListChecks,
  Pencil,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from "lucide-react";
import { ManagementBadge, ManagementRow, ManagementSwitch } from "../management";
import { clock, dateTime, kinds, schedule, statuses, SymbolBox } from "./model";
import css from "./pages.module.css";

export function BoardIllustration() {
  return (
    <svg viewBox="0 0 280 200" fill="none" className={css.art} aria-hidden="true">
      <g stroke="currentColor" opacity=".36">
        <circle cx="148" cy="98" r="89" strokeDasharray="3 4" />
        <circle cx="148" cy="98" r="66" />
        <path
          d="M148 0V200M0 98H280M223 24H269M235 30H269M22 172H76M22 178H64"
          strokeDasharray="5 3"
        />
        <ellipse cx="148" cy="98" rx="138" ry="50" transform="rotate(-24 148 98)" />
      </g>
      <path
        d="m55 110 194-70-96 124-18-46-33 20 2-25Z"
        fill="currentColor"
        opacity=".18"
        transform="translate(1 8)"
      />
      <path d="m48 103 194-70-96 124-16-42-30 14 1-21Z" fill="var(--ev-surface-canvas)" />
      <g stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
        <path d="M48 103 242 33 99 110Z" fill="var(--ev-surface-canvas)" />
        <path d="m99 110 1 22 23-16 119-83Z" fill="var(--ev-surface-selected)" />
        <path d="m100 132 23-16-7-3Z" fill="currentColor" />
        <path d="M116 113 242 33l-96 124Z" fill="var(--ev-surface-canvas)" />
        <path d="m146 157 22-49 74-75M89 105l85-41" opacity=".45" />
      </g>
      <circle cx="71" cy="49" r="4" fill="var(--ev-brand)" />
      <circle cx="208" cy="151" r="3" fill="var(--ev-brand)" />
      <path
        d="M16 155c28 4 53-12 31-18-14-4-19 24 46-10"
        stroke="currentColor"
        strokeDasharray="4 3"
        strokeWidth="1.5"
      />
    </svg>
  );
}

export function TodayHero({
  run,
  onOpen,
  onCreate,
  onAsk,
}: {
  run?: AutomationRun;
  onOpen(): void;
  onCreate(): void;
  onAsk(): void;
}) {
  const article = run?.output;
  return (
    <section className={css.hero}>
      <BoardIllustration />
      <div className={css.heroContent}>
        <div className={css.meta}>
          {run && article ? (
            <>
              <SymbolBox kind={run.kind} plain />
              <bdi className={css.cut} title={run.name}>
                {run.name}
              </bdi>
              <time dateTime={run.scheduledAt}>{clock(run.scheduledAt)}</time>
              {article.alert && <ManagementBadge tone="danger">异常</ManagementBadge>}
            </>
          ) : (
            <>
              <Sparkles aria-hidden />
              我的订阅
            </>
          )}
        </div>
        <h2>{article?.title ?? "每天，从关心的事开始"}</h2>
        <p>{article?.summary ?? "订阅一篇学习文章、一份日报，或让 AI 定期检查你的项目。"}</p>
        <div className={css.heroActions}>
          {run && article ? (
            <>
              <Button type="button" onClick={onOpen}>
                {run.read ? "继续阅读" : "开始阅读"}
                <ArrowRight aria-hidden />
              </Button>
              <span className={css.meta}>
                <Clock3 aria-hidden />约 {Math.ceil(article.body.length / 400)} 分钟
              </span>
            </>
          ) : (
            <>
              <Button type="button" onClick={onCreate}>
                <Plus aria-hidden />
                新建订阅
              </Button>
              <Button type="button" variant="ghost" onClick={onAsk}>
                <Sparkles aria-hidden />用 AI 创建
              </Button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

export function SubscriptionRow({
  subscription,
  runs,
  onOpen,
  onEdit,
  busy,
  onEnabled,
}: {
  subscription: AutomationSubscription;
  runs: AutomationRun[];
  onOpen(): void;
  onEdit(): void;
  busy?: boolean;
  onEnabled?(next: boolean): void;
}) {
  const { name, enabled, kind, prompt } = subscription;
  const latest = runs[0];
  const unread = runs.filter((run) => run.output && !run.read).length;
  return (
    <ManagementRow
      title={<span className={css.snippet}>{name}</span>}
      icon={<SymbolBox kind={kind} plain />}
      badges={
        <>
          {!enabled && <ManagementBadge>已暂停</ManagementBadge>}
          {unread > 0 && <ManagementBadge tone="progress">{unread} 期未读</ManagementBadge>}
          {latest?.status === "failed" && (
            <ManagementBadge tone="danger">最近执行失败</ManagementBadge>
          )}
        </>
      }
      description={
        <>
          <span className={css.timing}>
            <Clock3 aria-hidden />
            <span>
              {schedule(subscription)} · {kinds[kind].name}
              {latest?.status !== "failed" &&
                (latest ? " · " + statuses[latest.status] : enabled && " · 等待第一次推送")}
            </span>
          </span>
          <span className={css.snippet}>{prompt}</span>
        </>
      }
      trigger={{ onClick: onOpen, title: "进入订阅主页 · " + name }}
      actions={
        <>
          <IconButton
            type="button"
            aria-label={"订阅设置 " + name}
            title="订阅设置"
            disabled={busy}
            onClick={onEdit}
          >
            <SlidersHorizontal aria-hidden />
          </IconButton>
          {onEnabled && (
            <ManagementSwitch
              label={"订阅启用状态 " + name}
              title={enabled ? "暂停订阅" : "恢复订阅"}
              checked={enabled}
              disabled={busy}
              onCheckedChange={onEnabled}
            />
          )}
        </>
      }
    />
  );
}

export function TaskRow({
  item,
  run,
  compact,
  now,
  busy,
  onOpen,
  onEdit,
  onStatus,
  onRemove,
  onDefer,
}: {
  item: ActionItem;
  run?: AutomationRun;
  compact?: boolean;
  now: Date;
  busy?: boolean;
  onOpen(): void;
  onStatus(next: ActionItem["status"]): void;
  onEdit?(): void;
  onRemove?(): void;
  onDefer?(): void;
}) {
  const menu = useRef<HTMLButtonElement>(null);
  function openDialog(show: () => void) {
    // The menu item unmounts when selected. Give the native dialog a durable
    // return target even when the row is outside the initial viewport.
    menu.current?.focus({ preventScroll: true });
    show();
  }
  const pending = item.status === "open";
  const overdue = pending && item.dueAt && Date.parse(item.dueAt) < now.getTime();
  const alert = run?.output?.alert;
  return (
    <ManagementRow
      title={item.title}
      icon={run ? <SymbolBox kind={run.kind} plain /> : <ListChecks aria-hidden />}
      badges={
        <>
          {alert && <ManagementBadge tone="danger">异常</ManagementBadge>}
          {overdue && <ManagementBadge tone="warning">已逾期</ManagementBadge>}
          {!pending && (
            <ManagementBadge tone={item.status === "done" ? "success" : "neutral"}>
              {item.status === "done" ? "已完成" : "已忽略"}
            </ManagementBadge>
          )}
        </>
      }
      description={
        <>
          {item.detail && <span className={css.snippet}>{item.detail}</span>}
          <span className={css.meta}>
            {run && (
              <bdi className={css.cut} title={run.name}>
                {run.name}
              </bdi>
            )}
            {item.dueAt && <time dateTime={item.dueAt}>{dateTime(item.dueAt)}</time>}
            {!item.dueAt && !run && <span>未设截止时间</span>}
          </span>
        </>
      }
      trigger={{ onClick: onOpen }}
      actions={
        <>
          {compact && run && (
            <Button type="button" variant="ghost" className={css.taskLink} onClick={onOpen}>
              {alert ? "查看异常" : run.kind === "review" ? "开始复习" : "查看内容"}
            </Button>
          )}
          {pending ? (
            <Button
              type="button"
              variant="outline"
              aria-label={"完成待办 " + item.title}
              disabled={busy}
              onClick={() => onStatus("done")}
            >
              <Check aria-hidden />
              完成
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onStatus("open")}
            >
              <RotateCcw aria-hidden />
              重新打开
            </Button>
          )}
          {(onEdit || onRemove || pending) && (
            <Menu.Root>
              <Menu.Trigger
                ref={menu}
                render={<IconButton aria-label={"更多待办操作 " + item.title} />}
                title="更多待办操作"
                disabled={busy}
              >
                <Ellipsis aria-hidden />
              </Menu.Trigger>
              <Menu.Content
                aria-label="待办操作"
                positioner={{ align: "end" }}
                finalFocus={() => !document.querySelector("dialog[open]")}
              >
                {onEdit && (
                  <Menu.Item onClick={() => openDialog(onEdit)}>
                    <Pencil aria-hidden />
                    编辑待办
                  </Menu.Item>
                )}
                {pending && onDefer && (
                  <Menu.Item onClick={onDefer}>
                    <AlarmClockPlus aria-hidden />
                    延期一天
                  </Menu.Item>
                )}
                {pending && (
                  <Menu.Item onClick={() => onStatus("ignored")}>
                    <CircleSlash aria-hidden />
                    忽略待办
                  </Menu.Item>
                )}
                {onRemove && (
                  <>
                    <Menu.Separator />
                    <Menu.Item tone="danger" onClick={() => openDialog(onRemove)}>
                      <Trash2 aria-hidden />
                      删除待办
                    </Menu.Item>
                  </>
                )}
              </Menu.Content>
            </Menu.Root>
          )}
        </>
      }
    />
  );
}
