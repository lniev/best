import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw, X } from "lucide-react";
import { automationMcpSchema, type AutomationSpec } from "@best/contracts";
import { useWorkspaceApi } from "../../api";
import { createMcpApi } from "../../_lib/mcp-api";
import { loadChatTools, type ChatTool } from "../../chat/_lib/chat-mcp";
import { IconButton } from "@best/ui/button";
import { Textarea } from "@best/ui/textarea";
import { ManagementSelect } from "../management";
import css from "./forms.module.css";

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
  const invalid = value && !!value.args.trim() && !automationMcpSchema.safeParse(value).success;
  const errorId = useId();
  const choiceId = useId();
  const statusId = useId();
  const notice = directory.isFetching
    ? undefined
    : directory.isError
      ? "读取工具失败，请刷新目录重试。"
      : value && !current
        ? "工具已停用或版本变更，请重新选择或移除。"
        : !tools.length
          ? "请在「插件 → MCP」添加远程 HTTP 服务，测试连接并启用所需工具。"
          : undefined;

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
        <label htmlFor={choiceId}>选择 MCP 只读工具</label>
        <div className={css.picker}>
          <ManagementSelect
            id={choiceId}
            aria-describedby={notice ? statusId : undefined}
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
          </ManagementSelect>
          <IconButton
            type="button"
            aria-label="刷新 MCP 目录"
            title="刷新 MCP 目录"
            disabled={disabled}
            loading={directory.isFetching}
            onClick={() => void directory.refetch()}
          >
            <RefreshCw aria-hidden />
          </IconButton>
          {value && (
            <IconButton
              type="button"
              aria-label="移除 MCP 工具"
              title="移除 MCP 工具"
              disabled={disabled}
              onClick={() => change(undefined)}
            >
              <X aria-hidden />
            </IconButton>
          )}
        </div>
        {notice && (
          <span
            id={statusId}
            role="status"
            className={directory.isError || value ? css.warning : css.hint}
          >
            {notice}
          </span>
        )}
        {current?.description && <span className={css.hint}>{current.description}</span>}
        {value && (
          <>
            <label>
              固定参数（JSON 对象）
              <Textarea
                name="mcp"
                aria-label="MCP 固定参数"
                rows={3}
                placeholder="{}"
                value={value.args}
                spellCheck={false}
                maxLength={4096}
                disabled={disabled}
                aria-invalid={!!invalid}
                aria-describedby={invalid ? errorId : undefined}
                onChange={(e) => change({ ...value, args: e.target.value })}
                onBlur={() => {
                  if (!value.args.trim()) change({ ...value, args: "{}" });
                }}
              />
            </label>
            {invalid && (
              <span id={errorId} className={css.error} role="alert">
                请填写有效的 JSON 对象，检查是否含敏感信息。
              </span>
            )}
            <span className={css.hint}>
              每期按以上参数调用一次，返回内容将发送给所选云端模型。请勿填写凭证。
            </span>
          </>
        )}
      </div>
    </details>
  );
}
