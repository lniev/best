import { PLUGIN_SDK_LIMITS, PLUGIN_SQUARES_TARGET } from "@best/contracts";
import type {
  PluginHostStatus,
  WorkspaceTaskPanelProps,
  WorkspaceTaskPrompt,
} from "../../_lib/plugin-host";

export type Task = WorkspaceTaskPanelProps["rows"][number];
export type Actions = WorkspaceTaskPanelProps["actions"];

export const viewMessage: Record<PluginHostStatus, string> = {
  loading: "正在核验并打开应用…",
  displayed: "",
  unsupported: "当前环境不支持此应用页面。",
  denied: "未获准打开页面，请检查应用权限。",
  blocked: "页面未通过安全检查，已阻止打开。",
  expired: "页面授权已失效，请返回列表检查应用权限。",
  timeout: "页面加载超时，请返回列表后重试。",
  failed: "无法加载应用，请检查连接后重试。",
};

export const stateLabel: Record<Task["state"], string> = {
  queued: "排队中",
  running: "正在处理",
  waiting_user: "等待确认",
  cancelling: "正在停止",
  cancelled: "已取消",
  succeeded: "已完成",
  failed: "执行失败",
  interrupted: "已中断",
};

export function taskDisplay(row: Task) {
  const { state, percent, result, canRead, canCancel } = row;
  const active =
    state === "queued" || state === "running" || state === "waiting_user";
  const readable = state === "succeeded" && result === "available" && canRead;
  let note = "";
  if (state === "succeeded" && result === "expired")
    note = "结果已清除或过期，无法再查看。";
  else if (state === "succeeded" && !readable)
    note = "当前无法查看结果，请检查应用权限。";
  else if (state === "waiting_user")
    note = row.prompt
      ? "继续计算剩余项目？超时将拒绝本次请求。"
      : "当前无法确认，请检查应用权限。";
  else if (state === "cancelling") note = "已请求停止，正在等待确认。";
  else if (state === "interrupted") note = "无法确认任务已完成，不会自动重试。";
  else if (state === "failed")
    note = "未能完成任务。请检查是否已确认请求，以及应用是否仍可用。";
  return {
    label: stateLabel[state],
    note,
    readable,
    stoppable: active && canCancel,
    progress:
      typeof percent === "number" &&
      Number.isFinite(percent) &&
      percent >= 0 &&
      percent <= 100
        ? percent
        : undefined,
  };
}

// Only show host-authored explanations. Errors can contain private parameters.
export function actionError(error: unknown) {
  const code =
    error && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
  switch (code) {
    case "DENIED":
      return "操作未获同意或权限不足。";
    case "CANCELLED":
      return "本次操作已取消。";
    case "STALE_CONTEXT":
    case "ACCESS_REVOKED":
      return "授权已变化，请返回列表检查应用权限。";
    case "RESULT_EXPIRED":
      return "结果已清除或过期。";
    case "UNSUPPORTED":
      return "当前环境不支持此操作。";
    case "DISCONNECTED":
    case "TIMEOUT":
      return "暂时无法确认操作结果，请检查连接和最新状态。";
    case "INVALID_REQUEST":
    case "CONFLICT":
      return "任务信息已变化，请重新查看。";
    default:
      return "暂时无法完成操作，请核对最新任务状态。";
  }
}

export function approvalText(prompt: WorkspaceTaskPrompt) {
  switch (prompt.kind) {
    case "launch":
      return {
        action: "打开应用",
        detail: "仅打开本次页面。执行任务时会另行征求你的同意。",
      };
    case "open":
      return {
        action: "切换页面",
        detail: "打开此应用的另一个页面，不授予执行权限。",
      };
    case "call": {
      const n = prompt.count;
      if (
        prompt.operation !== PLUGIN_SQUARES_TARGET ||
        n === undefined ||
        !Number.isSafeInteger(n) ||
        n < 1 ||
        n > PLUGIN_SDK_LIMITS.count
      )
        return {
          action: null,
          detail: "无法核实操作或计算数量，请拒绝本次请求。",
        };
      return {
        action: "开始计算",
        detail: `计算 1 至 ${n} 的平方，共 ${n} 项。受理后即使关闭面板，任务也会继续。`,
      };
    }
    case "clear":
      return {
        action: "清除结果",
        detail: "清除后将无法再查看本次结果，任务记录会保留。",
      };
    case "cancel":
      return {
        action: "允许停止",
        detail: "应用请求停止本次任务。停止后无法继续。",
      };
    case "stop":
      return {
        action: "确认停止",
        detail: "停止后无法继续本次任务。",
      };
    case "decide":
      if (prompt.allow === undefined)
        return { action: null, detail: "无法核实本次选择，请取消后重试。" };
      return prompt.allow
        ? { action: "确认继续", detail: "允许本次任务继续计算剩余项目。" }
        : { action: "确认拒绝", detail: "拒绝继续计算，任务将无法完成。" };
  }
}
