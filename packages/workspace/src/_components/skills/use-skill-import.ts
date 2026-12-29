import { useWorkspaceApi } from "../../api";
import { useLayoutEffect, useRef, useState } from "react";
import { ErrorCode } from "@best/contracts";
import { ApiError } from "@best/api-client";
import { createSkill } from "../../_lib/skill-api";
import { loadSkills, markImported } from "../../_lib/skills";

type ImportStatus = "importing" | "done" | "unmarked" | "conflict" | "failed";

export function useSkillImport(userId: string, refreshLists: () => void) {
  const { api, auth } = useWorkspaceApi();
  const [local, setLocal] = useState(() => loadSkills(userId));
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [results, setResults] = useState(new Map<string, ImportStatus>());
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), [userId]);

  const skills = local.ok ? local.skills : [];
  const remaining = skills.filter(({ id }) => {
    const status = results.get(id);
    return !status || status === "failed";
  });

  function report(id: string, status: ImportStatus) {
    setResults((previous) => new Map(previous).set(id, status));
  }

  async function confirm() {
    if (!open || pending.current || !remaining.length) return;
    const user = auth.getSnapshot().user;
    if (!user || String(user.id) !== userId) {
      setError("登录状态已变化，请重新登录。");
      return;
    }
    // Another tab may have imported or changed the previewed records.
    const latest = loadSkills(userId);
    if (!latest.ok) {
      setError(latest.message);
      return;
    }
    const available = new Map(
      latest.skills.map(({ id, input }) => [id, input]),
    );
    if (
      remaining.some(({ id, input }) => {
        const record = available.get(id);
        return (
          !record ||
          (Object.keys(input) as (keyof typeof input)[]).some(
            (key) => record[key] !== input[key],
          )
        );
      })
    ) {
      setError("本地技能或导入进度已变化。请先保存草稿，刷新页面后重新核对。");
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && auth.getSnapshot().user === user;
    pending.current = controller;
    setBusy(true);
    setError("");
    try {
      for (const { id, input } of remaining) {
        if (!current()) break;
        report(id, "importing");
        try {
          await createSkill(api, input, signal);
          if (!current()) break;
          report(id, markImported(userId, id) ? "done" : "unmarked");
        } catch (failure) {
          if (!current()) break;
          const conflict =
            failure instanceof ApiError &&
            (failure.code === ErrorCode.CONFLICT || failure.status === 409);
          report(id, conflict ? "conflict" : "failed");
        }
      }
    } finally {
      if (pending.current === controller) pending.current = null;
      if (!signal.aborted) {
        setBusy(false);
        if (current()) refreshLists();
        else setError("登录状态已变化，请重新登录。");
      }
    }
  }

  return {
    local,
    open,
    busy,
    error,
    results,
    remaining: remaining.length,
    retry: () => setLocal(loadSkills(userId)),
    show: () => setOpen(true),
    close: () => {
      if (!pending.current) {
        setOpen(false);
        return;
      }
      pending.current.abort();
      pending.current = null;
      setResults(
        (previous) =>
          new Map(
            [...previous].map(([id, status]) => [
              id,
              status === "importing" ? "failed" : status,
            ]),
          ),
      );
      setBusy(false);
      setError("已停止导入。已发出的请求可能已成功，请核对技能列表。");
      refreshLists();
    },
    confirm,
  };
}
