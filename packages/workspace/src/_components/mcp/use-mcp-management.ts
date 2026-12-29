import { useLayoutEffect, useRef, useState } from "react";
import { ApiError } from "@best/api-client";
import {
  ErrorCode,
  type DiscoveredMcpList,
  type DiscoveredMcpRequest,
  type McpDiscovery,
  type McpConnection,
  type McpConnectionList,
  type McpRemoteCreate,
  type McpTool,
} from "@best/contracts";
import { useWorkspaceApi } from "../../api";
import type { McpManagement } from "./mcp-management";

export type McpPanel =
  | { mode: "create"; item?: undefined }
  | {
      mode: "detail" | "edit" | "credential" | "toggle" | "remove";
      item: McpConnection;
    };

export const connectionStatus = {
  available: "已连接",
  disabled: "已停用",
  disconnected: "未连接",
  forbidden: "无权限",
  unavailable: "暂不可用",
};

// A service has no readable URL, so identical labels need another visible distinction.
export function displayNames(list: McpConnection[]) {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { label } of list) {
    if (seen.has(label)) repeated.add(label);
    seen.add(label);
  }
  return (item: McpConnection) =>
    repeated.has(item.label)
      ? `${item.label} · ${item.connectionId.slice(0, 8)}`
      : item.label;
}

const changed = "服务已更改或当前状态不允许此操作，请核对最新配置后再操作。";
function failure(error: unknown, fallback: string) {
  if (error instanceof ApiError) {
    if (error.status === 409 || error.code === ErrorCode.CONFLICT)
      return changed;
    if (error.status === 401) return "登录状态已变化，请重新登录。";
    if (error.status === 403) return "无权执行此操作，请检查登录状态。";
    if (error.status === 404) return "服务已移除或无权访问。";
    if (error.status === 413) return "请求过大，请缩短输入。";
    if (error.status === 400 || error.code === ErrorCode.INVALID_PARAMS)
      return "请检查服务名称、HTTPS 地址和凭据格式。";
  }
  return fallback;
}

type Update = {
  message: string;
  run: (signal: AbortSignal) => Promise<McpConnection | McpDiscovery | null>;
  discovery?: boolean;
};

type ToolReview = { tool: McpTool };
type ToolDirectory = {
  connection: McpConnection;
  rows: McpTool[];
  isCurrent: () => boolean;
  review?: ToolReview;
};

function changedDefinitions(
  previous: McpTool[] | undefined,
  next: McpDiscovery,
) {
  const versions = new Map(previous?.map(({ id }) => [id.split("@")[0], id]));
  return next.tools.list.flatMap(({ id, status }) => {
    const old = versions.get(id.split("@")[0]);
    return status === "disabled" && old !== undefined && old !== id ? [id] : [];
  });
}

// Mounted inside the account-keyed view. Never put write payloads in query or mutation history.
export function useMcpManagement(userId: string, management?: McpManagement, preload = false) {
  const { auth } = useWorkspaceApi();
  const api = management?.api;
  const prefetched = useRef(false);
  const [active, setActive] = useState(false);
  const [search, setSearch] = useState("");
  const [list, setList] = useState<McpConnectionList["list"]>();
  const [listError, setListError] = useState("");
  const [panel, setPanel] = useState<McpPanel>();
  const [tools, setTools] = useState<McpTool[]>();
  const [review, setReview] = useState<ToolReview>();
  const [revisedTools, setRevisedTools] = useState<string[]>([]);
  const directory = useRef<ToolDirectory | null>(null);
  const [toolsError, setToolsError] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [operation, setOperation] = useState<"discover" | "save" | "native">();
  const busy = !!operation;
  const pending = useRef<AbortController | null>(null);
  const [refresh, setRefresh] = useState(0);
  function clearTools() {
    directory.current = null;
    setReview(undefined);
    setTools(undefined);
    setToolsError("");
  }
  function retry() {
    clearTools();
    setList(undefined);
    setListError("");
    setRefresh((tick) => tick + 1);
  }

  useLayoutEffect(() => {
    function reset() {
      pending.current?.abort();
      pending.current = null;
      setOperation(undefined);
      setPanel(undefined);
      setRevisedTools([]);
      prefetched.current = false;
      setActive(false);
      setSearch("");
      setList(undefined);
      clearTools();
      setNotice("");
      setError("");
    }
    const unsubscribe = auth.subscribe(reset);
    return () => {
      unsubscribe();
      pending.current?.abort();
      pending.current = null;
    };
  }, [auth, userId]);

  useLayoutEffect(() => {
    if (!api || (!active && (!preload || prefetched.current))) return;
    const user = auth.getSnapshot().user;
    if (!user || String(user.id) !== userId) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        if (preload) await Promise.resolve();
        if (controller.signal.aborted || auth.getSnapshot().user !== user)
          return;
        const { list: rows } = await api.listMcpConnections(controller.signal);
        if (controller.signal.aborted || auth.getSnapshot().user !== user)
          return;
        if (
          rows.some((row) => row.transport !== "streamable-http") ||
          new Set(rows.map((row) => row.connectionId)).size !== rows.length
        )
          throw new Error();
        setList(rows);
        setListError("");
        // Only detail views follow a new revision. Never rebase an edit or a confirmation.
        setPanel((previous) => {
          if (previous?.mode !== "detail") return previous;
          const item = rows.find(
            (row) => row.connectionId === previous.item.connectionId,
          );
          return item ? { mode: "detail", item } : undefined;
        });
      } catch (reason) {
        if (!controller.signal.aborted && auth.getSnapshot().user === user) {
          setList(undefined);
          setListError(
            failure(reason, "无法加载 MCP 服务，请检查网络后重试。"),
          );
        }
      } finally {
        if (!controller.signal.aborted && auth.getSnapshot().user === user)
          prefetched.current = true;
      }
    };
    void load();
    return () => controller.abort();
  }, [api, active, preload, auth, userId, refresh]);

  const item = panel?.item;
  const current =
    item && list?.find((row) => row.connectionId === item.connectionId);
  const stale =
    !!item &&
    (!current ||
      current.revision !== item.revision ||
      current.serviceId !== item.serviceId);
  const detail = panel?.mode === "detail" && !stale && !busy ? item : undefined;
  useLayoutEffect(() => {
    if (!api || detail?.status !== "available") return;
    const user = auth.getSnapshot().user;
    if (!user || String(user.id) !== userId) return;
    const controller = new AbortController();
    api
      .listMcpTools(detail.connectionId, controller.signal)
      .then(({ list: rows }) => {
        if (controller.signal.aborted || auth.getSnapshot().user !== user)
          return;
        if (
          rows.some(
            (tool) =>
              tool.transport !== "streamable-http" ||
              tool.connectionId !== detail.connectionId ||
              tool.serviceId !== detail.serviceId ||
              tool.revision !== detail.revision,
          )
        ) {
          setToolsError(changed);
          return;
        }
        directory.current = {
          connection: detail,
          rows,
          isCurrent: () =>
            !controller.signal.aborted && auth.getSnapshot().user === user,
        };
        setTools(rows);
      })
      .catch((reason) => {
        if (!controller.signal.aborted && auth.getSnapshot().user === user)
          setToolsError(failure(reason, "无法加载工具，请重试。"));
      });
    return () => controller.abort();
  }, [api, auth, userId, detail]);

  function show(next?: McpPanel) {
    if (pending.current) return;
    clearTools();
    setRevisedTools([]);
    setPanel(next);
    setNotice("");
    setError("");
  }

  async function update({ run, message, discovery }: Update) {
    const user = auth.getSnapshot().user;
    if (
      !api ||
      !active ||
      !list ||
      stale ||
      pending.current ||
      !user ||
      String(user.id) !== userId
    )
      return;
    const controller = new AbortController();
    pending.current = controller;
    clearTools();
    setOperation(discovery ? "discover" : "save");
    setNotice("");
    setError("");
    const valid = () =>
      !controller.signal.aborted && auth.getSnapshot().user === user;
    try {
      const response = await run(controller.signal);
      if (!valid()) return;
      const result =
        response && "connection" in response ? response.connection : response;
      if (
        result &&
        (result.transport !== "streamable-http" ||
          (item && result.connectionId !== item.connectionId))
      )
        throw new Error();
      setPanel(result ? { mode: "detail", item: result } : undefined);
      if (response && "connection" in response) {
        const revised = changedDefinitions(tools, response);
        setRevisedTools(revised);
        setNotice(
          revised.length
            ? "检测到工具定义变化。请核对新用途，重新确认启用。"
            : message,
        );
      } else {
        if (review)
          setRevisedTools((ids) => ids.filter((id) => id !== review.tool.id));
        setNotice(message);
      }
    } catch (reason) {
      if (!valid()) return;
      const text = failure(
        reason,
        discovery
          ? "测试失败，请核对地址、凭据和服务状态。原工具授权可能已失效。"
          : "未能确认操作结果，请核对服务列表后再操作。",
      );
      setError(text);
      if (panel?.mode === "remove" || panel?.mode === "toggle")
        setPanel(undefined);
    } finally {
      if (valid()) {
        pending.current = null;
        setOperation(undefined);
        retry();
      }
    }
  }

  function save(input: McpRemoteCreate) {
    if (!api) return;
    if (panel?.mode === "create")
      return update({
        message: "服务已添加，请测试连接并发现工具。",
        run: (signal) => api.createMcpConnection(input, signal),
      });
    if (panel?.mode === "edit" && item)
      return update({
        message: "服务已更新，请重新测试连接。",
        run: (signal) =>
          api.replaceMcpConnection(
            item.connectionId,
            { ...input, expectedRevision: item.revision },
            signal,
          ),
      });
  }

  function credential(value: string | null) {
    if (!api || !item || panel?.mode !== "credential") return;
    return update({
      message: value === null ? "已清除凭据。" : "已更新凭据。",
      run: (signal) =>
        api.replaceMcpCredential(
          item.connectionId,
          { credential: value, expectedRevision: item.revision },
          signal,
        ),
    });
  }

  function confirm() {
    if (!api || !item) return;
    const revision = { expectedRevision: item.revision };
    if (panel?.mode === "remove")
      return update({
        message: "已移除服务。",
        run: (signal) =>
          api.deleteMcpConnection(item.connectionId, revision, signal),
      });
    if (panel?.mode === "toggle")
      return update({
        message: item.enabled ? "服务已停用。" : "服务已启用，请重新测试连接。",
        run: (signal) =>
          api.setMcpConnectionEnabled(
            item.connectionId,
            { ...revision, enabled: !item.enabled },
            signal,
          ),
      });
  }

  function discover() {
    if (!api || !detail?.enabled) return;
    return update({
      message: "连接成功，工具列表已更新。",
      discovery: true,
      run: (signal) =>
        api.discoverMcpTools(
          detail.connectionId,
          { expectedRevision: detail.revision },
          signal,
        ),
    });
  }

  function clearWebCache() {
    const user = auth.getSnapshot().user;
    if (!user || String(user.id) !== userId)
      throw new Error("登录状态已变化，请重新登录。");
    if (busy || panel)
      throw new Error("当前有正在进行的操作或打开的窗口，请稍后再清除缓存。");
    management?.clearWebAppData?.();
    clearTools();
    setRevisedTools([]);
    setNotice("");
    setError("");
  }

  // The exact review instance is consumed once. Stale callbacks cannot approve
  // a reopened dialog, even for the same tool and the same connection revision.
  function toggleTool(tool: McpTool, decision?: ToolReview) {
    const current = directory.current;
    if (
      !api ||
      detail?.status !== "available" ||
      !current?.isCurrent() ||
      current.connection !== detail ||
      current.rows !== tools ||
      current.review !== decision ||
      !tools.includes(tool) ||
      tool.connectionId !== detail.connectionId ||
      tool.serviceId !== detail.serviceId ||
      tool.revision !== detail.revision ||
      (tool.status !== "available" && tool.status !== "disabled")
    )
      return;
    if (tool.status === "disabled" && !decision) {
      current.review = { tool };
      setReview(current.review);
      return;
    }
    if (decision && (decision.tool !== tool || tool.status !== "disabled"))
      return;
    return update({
      message: tool.status === "available" ? "工具已停用。" : "工具已启用。",
      run: (signal) =>
        api.setMcpToolEnabled(
          detail.connectionId,
          {
            toolId: tool.id,
            expectedRevision: detail.revision,
            enabled: tool.status === "disabled",
          },
          signal,
        ),
    });
  }

  async function openLocal() {
    const user = auth.getSnapshot().user;
    if (
      !active ||
      !management?.openLocalManager ||
      pending.current ||
      !user ||
      String(user.id) !== userId
    )
      return;
    const controller = new AbortController();
    pending.current = controller;
    clearTools();
    setOperation("native");
    setError("");
    setNotice("");
    try {
      await management.openLocalManager();
    } catch {
      if (!controller.signal.aborted && auth.getSnapshot().user === user)
        setError("无法打开本机管理窗口，请检查桌面连接。");
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setOperation(undefined);
      }
    }
  }

  return {
    active,
    search,
    setSearch,
    list,
    listError,
    notice,
    error,
    busy,
    panel,
    tools,
    toolsError,
    revisedTools,
    stale,
    retry,
    show,
    save,
    credential,
    confirm,
    discover,
    clearWebCache,
    stopDiscovery:
      operation === "discover"
        ? () => {
            pending.current?.abort();
            pending.current = null;
            setOperation(undefined);
            setNotice(
              "已停止等待测试结果。原工具授权可能已失效，请核对当前状态。",
            );
            retry();
          }
        : undefined,
    toggleTool: (tool: McpTool) => toggleTool(tool),
    reviewTool: review?.tool,
    confirmTool: () => review && toggleTool(review.tool, review),
    cancelTool() {
      if (review && directory.current?.review === review) {
        directory.current.review = undefined;
        setReview(undefined);
      }
    },
    openLocal,
    onChange(next: boolean) {
      if (!api || pending.current || panel || next === active) return;
      setActive(next);
      if (!preload) retry();
      setNotice("");
      setError("");
    },
  };
}

export type McpState = ReturnType<typeof useMcpManagement>;

export function useDiscoveredMcp(
  userId: string,
  active: boolean,
  discover?: McpManagement["discovered"],
) {
  const { auth } = useWorkspaceApi();
  const [data, setData] = useState<DiscoveredMcpList>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const requestIdRef = useRef(0);
  const savingRef = useRef(false);
  const prefetchedRef = useRef(false);

  useLayoutEffect(() => {
    requestIdRef.current += 1;
    savingRef.current = false;
    prefetchedRef.current = false;
    const reset = () => {
      requestIdRef.current += 1;
      savingRef.current = false;
      prefetchedRef.current = false;
      setData(undefined);
      setBusy(false);
      setError("");
    };
    const unsubscribe = auth.subscribe(reset);
    return () => {
      unsubscribe();
      reset();
    };
  }, [auth, userId, discover]);

  useLayoutEffect(() => {
    if (!discover || savingRef.current) return;
    if (!active && prefetchedRef.current) return;
    const user = auth.getSnapshot().user;
    if (!user || String(user.id) !== userId) return;
    const requestId = ++requestIdRef.current;
    const valid = () =>
      requestId === requestIdRef.current &&
      auth.getSnapshot().user === user;
    prefetchedRef.current = true;
    Promise.resolve()
      .then(() => {
        if (!valid()) return undefined;
        return discover({ op: "list" });
      })
      .then(
        (next) => {
          if (!next || !valid()) return;
          setData(next);
          setError("");
        },
        () => {
          if (valid()) setError("无法加载本机 MCP，请重试。");
        },
      );
    return () => {
      if (requestIdRef.current === requestId) requestIdRef.current += 1;
    };
  }, [discover, active, reloadKey, auth, userId]);

  function reload() {
    prefetchedRef.current = false;
    setReloadKey((key) => key + 1);
  }

  function run(request: DiscoveredMcpRequest) {
    const user = auth.getSnapshot().user;
    if (
      !discover ||
      !active ||
      savingRef.current ||
      !user ||
      String(user.id) !== userId
    )
      return Promise.resolve(false);
    savingRef.current = true;
    const requestId = ++requestIdRef.current;
    setBusy(true);
    setError("");
    const valid = () =>
      requestId === requestIdRef.current &&
      auth.getSnapshot().user === user;
    const fail = () => {
      if (requestId === requestIdRef.current) {
        savingRef.current = false;
        setBusy(false);
        setError("本机 MCP 操作未完成，请核对状态后重试。");
      }
    };
    let pending: Promise<DiscoveredMcpList>;
    try {
      pending = Promise.resolve(discover(request));
    } catch {
      fail();
      return Promise.resolve(false);
    }
    return pending.then(
      (next) => {
        if (!valid()) return false;
        if (request.op === "clearCache") {
          setData((previous) =>
            previous
              ? {
                  ...previous,
                  servers: previous.servers.map((server) => {
                    if (!server.enabled) return server;
                    const {
                      toolNames: _toolNames,
                      toolTokens: _toolTokens,
                      startupMs: _startupMs,
                      memoryMiB: _memoryMiB,
                      reason: _reason,
                      ...rest
                    } = server;
                    return { ...rest, status: "idle" };
                  }),
                  appDataCount: next.appDataCount,
                }
              : next,
          );
        } else {
          setData(next);
        }
        setError("");
        savingRef.current = false;
        setBusy(false);
        return true;
      },
      () => {
        if (valid()) {
          setError(
            request.op === "clearCache"
              ? "清理未完成，MCP 正在使用时请稍后重试。"
              : "本机 MCP 操作未完成，请核对状态后重试。",
          );
          savingRef.current = false;
          setBusy(false);
        }
        return false;
      },
    );
  }

  if (!discover)
    return { data: undefined, busy: false, error: "", reload, run, available: !!discover };
  return { data, busy, error, reload, run, available: !!discover };
}
