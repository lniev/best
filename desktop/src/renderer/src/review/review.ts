import { useEffect, useEffectEvent, useState } from "react";
import type {
  LocalContext,
  GitCommand,
  LocalProject,
  LocalTask,
  ReviewRequest,
  ReviewResult,
  WorkbenchLayout,
} from "@best/desktop-sdk";

export type ReviewTarget = Extract<
  WorkbenchLayout["tabs"][number],
  { kind: "preview" }
>["target"];
export type FileTarget = Extract<ReviewTarget, { kind: "file" }>;

export type ReviewContext = {
  quote?(item: Extract<LocalContext, { kind: "selection" }>): void;
  project: LocalProject;
  summaryReview?: { id: string; conversationId: string };
  tasks: LocalTask[];
  fileVersion: string;
  busy: boolean;
  git(command: GitCommand): Promise<boolean>;
  message: string;
  editMessage(message: string): void;
  active: boolean;
  review(request: ReviewRequest): Promise<ReviewResult>;
  undo(taskId: string, changeId: string): void;
};

export type Open = (target: ReviewTarget) => void;
export type Result<Op extends ReviewRequest["op"]> = Extract<
  ReviewResult,
  { op: Op }
>;
export const stageLabels = {
  staged: "已暂存",
  unstaged: "未暂存",
  untracked: "未跟踪",
};

export function display(text: string) {
  return text.replace(
    /\p{Bidi_Control}/gu,
    (char) => "\\u" + char.charCodeAt(0).toString(16),
  );
}

// Do not pass system paths or arbitrary IPC errors into review surfaces.
export function reviewError(error: unknown) {
  const message =
    error instanceof Error ? error.message.replace(/^Error: /, "") : "";
  const safe =
    /^(?:Git )?[\p{Script=Han}]/u.test(message) &&
    message.length <= 256 &&
    !/[\p{Cc}\p{Cf}\\/]/u.test(message);
  return safe ? message : "无法读取，请核对项目授权后重试。";
}

// A read belongs to this mounted project, request and refresh only. Late IPC
// replies from older tabs must never replace the active file or Git area.
export function useReview<T extends ReviewRequest>(
  context: Pick<ReviewContext, "project" | "active" | "fileVersion" | "review">,
  request: T,
  revision: number,
) {
  const { project, active, review } = context;
  const enabled =
    active && project.authorized && project.id === request.projectId;
  const key = JSON.stringify([context.fileVersion, revision, request]);
  const [state, setState] = useState<{
    key: string;
    value?: ReviewResult;
    error?: string;
  }>();
  const read = useEffectEvent(() => review(request));
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    async function load() {
      try {
        const value = await read();
        if (current) setState({ key, value });
      } catch (error) {
        if (!current) return;
        setState({ key, error: reviewError(error) });
      }
    }
    void load();
    return () => {
      current = false;
    };
  }, [enabled, key]);
  const result = enabled && state?.key === key ? state : undefined;
  return {
    data:
      result?.value?.op === request.op
        ? (result.value as Result<T["op"]>)
        : undefined,
    error:
      result?.error ||
      (result?.value && result.value.op !== request.op
        ? "读取结果类型不匹配。"
        : undefined),
  };
}
