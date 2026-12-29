import { useWorkspaceApi } from "../../api";
import { useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ErrorCode,
  type Skill,
  type SkillDependencies,
  type SkillSummary,
} from "@best/contracts";
import { ApiError } from "@best/api-client";
import {
  createSkill,
  deleteSkill,
  fetchSkill,
  updateSkill,
} from "../../_lib/skill-api";
import {
  emptySkillDraft,
  validateSkill,
  type SkillDraft,
  type SkillFieldErrors,
} from "../../_lib/skills";
import { useSkillList } from "./use-skill-list";

type Confirmation =
  | { kind: "discard"; target: string | null | undefined }
  | { kind: "delete"; skill: SkillSummary }
  | { kind: "reload" };
type Operation = "save" | "toggle" | "delete";
type Toggle = "enabled" | "autoTrigger";
const duplicate = "该技能标识已存在，请换一个。";
const stale = "此技能已更改或删除。请先复制未保存的内容，再重新加载。";
const signedOut = "登录状态已变化，请重新登录。";

function toDraft({ id: _id, version: _version, ...draft }: Skill): SkillDraft {
  return draft;
}

function sameTools(left: string[] = [], right: string[] = []) {
  return left.length === right.length && left.every((id) => right.includes(id));
}

// AccountSkills is keyed by the authenticated user. No drafts survive a switch.
export function useSkills(userId: string) {
  const { api, auth } = useWorkspaceApi();
  const client = useQueryClient();
  const list = useSkillList(userId);
  const [id, setSelectedId] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [changes, setChanges] = useState<Partial<SkillDraft>>({});
  const [fields, setFields] = useState<SkillFieldErrors>({});
  const [failure, setFailure] = useState<{
    action: Operation;
    message: string;
  }>();
  const [saved, setSaved] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => () => pending.current?.abort(), [userId]);

  const detailKey = (key: string | undefined) => [
    "skills",
    userId,
    "detail",
    key,
  ];
  // A list refresh must never advance the version behind a draft or delete dialog.
  const detail = useQuery({
    queryKey: detailKey(id),
    enabled: !!id && !creating,
    queryFn: ({ signal }) => fetchSkill(api, id!, signal),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    networkMode: "always",
  });
  const selected =
    !id || creating || detail.isFetching || detail.error
      ? undefined
      : detail.data;
  const original = selected ? toDraft(selected) : emptySkillDraft();
  const draft = { ...original, ...changes };
  const dirty = (Object.keys(changes) as (keyof SkillDraft)[]).some((field) =>
    field === "requires" || field === "optional"
      ? !sameTools(draft[field], original[field])
      : draft[field] !== original[field],
  );

  function refreshLists() {
    const filter = {
      queryKey: ["skills", userId],
      predicate: (query: { queryKey: readonly unknown[] }) =>
        query.queryKey[2] !== "detail" && query.queryKey[2] !== "tools",
    };
    void client.cancelQueries(filter);
    void client.invalidateQueries(filter);
  }

  function reset() {
    setCreating(false);
    setChanges({});
    setFields({});
    setFailure(undefined);
    setSaved(false);
    setConfirmation(undefined);
  }

  function open(target: string | null | undefined) {
    reset();
    setSelectedId(target ?? undefined);
    setCreating(target === null);
  }

  function select(target: string | null | undefined) {
    if (
      pending.current ||
      (!creating && target === id) ||
      (target === null && creating)
    )
      return;
    if (dirty) setConfirmation({ kind: "discard", target });
    else open(target);
  }

  function edit<
    K extends "name" | "slug" | "description" | "instructions" | Toggle,
  >(field: K, value: SkillDraft[K]) {
    if (pending.current) return;
    setChanges((previous) => ({ ...previous, [field]: value }));
    setFields((previous) => ({ ...previous, [field]: undefined }));
    setFailure(undefined);
    setSaved(false);
  }

  function editTools(dependencies: SkillDependencies) {
    if (pending.current) return;
    setChanges((previous) => ({ ...previous, ...dependencies }));
    setFields((previous) => ({
      ...previous,
      requires: undefined,
      optional: undefined,
    }));
    setFailure(undefined);
    setSaved(false);
  }

  async function persist(
    action: Operation,
    toggle?: Toggle,
    row?: SkillSummary,
  ) {
    const target = row ?? selected;
    if (pending.current || (!target && !creating)) return;
    if (action === "save" && selected && !dirty) return;
    setSaved(false);
    setFailure(undefined);
    const user = auth.getSnapshot().user;
    if (!user || String(user.id) !== userId) {
      setFailure({ action, message: signedOut });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && auth.getSnapshot().user === user;
    pending.current = controller;
    setBusy(true);
    try {
      let result: Skill;
      if (action === "save") {
        const parsed = validateSkill(draft);
        if (!parsed.ok) {
          setFields(parsed.errors);
          return;
        }
        if (selected) {
          // Keep the server's versioned references and author label untouched.
          const {
            references: _references,
            sourceVersion: _sourceVersion,
            requires,
            optional,
            ...fields
          } = parsed.value;
          result = await updateSkill(
            api,
            selected.id,
            {
              ...fields,
              ...(!sameTools(requires, selected.requires) && { requires }),
              ...(!sameTools(optional, selected.optional) && { optional }),
              expectedVersion: selected.version,
            },
            signal,
          );
        } else result = await createSkill(api, parsed.value, signal);
      } else if (target && toggle) {
        result = await updateSkill(
          api,
          target.id,
          {
            expectedVersion: target.version,
            [toggle]: !target[toggle],
          },
          signal,
        );
      } else if (target && action === "delete") {
        await deleteSkill(api, target.id, target.version, signal);
        if (!current()) return;
        list.remove(target.id);
        open(undefined);
        refreshLists();
        return;
      } else return;

      if (!current()) return;
      if (!row) client.setQueryData(detailKey(result.id), result);
      refreshLists();
      if (action === "toggle") return;
      reset();
      setSelectedId(result.id);
      setSaved(true);
    } catch (error) {
      if (!current()) return;
      let message = "无法确认操作结果，请检查网络和技能列表后重试。";
      if (error instanceof ApiError) {
        if (error.code === ErrorCode.CONFLICT || error.status === 409) {
          // The API shares a conflict code for stale versions and duplicate slugs.
          // Compare without replacing the editor's original version or text.
          if (
            selected &&
            action === "save" &&
            draft.slug.trim() !== selected.slug
          ) {
            try {
              const latest = await fetchSkill(api, selected.id, signal);
              message = latest.version === selected.version ? duplicate : stale;
            } catch (readError) {
              message =
                readError instanceof ApiError && readError.status === 404
                  ? stale
                  : "标识重复或版本已更改，暂时无法核对。请检查网络后重试。";
            }
            if (!current()) return;
          } else message = target ? stale : duplicate;
          if (message === duplicate) setFields({ slug: duplicate });
        } else if (error.status === 404 || error.code === ErrorCode.NOT_FOUND) {
          message = stale;
        } else if (error.status === 413) {
          message = "技能内容超过服务端请求大小限制，请缩短正文后重试。";
        } else if (error.status === 401) {
          message = signedOut;
        } else if (error.code === ErrorCode.INVALID_PARAMS) {
          message = "技能内容无效，请检查后重试。";
        }
      }
      if (row && !id && message === stale)
        message = "该技能已更改或删除，请核对刷新后的列表再操作。";
      setFailure({ action, message });
      refreshLists();
    } finally {
      pending.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  function reload() {
    reset();
    refreshLists();
    if (id) void detail.refetch();
  }

  return {
    list,
    setSearch: list.setSearch,
    select,
    selected,
    selectedId: id,
    creating,
    draft,
    dirty,
    fields,
    failure,
    saved,
    busy,
    edit,
    editTools,
    loading: !!id && detail.isFetching,
    detailError: detail.error
      ? "无法读取技能详情，请重试或选择其他技能。"
      : undefined,
    reload: () => (dirty ? setConfirmation({ kind: "reload" }) : reload()),
    stale: failure?.message === stale,
    refreshLists,
    cancel: () => select(undefined),
    save: () => persist("save"),
    toggle: (field: Toggle) =>
      selected ? persist("toggle", field) : edit(field, !draft[field]),
    requestDelete: () => {
      if (pending.current || !selected) return;
      setFailure(undefined);
      setConfirmation({ kind: "delete", skill: selected });
    },
    directoryAction(skill: SkillSummary, action: Toggle | "delete") {
      if (pending.current || id || creating || confirmation) return;
      setFailure(undefined);
      if (action === "delete") setConfirmation({ kind: "delete", skill });
      else return persist("toggle", action, skill);
    },
    confirmation,
    dismiss: () => {
      if (pending.current) return;
      setConfirmation(undefined);
      if (failure?.action === "delete") {
        if (failure.message === stale)
          setFailure({ ...failure, action: "save" });
        else setFailure(undefined);
      }
    },
    confirm: () => {
      if (confirmation?.kind === "discard") open(confirmation.target);
      if (confirmation?.kind === "delete")
        return persist("delete", undefined, confirmation.skill);
      if (confirmation?.kind === "reload") reload();
    },
  };
}
