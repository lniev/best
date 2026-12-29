import { useState } from "react";
import { Bot, ChevronDown, ChevronLeft } from "lucide-react";
import type { ChatActivity } from "@best/contracts";
import {
  collectCloudSubagents,
  type CloudSubagent,
} from "../_lib/cloud-subagents";
import { activityDetails } from "./activity-details";
import header from "./file-library/summary-files.module.css";
import styles from "./cloud-subagents.module.css";

type Subagent = Extract<ChatActivity, { kind: "subagent" }>;
type Status = Subagent["status"];

const roles: Record<Subagent["agent"], string> = {
  analyst: "分析",
  reviewer: "审查",
};
const stateLabel: Record<Status, string> = {
  pending: "等待中",
  running: "进行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已停止",
  denied: "已拒绝",
};
const groups: { label: string; states: Status[] }[] = [
  { label: "进行中", states: ["pending", "running"] },
  { label: "已完成", states: ["completed"] },
  { label: "失败", states: ["failed"] },
  { label: "已停止", states: ["cancelled", "denied"] },
];
const taskText = (data: Subagent) =>
  data.task?.trim() || `${roles[data.agent] || "子"}智能体`;

function summarize(items: CloudSubagent[]) {
  const counts = groups.map((group) => ({
    ...group,
    count: items.filter((item) => group.states.includes(item.data.status))
      .length,
  }));
  const visible = counts.filter((item) => item.count > 0);
  return {
    text: visible.map((item) => `${item.count} ${item.label}`).join(" · "),
    aria: visible.map((item) => `${item.label} ${item.count}`).join("，"),
  };
}

function TaskDetails({
  item,
  modelName,
  onBack,
}: {
  item: CloudSubagent;
  modelName?: string;
  onBack: () => void;
}) {
  const { duration, error } = activityDetails(item.data);
  const { data } = item;
  const result = data.status === "completed" ? data.result?.trim() : undefined;
  return (
    <div className={styles.panel}>
      <button
        type="button"
        className={styles.back}
        aria-label="返回子智能体列表"
        onClick={onBack}
      >
        <ChevronLeft size={14} aria-hidden />
        返回
      </button>
      <p className={styles.detailTitle}>{taskText(data)}</p>
      <p className={styles.role}>
        <i className={styles.avatar} data-agent={data.agent} aria-hidden>
          <Bot size={12} />
        </i>
        <span>{roles[data.agent]}</span>
        <span className={styles.state} data-state={data.status}>
          {stateLabel[data.status]}
        </span>
      </p>
      {modelName && (
        <dl className={styles.meta}>
          <dt>模型</dt>
          <dd>
            <bdi>{modelName}</bdi>
          </dd>
          {duration && (
            <>
              <dt>实际耗时</dt>
              <dd>{duration}</dd>
            </>
          )}
        </dl>
      )}
      {result && (
        <>
          <h4 className={styles.fieldLabel}>结果</h4>
          <p className={styles.body}>{result}</p>
        </>
      )}
      {data.status === "completed" && !result && (
        <p className={styles.body}>未提供可展示的结果</p>
      )}
      {error && (
        <>
          <h4 className={styles.fieldLabel}>错误</h4>
          <p className={`${styles.body} ${styles.error}`}>{error}</p>
        </>
      )}
    </div>
  );
}

export function CloudSubagents(props: {
  messages: Parameters<typeof collectCloudSubagents>[0];
  conversationId: string | null;
  validModelIds: readonly string[];
  modelNames: ReadonlyMap<string, string>;
  partial?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  // Recompute from the latest messages and approved models on every render;
  // only `open` and the selected id are kept as state.
  const list = collectCloudSubagents(
    props.messages,
    props.conversationId,
    props.validModelIds,
  );
  if (!props.conversationId || !list.length) return null;
  const current = open ? list.find((item) => item.id === selected) : undefined;
  const summary = summarize(list);
  const modelName = current?.modelId
    ? props.modelNames.get(current.modelId)
    : undefined;

  return (
    <div className={header.groups}>
      <div className={header.group} data-cloud-subagents>
        <div className={header.heading}>
          <h3 className={header.label}>
            子智能体{props.partial ? "（仅统计已加载）" : ""}
          </h3>
        </div>
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={open}
          aria-label={`子智能体，${summary.aria}${open ? "，收起" : "，展开"}`}
          onClick={() => {
            setOpen(!open);
            setSelected(null);
          }}
        >
          <span className={styles.avatars} aria-hidden>
            {list.slice(0, 4).map((item) => (
              <i
                key={item.id}
                className={styles.avatar}
                data-agent={item.data.agent}
                data-state={item.data.status}
              >
                <Bot size={12} />
              </i>
            ))}
          </span>
          <span className={styles.count}>{summary.text}</span>
          <ChevronDown size={14} aria-hidden className={styles.chevron} />
        </button>
        {open &&
          (current ? (
            <TaskDetails
              item={current}
              modelName={modelName}
              onBack={() => setSelected(null)}
            />
          ) : (
            <ol className={styles.list}>
              {list.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={styles.row}
                    onClick={() => setSelected(item.id)}
                  >
                    <i
                      className={styles.avatar}
                      data-agent={item.data.agent}
                      aria-hidden
                    >
                      <Bot size={12} />
                    </i>
                    <span className={styles.roleName}>
                      {roles[item.data.agent]}
                    </span>
                    <span className={styles.rowText}>
                      {taskText(item.data)}
                    </span>
                    <span
                      className={styles.state}
                      data-state={item.data.status}
                    >
                      {stateLabel[item.data.status]}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          ))}
      </div>
    </div>
  );
}
