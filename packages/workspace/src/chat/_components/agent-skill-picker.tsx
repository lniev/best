import { useInfiniteQuery } from "@tanstack/react-query";
import {
  SKILL_LIMITS,
  localAttachmentNameSchema,
  skillSearchSchema,
  type LocalSkillDetail,
  type LocalSkillSummary,
  type Skill,
  type SkillSummary,
} from "@best/contracts";
import { BookOpen, Plus, RefreshCw, Search, X } from "lucide-react";
import {
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { WorkspaceApiContext } from "../../api";
import { useExtensionSlots, useSession } from "../../session";
import { fetchSkill, fetchSkills } from "../../_lib/skill-api";
import { useLocalSkills } from "../../_hooks/use-local-skills";
import styles from "./agent-skill-picker.module.css";

type Props = {
  agentName: string;
  onAdd(item: { name: string; text: string }): boolean;
  onSelectLocal?(row: LocalSkillSummary): boolean;
  onClose(): void;
};

type Preview = Pick<Skill, "id" | "name" | "slug" | "version" | "instructions">;
type LocalPreview = LocalSkillDetail;
const limit = 32768;

export function AgentSkillPicker({
  agentName,
  onAdd,
  onClose,
  onSelectLocal,
}: Props) {
  const services = useContext(WorkspaceApiContext);
  const { auth, session } = useSession();
  const requestLogin = useExtensionSlots()?.requestLogin;
  const [owner] = useState(session);
  const ref = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, report] = useState("");
  const [preview, select] = useState<Preview>();
  const [{ search, revision }, filter] = useState({ search: "", revision: 0 });
  const [ready, setReady] = useState(0);
  const [source, setSource] = useState<"personal" | "local">(requestLogin ? "local" : "personal");
  const [localSearch, setLocalSearch] = useState("");
  const [localPreview, selectLocal] = useState<LocalPreview>();
  const [localError, reportLocal] = useState("");
  const localSkills = useLocalSkills();
  const localRef = useRef(localSkills);
  useLayoutEffect(() => {
    localRef.current = localSkills;
  });
  const localTerm = localSearch.trim().toLowerCase();
  const instance = useId();
  const term = skillSearchSchema.safeParse(search).data;
  const waiting = !!term && revision !== ready;
  const dismiss = useEffectEvent(onClose);
  const epoch = useRef(0);
  const latest = useRef({ onAdd, onClose, onSelectLocal });
  useLayoutEffect(() => {
    latest.current = { onAdd, onClose, onSelectLocal };
  }, [onAdd, onClose, onSelectLocal]);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    input.current?.focus();
    const check = () => {
      if ((!owner.user && !requestLogin) || auth?.getSnapshot() !== owner) {
        request.current?.abort();
        dismiss();
      }
    };
    const unsubscribe = auth?.subscribe(check);
    check();
    return () => {
      request.current?.abort();
      unsubscribe?.();
      dialog.close();
    };
  }, [auth, owner, requestLogin]);

  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setReady(revision), 200);
    return () => clearTimeout(timer);
  }, [revision, waiting]);

  const query = useInfiniteQuery({
    queryKey: [
      "skills",
      String(owner.user?.id),
      "agent-picker",
      instance,
      revision,
    ],
    enabled:
      !!services && source === "personal" && !!owner.user && term !== undefined && !waiting,
    initialPageParam: null as string | null,
    queryFn: ({ signal, pageParam }) => {
      if (!services || !owner.user || auth?.getSnapshot() !== owner)
        throw new Error("请先登录 Best");
      return fetchSkills(
        services.api,
        {
          enabled: true,
          search: term || undefined,
          cursor: pageParam ?? undefined,
          limit: 20,
        },
        signal,
      );
    },
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    networkMode: "always",
  });
  const rows = new Map<string, SkillSummary>();
  for (const page of query.data?.pages ?? []) {
    for (const row of page.list) if (row.enabled) rows.set(row.id, row);
  }
  const loading = waiting || query.isPending || query.isRefetching;
  const failed = query.isError && !query.isFetchNextPageError;
  const oversized = !!preview && preview.instructions.length > limit;
  const localOversized =
    !onSelectLocal &&
    !!localPreview &&
    localPreview.instructions.length > limit;
  const localRows = localSkills.skills.filter(
    (row) =>
      row.enabled !== false &&
      (!localTerm ||
        [row.name, row.slug, row.description, ...row.sources].some((value) =>
          value.toLowerCase().includes(localTerm),
        )),
  );
  function close() {
    epoch.current++;
    request.current?.abort();
    latest.current.onClose();
  }

  // An explicit choice loads the instructions. Recheck the reviewed revision
  // on attachment, keeping tool permissions and referenced files out of the draft.
  async function read(row: SkillSummary | Preview, reviewed?: Preview) {
    if (!services || !owner.user || request.current || auth?.getSnapshot() !== owner) return;
    const op = new AbortController();
    request.current = op;
    setBusy(true);
    report("");
    if (!reviewed) select(undefined);
    try {
      const skill = await fetchSkill(services.api, row.id, op.signal);
      if (op.signal.aborted || auth.getSnapshot() !== owner) return;
      const { id, version, name, slug, instructions } = skill;
      if (
        !skill.enabled ||
        id !== row.id ||
        version !== row.version ||
        slug !== row.slug ||
        name !== row.name ||
        (reviewed && instructions !== reviewed.instructions)
      ) {
        select(undefined);
        report("技能已变化或停用，请重新选择。");
        void query.refetch();
        return;
      }
      if (!reviewed) {
        select({ id, version, name, slug, instructions });
        return;
      }
      if (reviewed.instructions.length > limit) return;
      if (
        latest.current.onAdd({
          name: "skill-" + reviewed.slug + ".md",
          text: reviewed.instructions,
        })
      )
        close();
      else report("无法添加技能，请检查附件数量和内容大小。");
    } catch {
      if (!op.signal.aborted) {
        select(undefined);
        report("无法确认技能的当前版本，请检查连接后重新选择。");
        void query.refetch();
      }
    } finally {
      if (request.current === op) {
        request.current = undefined;
        if (!op.signal.aborted) setBusy(false);
      }
    }
  }

  function localMatches(row: LocalSkillDetail, reviewed: LocalPreview) {
    return (
      row.id === reviewed.id &&
      row.revision === reviewed.revision &&
      row.name === reviewed.name &&
      row.slug === reviewed.slug &&
      row.instructions === reviewed.instructions
    );
  }

  async function readLocal(row: LocalSkillSummary, reviewed?: LocalPreview) {
    if (
      source !== "local" ||
      row.enabled === false ||
      request.current ||
      auth?.getSnapshot() !== owner ||
      !localRef.current.available ||
      localRef.current.loading ||
      localRef.current.error
    )
      return;
    if (reviewed && latest.current.onSelectLocal) {
      const summary = localRef.current.skills.find(
        (item) =>
          item.id === reviewed.id &&
          item.revision === reviewed.revision &&
          item.enabled !== false,
      );
      if (summary && latest.current.onSelectLocal(summary)) close();
      else {
        selectLocal(undefined);
        reportLocal("本机技能已变化或停用，请刷新后重新选择。");
      }
      return;
    }
    const op = new AbortController();
    const token = ++epoch.current;
    const fresh = () => token === epoch.current && !op.signal.aborted;
    request.current = op;
    setBusy(true);
    reportLocal("");
    if (!reviewed) selectLocal(undefined);
    try {
      const detail = await localRef.current.read(row);
      if (!fresh() || auth.getSnapshot() !== owner) return;
      const { id, revision, name, slug, instructions } = detail;
      const current = localRef.current.skills.find(
        (item) =>
          item.enabled !== false &&
          item.id === row.id &&
          item.revision === row.revision &&
          item.name === row.name &&
          item.slug === row.slug,
      );
      if (
        id !== row.id ||
        revision !== row.revision ||
        (reviewed
          ? !localMatches(detail, reviewed)
          : name !== row.name || slug !== row.slug) ||
        !instructions.trim() ||
        !localRef.current.available ||
        localRef.current.loading ||
        localRef.current.error ||
        !current
      ) {
        selectLocal(undefined);
        reportLocal("本机技能已变化，请重新预览。");
        return;
      }
      if (!reviewed) {
        selectLocal(detail);
        return;
      }
      if (reviewed.instructions.length > limit) return;
      if (
        latest.current.onAdd({
          name: localAttachmentNameSchema.safeParse(
            "skill-" + reviewed.slug + ".md",
          ).success
            ? "skill-" + reviewed.slug + ".md"
            : "skill-local.md",
          text: reviewed.instructions,
        })
      )
        close();
      else reportLocal("无法添加技能，请检查附件数量和内容大小。");
    } catch {
      if (fresh()) {
        selectLocal(undefined);
        reportLocal("无法读取本机技能，请重试。");
      }
    } finally {
      if (request.current === op) request.current = undefined;
      if (fresh()) setBusy(false);
    }
  }

  function reloadLocal() {
    epoch.current++;
    request.current?.abort();
    request.current = undefined;
    setBusy(false);
    selectLocal(undefined);
    reportLocal("");
    localRef.current.reload();
  }

  function changeSource(next: "personal" | "local") {
    if (next === "personal" && requestLogin) {
      close();
      requestLogin();
      return;
    }
    if (next === source) return;
    epoch.current++;
    request.current?.abort();
    request.current = undefined;
    select(undefined);
    selectLocal(undefined);
    report("");
    reportLocal("");
    setBusy(false);
    setSource(next);
  }

  return (
    <dialog
      className={styles.dialog}
      ref={ref}
      aria-label={source === "local" ? "本机技能" : "个人技能"}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header>
        <BookOpen size={17} aria-hidden />
        <h2>
          {localSkills.available
            ? "选择技能"
            : source === "local"
              ? "本机技能"
              : "个人技能"}
        </h2>
        {localSkills.available && (
          <div className={styles.sources} role="group" aria-label="技能来源">
            <button
              type="button"
              aria-pressed={source === "personal"}
              onClick={() => changeSource("personal")}
            >
              个人技能
            </button>
            <button
              type="button"
              aria-pressed={source === "local"}
              onClick={() => changeSource("local")}
            >
              本机技能
            </button>
            {source === "local" && (
              <button
                type="button"
                disabled={localSkills.loading}
                onClick={() => reloadLocal()}
              >
                <RefreshCw size={14} aria-hidden />
                刷新
              </button>
            )}
          </div>
        )}
        <button type="button" aria-label="关闭技能选择" onClick={close}>
          <X size={16} aria-hidden />
        </button>
      </header>
      <div className={styles.content}>
        {source === "local" ? (
          <section className={styles.catalog} aria-label="已发现的本机技能">
            <label>
              <Search size={15} aria-hidden />
              <input
                aria-label="搜索本机技能"
                placeholder="搜索本机技能名称、标识或描述"
                autoComplete="off"
                value={localSearch}
                disabled={busy}
                onChange={(event) => {
                  setLocalSearch(event.target.value);
                  selectLocal(undefined);
                  reportLocal("");
                }}
                onKeyDown={(event) => {
                  if (
                    event.key !== "Enter" ||
                    event.nativeEvent.isComposing ||
                    event.keyCode === 229
                  )
                    return;
                  event.preventDefault();
                  const first = localRows[0];
                  if (
                    first &&
                    !busy &&
                    !localSkills.loading &&
                    !localSkills.error &&
                    !event.repeat
                  )
                    void readLocal(first);
                }}
              />
            </label>
            <div
              className={styles.list}
              aria-busy={busy || localSkills.loading}
            >
              {localSkills.warnings.length > 0 && (
                <p role="status">
                  本机技能扫描提示 {localSkills.warnings.join("、")}
                </p>
              )}
              {localSkills.loading ? (
                <p role="status">正在加载本机技能…</p>
              ) : localSkills.error ? (
                <button type="button" onClick={() => reloadLocal()}>
                  加载失败，点击重试
                </button>
              ) : !localRows.length ? (
                <p role="status">
                  {localTerm ? "没有找到匹配的本机技能。" : "暂无本机技能。"}
                </p>
              ) : (
                localRows.map((row) => (
                  <button
                    key={row.id}
                    type="button"
                    aria-label={"预览本机技能 " + row.name}
                    aria-pressed={
                      row.id === localPreview?.id &&
                      row.revision === localPreview?.revision
                    }
                    disabled={busy || localSkills.loading}
                    onClick={() => void readLocal(row)}
                  >
                    <bdi>{row.name}</bdi>
                    <small>
                      /{row.slug}
                      {row.sources.length ? " · " + row.sources.join("、") : ""}
                    </small>
                  </button>
                ))
              )}
              {localSkills.truncated && !localSkills.loading && (
                <p role="status">本机技能过多，仅显示部分结果。</p>
              )}
            </div>
          </section>
        ) : (
          <section className={styles.catalog} aria-label="已启用的个人技能">
            <label>
              <Search size={15} aria-hidden />
              <input
                ref={input}
                aria-label="搜索个人技能"
                placeholder="搜索技能名称、标识或描述"
                autoComplete="off"
                maxLength={SKILL_LIMITS.search}
                value={search}
                disabled={busy}
                onChange={(event) => {
                  filter({
                    search: event.target.value,
                    revision: revision + 1,
                  });
                  select(undefined);
                  report("");
                }}
                onKeyDown={(event) => {
                  if (
                    event.key !== "Enter" ||
                    event.nativeEvent.isComposing ||
                    event.keyCode === 229
                  )
                    return;
                  event.preventDefault();
                  const first = rows.values().next().value;
                  if (first && !loading && !failed && !event.repeat)
                    void read(first);
                }}
              />
            </label>
            <div className={styles.list} aria-busy={loading}>
              {term === undefined ? (
                <p role="alert">请检查搜索关键词。</p>
              ) : loading ? (
                <p role="status">正在加载技能…</p>
              ) : failed ? (
                <button type="button" onClick={() => void query.refetch()}>
                  加载失败，点击重试
                </button>
              ) : !rows.size ? (
                <p role="status">
                  {term ? "没有找到匹配的技能。" : "暂无已启用的个人技能。"}
                </p>
              ) : (
                Array.from(rows.values(), (row) => (
                  <button
                    key={row.id}
                    type="button"
                    aria-label={"预览技能 " + row.name}
                    aria-pressed={row.id === preview?.id}
                    disabled={busy}
                    onClick={() => void read(row)}
                  >
                    <bdi>{row.name}</bdi>
                    <small>
                      /{row.slug} · v{row.version}
                    </small>
                  </button>
                ))
              )}
              {query.hasNextPage && !failed && (
                <button
                  type="button"
                  disabled={query.isFetching || busy}
                  onClick={() => void query.fetchNextPage()}
                >
                  {query.isFetchingNextPage
                    ? "正在加载…"
                    : query.isFetchNextPageError
                      ? "重试加载下一页"
                      : "加载更多技能"}
                </button>
              )}
            </div>
          </section>
        )}
        <section className={styles.preview} aria-label="预览" aria-busy={busy}>
          {source === "local" ? (
            localPreview ? (
              <>
                <h3>
                  <bdi>{localPreview.name}</bdi> · /{localPreview.slug}
                </h3>
                {localPreview.sources.length > 0 && (
                  <p className={styles.sourcesLine}>
                    来源：{localPreview.sources.join("、")}
                  </p>
                )}
                <pre tabIndex={0} aria-label="技能指令预览">
                  {localPreview.instructions}
                </pre>
              </>
            ) : (
              <p role="status">
                {busy
                  ? "正在读取指令…"
                  : "选择一项本机技能，预览本次将附加的指令。"}
              </p>
            )
          ) : preview ? (
            <>
              <h3>
                <bdi>{preview.name}</bdi> · v{preview.version}
              </h3>
              <pre tabIndex={0} aria-label="技能指令预览">
                {preview.instructions}
              </pre>
            </>
          ) : (
            <p role="status">
              {busy ? "正在读取指令…" : "选择一项技能，预览本次将附加的指令。"}
            </p>
          )}
        </section>
      </div>
      <footer>
        <p>
          {source === "local" && onSelectLocal ? (
            <>
              发送时会核对技能版本，并将指令交给 <bdi>{agentName}</bdi>
              。不会授予工具权限。
            </>
          ) : (
            <>
              发送时仅将这版指令作为文本附件交给 <bdi>{agentName}</bdi>
              。不会授予工具权限，也不附带关联文件或其他数据。
            </>
          )}
        </p>
        {(source === "local"
          ? localError || localOversized
          : error || oversized) && (
          <p className={styles.error} role="alert">
            {source === "local"
              ? localError ||
                "指令超过 32768 个字符，请先在技能管理中精简内容。"
              : error || "指令超过 32768 个字符，请先在技能管理中精简内容。"}
          </p>
        )}
        <div>
          <button type="button" onClick={close}>
            取消
          </button>
          <button
            type="button"
            disabled={
              source === "local"
                ? busy ||
                  !localPreview ||
                  localOversized ||
                  !localSkills.available ||
                  localSkills.loading ||
                  !!localSkills.error
                : busy || !preview || oversized
            }
            className={styles.primary}
            onClick={() =>
              source === "local"
                ? localPreview && void readLocal(localPreview, localPreview)
                : preview && void read(preview, preview)
            }
          >
            <Plus size={15} aria-hidden />
            {busy && (source === "local" ? localPreview : preview)
              ? "正在核对…"
              : "加入对话"}
          </button>
        </div>
      </footer>
    </dialog>
  );
}
