"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ApiError } from "@best/api-client";
import {
  automationCommandSchema,
  automationInstructionSchema,
  automationProposalSchema,
  automationSnapshotSchema,
  ErrorCode,
  type AutomationCommand,
  type AutomationSpec,
  type AutomationSnapshot,
} from "@best/contracts";
import { useWorkspaceApi } from "../../api";
import { fetchSkills } from "../../_lib/skill-api";
import { listAvailableModels } from "../../chat/_lib/chat-api";
import { listFiles } from "../../chat/_components/resource-space/cloud";
import { authorizeDesktopSpec, useAutomationDesktop } from "./desktop-runner";

const opts = (signal?: AbortSignal) => ({
  baseUrl: window.location.origin,
  signal,
  replay: false as const,
});
function failure(cause: unknown) {
  if (cause instanceof ApiError) {
    if (cause.code === ErrorCode.CONFLICT) return "内容已变化，或上一期仍在执行。请刷新后查看。";
    if (cause.code === ErrorCode.NOT_FOUND) return "没有找到这条记录，请检查订阅和所选来源。";
    if (cause.code === ErrorCode.INVALID_PARAMS) return "请检查时间、内容和所选来源。";
    return cause.message;
  }
  return "未能完成操作，请刷新后核对最新状态。";
}
export function useAutomation(userId: string) {
  const { api, auth } = useWorkspaceApi();
  const desktop = useAutomationDesktop(userId);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const pending = useRef(new Set<AbortController>());
  const board = useInfiniteQuery({
    queryKey: ["automations", userId],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      automationSnapshotSchema.parse(
        await api.listAutomations(pageParam ? { cursor: pageParam } : {}, opts(signal)),
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: (q) =>
      q.state.data?.pages.some((page) =>
        page.runs.some(
          (r) => r.status === "running" || (r.status === "queued" && r.executor === "cloud"),
        ),
      )
        ? 2500
        : 30000,
    retry: false,
    gcTime: 0,
  });
  const { refetch } = board;
  const refresh = useCallback(async () => {
    setError("");
    await refetch();
  }, [refetch]);
  useEffect(() => {
    const requests = pending.current;
    const reload = () => {
      void refetch();
    };
    window.addEventListener("best:automation-finished", reload);
    return () => {
      window.removeEventListener("best:automation-finished", reload);
      for (const op of requests) op.abort();
      requests.clear();
    };
  }, [refetch]);
  const queries = board.data?.pages;
  const data: AutomationSnapshot | null = queries?.length
    ? {
        ...queries[0],
        runs: [
          ...new Map(queries.flatMap((page) => page.runs).map((run) => [run.id, run])).values(),
        ],
      }
    : null;
  const models = useQuery({
    queryKey: ["automation-options", userId, "models"],
    queryFn: ({ signal }) => listAvailableModels(api, signal),
    staleTime: 30000,
    retry: false,
  });
  const skills = useQuery({
    queryKey: ["automation-options", userId, "skills"],
    queryFn: ({ signal }) => fetchSkills(api, { enabled: true }, signal),
    staleTime: 30000,
    retry: false,
  });
  const files = useQuery({
    queryKey: ["automation-options", userId, "files"],
    queryFn: ({ signal }) => listFiles(api, signal),
    staleTime: 15000,
    retry: false,
  });
  function check(signal: AbortSignal) {
    signal.throwIfAborted();
    if (String(auth.getSnapshot().user?.id) !== userId) throw new Error("登录状态已变化");
  }
  async function command(raw: AutomationCommand) {
    if (saving.current) return false;
    const c = automationCommandSchema.safeParse(raw);
    if (!c.success) {
      setError("请检查必填项、执行位置和时间设置。");
      return false;
    }
    saving.current = true;
    setBusy(true);
    setError("");
    const input = c.data;
    const controller = new AbortController();
    pending.current.add(controller);
    const { signal } = controller;
    let saved = false;
    try {
      check(signal);
      const spec = input.op === "create" || input.op === "update" ? input.spec : undefined;
      const commit =
        spec?.executor === "desktop" && spec.deviceId === desktop?.deviceId
          ? await authorizeDesktopSpec(userId, spec)
          : undefined;
      if (input.op === "create" && spec?.executor === "desktop" && !commit)
        throw new Error("设备不可用");
      check(signal);
      const { id } = await api.changeAutomation(input, opts(signal));
      saved = true;
      check(signal);
      if (commit) await commit(id);
      if (input.op === "run") window.dispatchEvent(new Event("best:automation-wake"));
      await refetch();
      return true;
    } catch (e) {
      if (!signal.aborted) {
        if (saved || (e instanceof ApiError && e.code === ErrorCode.CONFLICT)) await refetch();
        setError(saved ? "订阅已经保存，本机未完成授权，请在绑定的设备上重新保存。" : failure(e));
      }
      return saved;
    } finally {
      pending.current.delete(controller);
      saving.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  async function propose(
    text: string, subscriptionId?: string, draft?: AutomationSpec, cancel?: AbortSignal,
  ) {
    const controller = new AbortController();
    pending.current.add(controller);
    const signal = cancel ? AbortSignal.any([controller.signal, cancel]) : controller.signal;
    try {
      check(signal);
      const input = automationInstructionSchema.parse({
        text,
        subscriptionId,
        draft,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
      });
      const value = await api.proposeAutomation(input, { ...opts(signal), timeoutMs: 95000 });
      check(signal);
      return automationProposalSchema.parse(value);
    } catch (e) {
      if (e instanceof ApiError && e.code === ErrorCode.CONFLICT)
        throw new Error("无法确定要修改的订阅，请先选择具体订阅。");
      throw new Error(
        signal.aborted
          ? "已停止生成草稿。"
          : "未能生成订阅草稿。请检查云端模型，并说明订阅名称、时间和任务内容。",
      );
    } finally {
      pending.current.delete(controller);
    }
  }
  return {
    data,
    loading: board.isLoading,
    busy,
    error: error || (board.isError ? failure(board.error) : ""),
    refresh,
    command,
    propose,
    desktop,
    hasMore: !!board.hasNextPage,
    loadingMore: board.isFetchingNextPage,
    loadMore: async () => {
      if (!board.isFetching) await board.fetchNextPage();
    },
    models: models.data?.list ?? [],
    skills: skills.data?.list ?? [],
    files: files.data ?? [],
  };
}
