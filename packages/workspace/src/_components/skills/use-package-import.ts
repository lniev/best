import { useLayoutEffect, useRef, useState } from "react";
import { ApiError } from "@best/api-client";
import { ErrorCode } from "@best/contracts";
import { useWorkspaceApi } from "../../api";
import { createSkill } from "../../_lib/skill-api";
import { previewSkillFiles, type SkillSelection } from "../../_lib/skill-files";

type Preview = Extract<
  Awaited<ReturnType<typeof previewSkillFiles>>,
  { ok: true }
>;

function importFailure(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 409 || error.code === ErrorCode.CONFLICT)
      return "技能标识已存在，未覆盖已有技能。请修改源文件的 name 后重新选择。";
    if (error.status === 413)
      return "技能包超过服务端请求大小限制，请缩减后重新选择。";
    if (error.status === 401) return "登录状态已变化，请重新登录。";
    if (error.code === ErrorCode.INVALID_PARAMS)
      return "服务端未接受此技能，请检查内容后重新选择。";
  }
  return "无法确认导入结果。请先核对技能列表，避免重复导入。";
}

// This dialog has its own lifetime, independent from the current editor draft.
export function usePackageImport(userId: string, refreshLists: () => void) {
  const { auth, api } = useWorkspaceApi();
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const reviewed = useRef<Preview | undefined>(undefined);

  function cancel() {
    pending.current?.abort();
    pending.current = null;
    reviewed.current = undefined;
  }
  useLayoutEffect(() => cancel, [userId]);

  async function choose(selection: SkillSelection) {
    if (saving || done) return;
    cancel();
    const controller = new AbortController();
    pending.current = controller;
    setPreview(undefined);
    setReading(true);
    setError("");
    try {
      const result = await previewSkillFiles(selection, controller.signal);
      if (controller.signal.aborted) return;
      if (result.ok) {
        reviewed.current = result;
        setPreview(result);
      } else setError(result.message);
    } catch {
      if (!controller.signal.aborted)
        setError("无法加载预览，请重新选择文件或检查网络后重试。");
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setReading(false);
      }
    }
  }

  async function confirm() {
    if (pending.current || !preview || reviewed.current !== preview) return;
    const user = auth.getSnapshot().user;
    if (!user || String(user.id) !== userId) {
      setError("登录状态已变化，请重新登录。");
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setSaving(true);
    setError("");
    const current = () =>
      !controller.signal.aborted && auth.getSnapshot().user === user;
    try {
      await createSkill(api, preview.draft, controller.signal);
      if (!current()) return;
      reviewed.current = undefined;
      setPreview(undefined);
      setDone(true);
      refreshLists();
    } catch (failure) {
      if (!current()) return;
      setError(importFailure(failure));
      refreshLists();
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setSaving(false);
      }
    }
  }

  return { preview, error, reading, saving, done, choose, confirm, cancel };
}
