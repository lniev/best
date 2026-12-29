import { localAnswerText } from "./part-text";
import { hasTaskAnswer } from "../../../shared/task-parts";
import { type RefObject } from "react";
import { TurnRail, type RailTurn } from "@best/workspace";
import type { LocalTask } from "@best/desktop-sdk";
import { display } from "../review/review";

// The rail only shows short labels, so labels stay bounded and cheap to build
// even for long prompts and answers (no tool, process or internal text).
const NAME = 120;
const SUMMARY = 120;
// Immutable finished tasks (completed/failed/cancelled/interrupted) are cached
// per task object so other turns' streaming tokens do not re-derive them.
const SUMMARIES = new WeakMap<LocalTask, string>();

function flat(text: string, max: number) {
  const trimmed = display(text.slice(0, max * 2))
    .replace(/\s+/g, " ")
    .trim();
  return trimmed.length > max ? trimmed.slice(0, max) + "…" : trimmed;
}

function pending(task: LocalTask) {
  return (
    task.status === "queued" ||
    task.status === "scheduled" ||
    task.status === "running" ||
    task.status === "waiting"
  );
}

function settled(task: LocalTask) {
  return !pending(task);
}

function summarize(task: LocalTask) {
  const cached = SUMMARIES.get(task);
  if (cached !== undefined) return cached;
  const text = task.status === "completed" ? localAnswerText(task)
    : task.events.filter((event) => event.kind === "answer").map((event) => event.text).join("");
  const body = flat(text, SUMMARY);
  SUMMARIES.set(task, body);
  return body;
}

function label(task: LocalTask) {
  if (task.status === "queued") return "排队中";
  if (task.status === "scheduled") return "已计划";
  if (!settled(task)) return "正在回答…";
  if (!hasTaskAnswer(task)) {
    return task.status === "failed"
      ? "未产生回答（失败）"
      : "未产生回答（已中断）";
  }
  const summary = summarize(task);
  if (summary || task.status === "completed") return summary;
  return task.status === "failed"
    ? "未产生回答（失败）"
    : "未产生回答（已中断）";
}

export function LocalTurnRail({
  turns,
  scope,
  scroll,
  onJumpStart,
  active,
}: {
  turns: readonly LocalTask[];
  scope: string;
  scroll: RefObject<HTMLElement | null>;
  onJumpStart: () => void;
  active: boolean;
}) {
  const rows: RailTurn[] = [];
  for (const task of turns) {
    if (task.compact) continue;
    rows.push({
      id: task.id,
      bookmarkId: task.id,
      question: flat(task.prompt, NAME),
      answer: label(task),
    });
  }
  if (rows.length < 2) return null;
  function jump(id: string) {
    const view = scroll.current;
    if (!view) return;
    const nodes = view.querySelectorAll<HTMLElement>("[data-turn-id]");
    let target: HTMLElement | undefined;
    for (const node of nodes) {
      if (node.dataset.turnId === id) {
        target = node;
        break;
      }
    }
    if (!target) return;
    onJumpStart();
    const top =
      view.scrollTop +
      target.getBoundingClientRect().top -
      view.getBoundingClientRect().top -
      12;
    view.scrollTo({ top: Math.max(0, top), behavior: "instant" });
  }
  return (
    <TurnRail
      key={scope}
      turns={rows}
      viewport={scroll}
      active={active}
      scope={scope}
      onJump={jump}
    />
  );
}
