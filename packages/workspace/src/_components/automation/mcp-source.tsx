import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw, X } from "lucide-react";
import { automationMcpSchema, type AutomationSpec } from "@best/contracts";
import { useWorkspaceApi } from "../../api";
import { createMcpApi } from "../../_lib/mcp-api";
import { loadChatTools, type ChatTool } from "../../chat/_lib/chat-mcp";
import { IconButton } from "./model";
import css from "./automation.module.css";

type Source = AutomationSpec["mcp"];
type Props = { value: Source; change(value: Source): void; disabled: boolean };

function matches(tool: ChatTool, value: NonNullable<Source>) {
  return (
    tool.id === value.toolId &&
    tool.connectionId === value.connectionId &&
    tool.serviceId === value.serviceId &&
    tool.revision === value.revision
  );
}

export function McpSource({ value, change, disabled }: Props) {
  const { api, auth } = useWorkspaceApi();
  const owner = auth.getSnapshot().user;
  const [expanded, setExpanded] = useState(!!value);
  // Reuse the chat catalog's availability, read-only and binding checks.
  // Do not pass a desktop bridge. Only remote tools can run on the server.
  const directory = useQuery({
    queryKey: ["automation-remote-tools", owner?.id],
    enabled: expanded && !!owner,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const remote = createMcpApi(api, signal, () => {});
      const tools = await loadChatTools(remote.chat(signal), signal);
      if (!owner || auth.getSnapshot().user !== owner) throw Error("登录状态已变化");
      return tools;
    },
  });
  const tools = directory.isError ? [] : (directory.data ?? []);
  const current = value && tools.find((t) => matches(t, value));
  const invalid = value && !automationMcpSchema.safeParse(value).success;
  const select = (id: string) => {
    const tool = tools.find((t) => t.id === id);
    if (!tool) {
      change(undefined);
      return;
    }
    const { connectionId, serviceId, revision } = tool;
    change({ toolId: tool.id, connectionId, serviceId, revision, args: "{}" });
  };

  return (
    <details
      className={css.details}
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary>
        MCP 只读工具 ·{" "}
        {current ? current.service + " / " + current.name : value ? "已配置" : "可选"}
      </summary>
      <div className={css.mcpSource}>
        <div className={css.row}>
          <select
            aria-label="选择 MCP 只读工具"
            value={current?.id ?? ""}
            onChange={(e) => select(e.target.value)}
            disabled={disabled || !tools.length || directory.isFetching}
          >
            <option value="">
              {directory.isFetching
                ? "正在读取远程工具…"
                : value && !current
                  ? "原工具不可用，请重新选择"
                  : "不使用工具"}
            </option>
            {tools.map((t) => (
              <option key={t.id} value={t.id}>
                {t.service} / {t.name} · 版本 {t.revision}
              </option>
            ))}
          </select>
          <IconButton
            Icon={RefreshCw}
            label="刷新 MCP 目录"
            disabled={disabled || directory.isFetching}
            onClick={() => void directory.refetch()}
          />
          {value && (
            <IconButton
              Icon={X}
              label="移除 MCP 工具"
              disabled={disabled}
              onClick={() => change(undefined)}
            />
          )}
        </div>
        {!directory.isFetching && directory.isError ? (
          <span className={css.hot}>读取工具失败，请刷新目录重试。</span>
        ) : !directory.isFetching && !tools.length ? (
          <span>请在「插件 → MCP」添加远程 HTTP 服务，测试连接并启用所需工具。</span>
        ) : !directory.isFetching && value && !current ? (
          <span className={css.hot}>工具已停用或版本变更，请重新选择或移除。</span>
        ) : null}
        {current?.description && <span>{current.description}</span>}
        {value && (
          <>
            <label>
              固定参数（JSON 对象）
              <textarea
                aria-label="MCP 固定参数"
                rows={3}
                placeholder="{}"
                value={value.args}
                spellCheck={false}
                maxLength={4096}
                disabled={disabled}
                aria-invalid={!!invalid}
                onChange={(e) => change({ ...value, args: e.target.value })}
                onBlur={() => {
                  if (!value.args.trim()) change({ ...value, args: "{}" });
                }}
              />
            </label>
            {invalid && value.args.trim() && (
              <span className={css.hot} role="alert">
                请填写有效的 JSON 对象，检查是否含敏感信息。
              </span>
            )}
            <span>每期按以上参数调用一次，返回内容将发送给所选云端模型。请勿填写凭证。</span>
          </>
        )}
      </div>
    </details>
  );
}
