import type { PartMessage } from "@best/contracts";
import type { LocalTask } from "@best/desktop-sdk";
import { taskMessages } from "../../../shared/task-parts";

export function readablePartText(message: PartMessage) {
  return message.parts.map((part) => {
    if (part.type === "markdown") return part.text;
    if (part.type === "visualization") return "[交互预览 " + part.name + "]";
    if (part.type === "image" && part.generated) return "[生成图片]";
    if (part.type === "file") return "[文件 " + part.name + "]";
    return "";
  }).join("");
}

export function localAnswerText(task: LocalTask) {
  if (task.status !== "completed") return "";
  return taskMessages(task)
    .filter((message) => message.role === "assistant")
    .map(readablePartText)
    .filter(Boolean)
    .join("\n\n");
}
