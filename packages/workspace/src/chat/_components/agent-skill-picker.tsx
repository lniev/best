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
import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { BookOpen, Plus, RefreshCw } from "lucide-react";
import {
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { WorkspaceApiContext } from "../../api";
import { useExtensionSlots, useSession } from "../../session";
import { fetchSkill, fetchSkills } from "../../_lib/skill-api";
import { useLocalSkills } from "../../_hooks/use-local-skills";
import { ManagementFilters } from "../../_components/management";
import { SkillOption, SkillSearch } from "./skill-picker";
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
        throw new Error("请先登录 Everon");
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

  const local = source === "local";
  const current = local ? localPreview : preview;
  const issue = local ? localError : error;
  const tooLarge = local ? localOversized : oversized;
  const syncing = local && (!localSkills.available || localSkills.loading || !!localSkills.error);
  const label = local ? "本机技能" : "个人技能";
  const add = () => {
    if (local && localPreview) void readLocal(localPreview, localPreview);
    if (!local && preview) void read(preview, preview);
  };

  return (
    <Dialog
      className={styles.dialog}
      size="lg"
      title={<><BookOpen aria-hidden />{localSkills.available ? "选择技能" : label}</>}
      closeLabel="关闭技能选择"
      initialFocus={input}
      onClose={close}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && (event.nativeEvent.isComposing || event.keyCode === 229))
          event.preventDefault();
      }}
      footer={
        <>
          <div className={styles.footerText}>
            <p>
              {local && onSelectLocal
                ? <>发送时会核对技能版本，并将指令交给 <bdi>{agentName}</bdi>。不会授予工具权限。</>
                : <>发送时仅将这版指令作为文本附件交给 <bdi>{agentName}</bdi>。不会授予工具权限，也不附带关联文件或其他数据。</>}
            </p>
            {(issue || tooLarge) && (
              <p role="alert">{issue || "指令超过 32768 个字符，请先在技能管理中精简内容。"}</p>
            )}
          </div>
          <Button type="button" variant="outline" onClick={close}>取消</Button>
          <Button type="button" disabled={busy || !current || tooLarge || syncing} onClick={add}>
            <Plus aria-hidden />
            {busy && current ? "正在核对…" : "加入对话"}
          </Button>
        </>
      }
    >
      {localSkills.available && (
        <div className={styles.sources}>
          <ManagementFilters
            label="技能来源"
            value={source}
            options={[
              { value: "personal", label: "个人技能" },
              { value: "local", label: "本机技能" },
            ]}
            onChange={changeSource}
          />
          {local && (
            <IconButton type="button" disabled={localSkills.loading} onClick={reloadLocal}
              aria-label="刷新本机技能" title="刷新本机技能">
              <RefreshCw aria-hidden />
            </IconButton>
          )}
        </div>
      )}
      <div className={styles.content}>
        {local ? (
          <Catalog
            key="local"
            input={input}
            local
            busy={busy}
            loading={localSkills.loading}
            failed={!!localSkills.error}
            rows={localRows}
            picked={row => row.id === localPreview?.id && row.revision === localPreview?.revision}
            choose={row => void readLocal(row)}
            retry={reloadLocal}
            value={localSearch}
            onChange={next => {
              setLocalSearch(next);
              selectLocal(undefined);
              reportLocal("");
            }}
            warnings={localSkills.warnings.length > 0 && (
              <p role="status">本机技能扫描提示 {localSkills.warnings.join("、")}</p>
            )}
          >
            {localSkills.truncated && !localSkills.loading && (
              <p role="status">本机技能过多，仅显示部分结果。</p>
            )}
          </Catalog>
        ) : (
          <Catalog
            key="personal"
            input={input}
            busy={busy}
            loading={loading}
            failed={failed}
            invalid={term === undefined}
            rows={Array.from(rows.values())}
            picked={row => row.id === preview?.id && row.version === preview.version}
            choose={row => void read(row)}
            retry={() => void query.refetch()}
            value={search}
            onChange={next => {
              filter({ search: next, revision: revision + 1 });
              select(undefined);
              report("");
            }}
          >
            {query.hasNextPage && !failed && (
              <Button type="button" variant="ghost" disabled={query.isFetching || busy}
                onClick={() => void query.fetchNextPage()}>
                {query.isFetchingNextPage ? "正在加载…" : query.isFetchNextPageError ? "重试加载下一页" : "加载更多技能"}
              </Button>
            )}
          </Catalog>
        )}
        <section key={current?.id} className={styles.preview} aria-label="预览" aria-busy={busy}>
          {current ? (
            <>
              <h3>
                <bdi>{current.name}</bdi> · {"version" in current ? "v" + current.version : "/" + current.slug}
              </h3>
              {"sources" in current && current.sources.length > 0 && (
                <p className={styles.sourcesLine}>来源：{current.sources.join("、")}</p>
              )}
              <pre tabIndex={0} aria-label="技能指令预览">{current.instructions}</pre>
            </>
          ) : (
            <p role="status">
              {busy ? "正在读取指令…" : "选择一项" + label + "，预览本次将附加的指令。"}
            </p>
          )}
        </section>
      </div>
    </Dialog>
  );
}

function Catalog<T extends SkillSummary | LocalSkillSummary>({
  input, local, busy, loading, failed, invalid, rows, picked, choose, retry,
  value, onChange, warnings, children,
}: {
  input: RefObject<HTMLInputElement | null>;
  local?: boolean;
  busy: boolean;
  loading: boolean;
  failed: boolean;
  invalid?: boolean;
  rows: T[];
  picked(row: T): boolean;
  choose(row: T): void;
  retry(): void;
  value: string;
  onChange(value: string): void;
  warnings?: ReactNode;
  children?: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const blocked = busy || loading || failed || invalid;
  const name = local ? "本机技能" : "个人技能";
  function focus(index: number) {
    if (blocked) return;
    if (index < 0) input.current?.focus();
    else list.current?.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")[index]?.focus();
  }
  return (
    <section className={styles.catalog} aria-label={local ? "已发现的本机技能" : "已启用的个人技能"}>
      <SkillSearch
        ref={input}
        aria-label={"搜索" + name}
        aria-invalid={invalid || undefined}
        placeholder="搜索技能名称、标识或描述"
        maxLength={local ? undefined : SKILL_LIMITS.search}
        value={value}
        readOnly={busy}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Enter") {
            event.preventDefault();
            if (!event.repeat && !blocked && rows[0]) choose(rows[0]);
          } else if (rows.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            focus(event.key === "ArrowDown" ? 0 : rows.length - 1);
          }
        }}
      />
      <div className={styles.list} ref={list} aria-busy={busy || loading}>
        {warnings}
        {invalid ? (
          <p role="alert">请检查搜索关键词。</p>
        ) : loading ? (
          <p role="status">正在加载{name}…</p>
        ) : failed ? (
          <Button type="button" variant="outline" onClick={retry}>加载失败，点击重试</Button>
        ) : !rows.length ? (
          <p role="status">{value.trim() ? "没有找到匹配的" + name + "。" : local ? "暂无本机技能。" : "暂无已启用的个人技能。"}</p>
        ) : rows.map((row, index) => (
          <SkillOption key={row.id} item={row}
            meta={"sources" in row ? row.sources.join("、") : "v" + row.version}
            aria-label={(local ? "预览本机技能 " : "预览技能 ") + row.name}
            aria-pressed={picked(row)}
            disabled={busy} focusableWhenDisabled
            onClick={() => choose(row)}
            onKeyDown={event => {
              if (event.key === "Enter" && event.repeat) event.preventDefault();
              if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                event.preventDefault();
                focus(event.key === "ArrowUp" ? index - 1 : (index + 1) % rows.length);
              }
            }}
          />
        ))}
        {children}
      </div>
    </section>
  );
}
