import type { ReactNode } from "react";
import type { MessagePart } from "@best/contracts";
import { CircleAlert } from "lucide-react";
import styles from "./chat.module.css";

type Kind = MessagePart["type"];
type Of<K extends Kind> = Extract<MessagePart, { type: K }>;
type Activity = Of<"tool" | "reasoning" | "todo-list">;

export function MessageNotice({ level, children }: {
  level?: Of<"notice">["level"];
  children: ReactNode;
}) {
  return (
    <p className={styles.partNotice} data-level={level}>
      {level === "error" && <CircleAlert aria-label="错误" />}
      {children}
    </p>
  );
}

// Capabilities come from the hosting chat. In particular no persisted part
// can inject a component, request approval, undo files or open a local path.
export type PartRenderers = {
  [K in Exclude<Kind, Activity["type"]>]?: (part: Of<K>, group: Of<K>[]) => ReactNode;
} & {
  activity?: (group: Activity[]) => ReactNode;
};

function adjacent(a: MessagePart, b: MessagePart) {
  switch (a.type) {
    case "tool":
    case "todo-list":
    case "reasoning": return b.type === "tool" || b.type === "reasoning" || b.type === "todo-list";
    case "image": return b.type === "image" && !!a.generated === !!b.generated;
    case "file": return b.type === "file" && !!a.generated === !!b.generated;
    default: return false;
  }
}

function render(part: MessagePart, group: MessagePart[], slots: PartRenderers) {
  switch (part.type) {
    case "tool":
    case "todo-list":
    case "reasoning": return slots.activity?.(group as Activity[]);
    case "file": return slots.file?.(part, group as Of<"file">[]);
    case "image": return slots.image?.(part, group as Of<"image">[]);
    case "markdown": return slots.markdown?.(part, [part]);
    case "visualization": return slots.visualization?.(part, [part]);
    case "approval": return slots.approval?.(part, [part]);
    case "file_changes": return slots.file_changes?.(part, [part]);
    case "notice": return slots.notice?.(part, [part]);
  }
}

export function MessageParts({ parts, renderers, isolate }: {
  parts: readonly MessagePart[];
  renderers: PartRenderers;
  /** Keep a dedicated inline activity separate from adjacent tool groups. */
  isolate?: (part: MessagePart) => boolean;
}) {
  const rows: ReactNode[] = [];
  for (let i = 0; i < parts.length;) {
    const first = parts[i];
    const start = i++;
    if (!isolate?.(first)) {
      while (i < parts.length && adjacent(first, parts[i]) && !isolate?.(parts[i])) i++;
    }
    const group = parts.slice(start, i);
    const body = render(first, group, renderers);
    if (body == null || body === false) continue;
    rows.push(
      <div key={first.id} data-message-part={first.id} style={{ minWidth: 0 }}>
        {group.slice(1).map((part) => <span key={part.id} hidden data-message-part={part.id} />)}
        {body}
      </div>,
    );
  }
  return rows;
}

export { MessageFind, type SearchTarget } from "./message-find";
