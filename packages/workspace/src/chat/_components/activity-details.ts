import type { ChatActivity } from "@best/contracts";

const errors = {
  invalid: "参数无效",
  unavailable: "服务不可用",
  timeout: "操作超时",
  execution: "执行失败",
};

export function activityDetails(activity: ChatActivity) {
  const { durationMs, error } = activity;
  const line = {
    error: error && errors[error],
    duration:
      durationMs === undefined
        ? undefined
        : durationMs < 1000
          ? `${durationMs} 毫秒`
          : `${durationMs / 1000} 秒`,
  };
  switch (activity.kind) {
    case "todo-list":
    case "reasoning-summary":
    case "terminal":
    case "subagent":
      return line;
    case "tool":
    case "mcp": {
      const { inputCount, resultBytes } = activity;
      const source =
        activity.kind === "mcp"
          ? `${activity.connection === "remote" ? "远程" : "本地"} MCP · ${activity.service}`
          : "工具";
      return {
        ...line,
        title: activity.name,
        source,
        input: inputCount === undefined ? undefined : `参数 ${inputCount} 项`,
        result:
          resultBytes === undefined ? undefined : `结果 ${resultBytes} 字节`,
      };
    }
  }
}
