import { ManagementSelect } from "../../_components/management";
import { Button } from "@best/ui/button";
import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Puzzle } from "lucide-react";
import type {
  ChatPluginEntry,
  ChatPluginTasks,
  PluginTaskAnchor,
} from "../../_lib/plugin-host";
import type { PluginTaskCard } from "../../plugin-task-host";
import { watchChatCards } from "../_lib/chat-cards";
import styles from "./message-tasks.module.css";

const states = {
  queued: "排队中",
  running: "运行中",
  waiting_user: "等待你确认",
  cancelling: "正在取消",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
} satisfies Record<PluginTaskCard["state"], string>;

function OpenPlugin({
  tasks,
  anchor,
}: {
  tasks: ChatPluginTasks;
  anchor: PluginTaskAnchor;
}) {
  const [choice, choose] = useState<ChatPluginEntry>();
  const { entries } = tasks;
  const names = new Set(entries.map((item) => item.name));
  const entry = choice && entries.includes(choice) ? choice : entries[0];
  if (!entry) return null;
  return (
    <div className={styles.launch}>
      {entries.length > 1 && (
        <ManagementSelect
          aria-label="选择插件面板"
          value={entries.indexOf(entry)}
          onChange={(event) =>
            choose(entries[event.currentTarget.selectedIndex])
          }
        >
          {entries.map((item, index) => (
            <option
              key={item.ref.installationId + ":" + item.viewId}
              value={index}
            >
              {item.name}
              {names.size < entries.length ? " · " + (index + 1) : ""}
            </option>
          ))}
        </ManagementSelect>
      )}
      <Button variant="ghost"
        type="button"
        onClick={(event) => {
          if (event.nativeEvent.isTrusted)
            tasks.open(entry, anchor, event.currentTarget);
        }}
      >
        <Puzzle aria-hidden />
        {entries.length === 1 ? (
          <>
            打开<bdi>{entry.name}</bdi>
          </>
        ) : (
          "打开插件"
        )}
      </Button>
    </div>
  );
}

export function MessageTasks({
  tasks,
  conversationId,
  messageId,
}: PluginTaskAnchor & { tasks: ChatPluginTasks }) {
  const anchor = useMemo(
    () => ({ conversationId, messageId }),
    [conversationId, messageId],
  );
  const [snapshot, setSnapshot] = useState<{
    tasks: ChatPluginTasks;
    anchor: PluginTaskAnchor;
    cards?: readonly PluginTaskCard[];
  }>();
  useEffect(
    () =>
      watchChatCards(tasks, anchor, (cards) =>
        setSnapshot({ tasks, anchor, cards }),
      ),
    [tasks, anchor],
  );
  if (
    snapshot?.tasks !== tasks ||
    snapshot.anchor !== anchor ||
    !snapshot.cards
  )
    return null;
  return (
    <div className={styles.tasks}>
      <OpenPlugin tasks={tasks} anchor={anchor} />
      {snapshot.cards.map((card) => (
        <Button variant="outline"
          type="button"
          key={card.taskId}
          className={styles.card}
          data-state={card.state}
          disabled={!card.canOpen}
          title={card.canOpen ? "查看已有任务" : "当前无法打开此任务"}
          onClick={(event) => {
            if (card.canOpen && event.nativeEvent.isTrusted)
              tasks.reopen(card.taskId, anchor, event.currentTarget);
          }}
        >
          <span>插件任务</span>
          <strong>{states[card.state]}</strong>
          {card.percent !== undefined && <span>{card.percent}%</span>}
          {card.canOpen && <ChevronRight aria-hidden />}
        </Button>
      ))}
    </div>
  );
}
