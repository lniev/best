import type { LocalContext, LocalTask, MessagePart, PartMessage } from "@best/contracts";
import { attachmentIssue } from "./context/attachments";

type Activity = NonNullable<LocalTask["events"][number]["activity"]>;
type GenerationState = Exclude<LocalTask["status"], "waiting" | "queued" | "scheduled">;

export function withImageReference(items: LocalContext[], dataUrl: string) {
  const mime = /^data:image\/(png|jpeg|webp);base64,/.exec(dataUrl)?.[1];
  if (!mime) throw new Error("不支持此图片格式");
  if (items.some(item => item.kind === "image" && item.data === dataUrl)) return items;
  const next: LocalContext[] = [
    ...items,
    { kind: "image", name: "生成图片-" + (items.length + 1) + "." + mime, data: dataUrl },
  ];
  const issue = attachmentIssue(next, true);
  if (issue) throw new Error(issue);
  return next;
}

// Keep each reply separate across steers. Tool screenshots stay in place,
// while generated images are grouped after the reply and before the diff.
export function imageResults(task: LocalTask, messages: readonly PartMessage[]) {
  const jobs = new Map<string, Activity>();
  for (const event of task.events) {
    const a = event.activity;
    if (!a || a.subagent) continue;
    if (a.action !== "image-generation" &&
        !(task.agentId === "codex" && a.action === "tool" &&
          /^(正在生成图片|图片生成完成|图片生成已取消|图片生成失败)$/.test(event.text))) continue;
    jobs.set(a.id, { ...jobs.get(a.id), ...a });
  }
  return messages.map(message => {
    const content: MessagePart[] = [];
    const files: MessagePart[] = [];
    const ids: string[] = [];
    const calls: Activity[] = [];
    for (const part of message.parts) {
      if (part.type === "image" && part.generated) {
        if (!ids.includes(part.artifactId)) ids.push(part.artifactId);
      } else if (part.type === "tool" && part.toolCallId && jobs.has(part.toolCallId)) {
        calls.push(jobs.get(part.toolCallId)!);
      } else if (part.type === "file_changes" || part.type === "file") {
        files.push(part);
      } else content.push(part);
    }
    const starts = calls.flatMap(c => c.startedAt === undefined ? [] : [c.startedAt]);
    const ends = calls.flatMap(c => c.finishedAt === undefined ? [] : [c.finishedAt]);
    const waiting = calls.some(c => c.state === "running" || c.state === "pending");
    const live = task.status === "running" || task.status === "waiting";
    const requested = calls.reduce((n, c) => n + (c.imageCount ?? 1), 0);
    // Multiple providers can describe one output. A finished grid counts
    // distinct images, not duplicate lifecycle events.
    const expected = calls.some(c => c.imageCount !== undefined) || (waiting && calls.length > 1)
      ? Math.min(24, Math.max(ids.length, requested)) : undefined;
    let status: GenerationState = "completed";
    if (live && (waiting || (!ids.length && calls.some(c => c.state === "completed"))))
      status = "running";
    else if (calls.some(c => c.state === "failed")) status = "failed";
    else if (calls.some(c => c.state === "cancelled")) status = "cancelled";
    else if (waiting) {
      status = task.status === "cancelled" || task.status === "interrupted" ? task.status : "failed";
    }
    const generation = ids.length || calls.length ? {
      ids, status, expected,
      startedAt: starts.length ? Math.min(...starts) : undefined,
      finishedAt: !waiting && ends.length ? Math.max(...ends) : undefined,
    } : undefined;
    return { id: message.id, content, files, generation };
  });
}
