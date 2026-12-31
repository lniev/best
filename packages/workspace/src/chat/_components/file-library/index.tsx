import type { CloudAttachment, CloudFile } from "@best/contracts";
import type { ListCloudFilesParams } from "@best/api-client/generated";
import { Download, FileText, Plus, RefreshCw, Trash2 } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import {
  ManagementFilters,
  ManagementNotice,
  ManagementRow,
  ManagementSearch,
  ManagementSelect,
} from "../../../_components/management";
import { fileIcon } from "./file-kind";
import { useWorkspaceApi } from "../../../api";
import { attachmentIssue, MAX_ITEMS } from "../cloud-context/attachments";
import {
  libraryAttachmentId,
  markLibraryAttachment,
} from "../../_lib/library-attachments";
import styles from "./file-library.module.css";
import { FilePreview } from "./file-preview";
import {
  FRIENDLY_ERROR,
  LIBRARY_REMOVED,
  formatBytes,
  formatTime,
  kindLabel,
  matchesFile,
  saveLibraryFile,
  type AuthOwner,
} from "./api";

type Props = {
  onClose: () => void;
  onAttach?: (files: CloudAttachment[]) => void;
  existing?: CloudAttachment[];
  conversationId?: string;
};

type OriginFilter = "all" | NonNullable<CloudFile["origin"]>;

const SEARCH_DELAY = 250;
const BASE = () => ({ baseUrl: window.location.origin });

type Busy = "delete" | "attach" | { download: string } | null;
type Preview = {
  file: CloudFile;
  attachment?: CloudAttachment;
  loading: boolean;
  failed: boolean;
};

export function FileLibrary(props: Props) {
  // Switching conversations also invalidates a pending batch of attachments.
  return <CloudLibrary key={props.conversationId} {...props} />;
}

function CloudLibrary({
  onClose,
  onAttach,
  existing = [],
  conversationId,
}: Props) {
  const { api, auth } = useWorkspaceApi();
  const [owner] = useState<AuthOwner>(() => auth.getSnapshot());
  const searchRef = useRef<HTMLInputElement>(null);

  const [files, setFiles] = useState<CloudFile[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [usage, setUsage] = useState<{
    usedBytes: number;
    quotaBytes: number;
  } | null>(null);
  const [search, setSearch] = useState("");
  const [origin, setOrigin] = useState<OriginFilter>("all");
  const [scope, setScope] = useState<"all" | "conversation">("all");
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [selected, setSelected] = useState<CloudFile[]>([]);
  const [rowNotice, setRowNotice] = useState<{
    id: string;
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [notice, setNotice] = useState("");
  const [reload, setReload] = useState(0);
  const max = Math.max(0, MAX_ITEMS - existing.length);
  const existingIds = new Set(
    existing
      .map(libraryAttachmentId)
      .filter((id): id is string => id !== undefined),
  );
  const conversationScope = Boolean(conversationId) && scope === "conversation";

  const listRef = useRef<AbortController | null>(null);
  const previewRef = useRef<AbortController | null>(null);
  const downloadRef = useRef<AbortController | null>(null);
  const attachRef = useRef<AbortController | null>(null);
  const deleteRef = useRef<AbortController | null>(null);
  const alive = useRef(true);
  const latest = useRef({ onClose, onAttach, existing });
  useLayoutEffect(() => {
    latest.current = { onClose, onAttach, existing };
  }, [onClose, onAttach, existing]);

  const authorized = useCallback(() => {
    const current = auth.getSnapshot().user;
    return current !== null && owner.user !== null && current === owner.user;
  }, [auth, owner]);

  const dismiss = useCallback(() => {
    if (!alive.current) return;
    alive.current = false;
    listRef.current?.abort();
    previewRef.current?.abort();
    downloadRef.current?.abort();
    attachRef.current?.abort();
    deleteRef.current?.abort();
    latest.current.onClose();
  }, []);

  useLayoutEffect(() => {
    alive.current = true;
    const check = () => {
      if (!authorized()) dismiss();
    };
    const unsubscribe = auth.subscribe(check);
    check();
    return () => {
      alive.current = false;
      unsubscribe();
      listRef.current?.abort();
      previewRef.current?.abort();
      downloadRef.current?.abort();
      attachRef.current?.abort();
      deleteRef.current?.abort();
    };
  }, [auth, authorized, dismiss]);

  const term = search.trim();
  const scopedConversationId = conversationScope ? conversationId : undefined;

  const query = useCallback((cursor?: string): ListCloudFilesParams => {
    const params: ListCloudFilesParams = {};
    if (term) params.q = term;
    if (cursor) params.cursor = cursor;
    if (scopedConversationId) params.conversationId = scopedConversationId;
    if (origin !== "all") params.origin = origin;
    return params;
  }, [scopedConversationId, term, origin]);

  function resetList() {
    listRef.current?.abort();
    listRef.current = null;
    previewRef.current?.abort();
    previewRef.current = null;
    setLoading(true);
    setLoadingMore(false);
    setFailed(false);
    setPreview(undefined);
    setFiles([]);
    setCursor(null);
    setRowNotice(null);
    setNotice("");
  }

  useEffect(() => {
    let controller: AbortController | null = null;
    const timer = setTimeout(
      () => {
        listRef.current?.abort();
        listRef.current = null;
        if (!authorized()) return;
        controller = new AbortController();
        listRef.current = controller;
        setLoading(true);
        const options = { ...BASE(), signal: controller.signal };
        api
          .listCloudFiles(query(), options)
          .then((page) => {
            if (controller?.signal.aborted || !alive.current || !authorized())
              return;
            setFiles(page.list);
            setCursor(page.nextCursor);
            setUsage({
              usedBytes: page.usedBytes,
              quotaBytes: page.quotaBytes,
            });
            setLoading(false);
          })
          .catch(() => {
            if (controller?.signal.aborted || !alive.current) return;
            setLoading(false);
            setFailed(true);
          });
      },
      term ? SEARCH_DELAY : 0,
    );
    return () => {
      clearTimeout(timer);
      controller?.abort();
    };
  }, [api, term, origin, reload, authorized, query]);

  async function loadMore() {
    if (
      busy ||
      loadingMore ||
      deleteRef.current ||
      !cursor ||
      !alive.current ||
      !authorized()
    )
      return;
    const controller = new AbortController();
    listRef.current = controller;
    const currentCursor = cursor;
    setLoadingMore(true);
    try {
      const options = { ...BASE(), signal: controller.signal };
      const page = await api.listCloudFiles(query(currentCursor), options);
      if (controller.signal.aborted || !alive.current || !authorized()) return;
      setFiles((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [
          ...prev,
          ...page.list.filter((item) => !seen.has(item.id)),
        ];
      });
      setCursor(page.nextCursor);
      setUsage({ usedBytes: page.usedBytes, quotaBytes: page.quotaBytes });
    } catch {
      if (!controller.signal.aborted && alive.current && authorized())
        setNotice(FRIENDLY_ERROR);
    } finally {
      if (listRef.current === controller) {
        listRef.current = null;
        setLoadingMore(false);
      }
    }
  }

  function openPreview(file: CloudFile) {
    previewRef.current?.abort();
    previewRef.current = null;
    if (busy || !authorized() || !alive.current) return;
    const controller = new AbortController();
    previewRef.current = controller;
    setPreview({ file, loading: true, failed: false });
    const options = { ...BASE(), signal: controller.signal };
    api
      .getCloudFile(file.id, options)
      .then((attachment) => {
        if (controller.signal.aborted || !alive.current || !authorized())
          return;
        if (!matchesFile(file, attachment)) {
          setPreview({ file, loading: false, failed: true });
          return;
        }
        setPreview({ file, attachment, loading: false, failed: false });
      })
      .catch(() => {
        if (controller.signal.aborted || !alive.current) return;
        setPreview({ file, loading: false, failed: true });
      })
      .finally(() => {
        if (previewRef.current === controller) previewRef.current = null;
      });
  }

  function backToList() {
    if (busy) return;
    previewRef.current?.abort();
    previewRef.current = null;
    setPreview(undefined);
  }

  async function download(file: CloudFile) {
    if (busy || downloadRef.current || !authorized()) return;
    const controller = new AbortController();
    downloadRef.current = controller;
    setBusy({ download: file.id });
    setNotice("");
    setRowNotice(null);
    try {
      const saved = await saveLibraryFile(
        file,
        api,
        controller.signal,
        () => alive.current && authorized(),
      );
      if (saved) return;
      if (controller.signal.aborted || !alive.current || !authorized()) return;
      setNotice("下载已取消或未能保存。");
    } catch (error) {
      if (
        alive.current &&
        authorized() &&
        !(error instanceof DOMException && error.name === "AbortError")
      )
        setNotice(FRIENDLY_ERROR);
    } finally {
      if (downloadRef.current === controller) {
        downloadRef.current = null;
        setBusy(null);
      }
    }
  }

  async function remove(file: CloudFile) {
    if (busy || loadingMore || deleteRef.current || !authorized()) return;
    const controller = new AbortController();
    deleteRef.current = controller;
    setBusy("delete");
    setNotice("");
    setRowNotice(null);
    try {
      const result = await api.deleteCloudFile(file.id, {
        ...BASE(),
        signal: controller.signal,
        replay: false,
      });
      if (controller.signal.aborted || !alive.current || !authorized()) return;
      if (!result.deleted) {
        setRowNotice({ id: file.id, text: "未能删除，文件可能仍在使用中。" });
        return;
      }
      setFiles((prev) => prev.filter((item) => item.id !== file.id));
      setSelected((prev) => prev.filter((item) => item.id !== file.id));
      setUsage((prev) =>
        prev
          ? {
              usedBytes: Math.max(0, prev.usedBytes - file.sizeBytes),
              quotaBytes: prev.quotaBytes,
            }
          : prev,
      );
      if (preview?.file.id === file.id) setPreview(undefined);
      window.dispatchEvent(
        new CustomEvent(LIBRARY_REMOVED, { detail: file.id }),
      );
    } catch {
      if (!alive.current || !authorized() || controller.signal.aborted) return;
      setRowNotice({ id: file.id, text: "删除失败，文件可能正在使用中。" });
    } finally {
      if (deleteRef.current === controller) {
        deleteRef.current = null;
        setBusy(null);
      }
    }
  }

  async function attach() {
    if (!latest.current.onAttach || attachRef.current || busy || !authorized())
      return;
    if (selected.length > max) {
      setNotice("所选文件过多，请减少选择。");
      return;
    }
    if (!selected.length) return;
    const metas = selected;
    const controller = new AbortController();
    attachRef.current = controller;
    setBusy("attach");
    setNotice("");
    try {
      const loaded: CloudAttachment[] = [];
      for (const file of metas) {
        if (controller.signal.aborted || !alive.current || !authorized())
          return;
        const attachment = await api.getCloudFile(file.id, {
          ...BASE(),
          signal: controller.signal,
        });
        if (controller.signal.aborted || !alive.current || !authorized())
          return;
        if (!matchesFile(file, attachment)) {
          setNotice("文件内容与列表不一致，未添加。");
          return;
        }
        loaded.push(markLibraryAttachment(attachment, file.id));
        const issue = attachmentIssue([...existing, ...loaded], true);
        if (issue) {
          setNotice(issue);
          return;
        }
      }
      const { onAttach: deliver, existing: current } = latest.current;
      if (!deliver) return;
      const ids = new Set(current.map(libraryAttachmentId));
      if (metas.some(file => ids.has(file.id))) {
        setNotice("草稿已有所选文件，请清空选择后重选。");
        return;
      }
      const issue = attachmentIssue([...current, ...loaded], true);
      if (issue) {
        setNotice(issue);
        return;
      }
      deliver(loaded);
      dismiss();
    } catch {
      if (!alive.current || controller.signal.aborted) return;
      setNotice(FRIENDLY_ERROR);
    } finally {
      if (attachRef.current === controller) {
        attachRef.current = null;
        setBusy(null);
      }
    }
  }

  return (
    <Dialog
      title="文件库"
      closeLabel="关闭文件库"
      size="lg"
      className={styles.dialog}
      headerActions={
        <span className={styles.quota}>
          {usage
            ? `已用 ${formatBytes(usage.usedBytes)} / ${formatBytes(usage.quotaBytes)}`
            : failed ? "容量不可用" : "容量读取中…"}
        </span>
      }
      initialFocus={searchRef}
      dismissOnBackdrop
      onClose={dismiss}
    >
      <LibraryPanel
        files={files}
        searchRef={searchRef}
        search={search}
        origin={origin}
        scope={conversationId ? scope : undefined}
        onSearch={value => {
          if (value.trim() !== term) resetList();
          setSearch(value);
        }}
        onOrigin={value => {
          if (value !== origin) resetList();
          setOrigin(value);
        }}
        onScope={value => {
          if (value !== scope) resetList();
          setScope(value);
        }}
        onClose={dismiss}
        state={loading ? "loading" : failed ? "error" : "ready"}
        retry={() => {
          resetList();
          setReload(value => value + 1);
        }}
        loadingMore={loadingMore}
        loadMore={cursor ? loadMore : undefined}
        busy={busy}
        notice={notice}
        rowNotice={rowNotice}
        preview={preview}
        onPreview={openPreview}
        onBack={backToList}
        onDownload={download}
        onRemove={remove}
        selection={onAttach && { selected, setSelected, existingIds, max, attach }}
      />
    </Dialog>
  );
}

// A supplied collection can be browsed without an account, a fetch, or a
// download bridge. Only actions explicitly passed by its owner are exposed.
export function FileLibraryView({ files, read, onAttach, onRemove }: {
  files: readonly CloudFile[];
  read(file: CloudFile): CloudAttachment;
  onAttach?(files: CloudAttachment[]): void;
  onRemove?(file: CloudFile): void;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState("");
  const [origin, setOrigin] = useState<OriginFilter>("all");
  const [preview, setPreview] = useState<Preview>();
  const [selected, setSelected] = useState<CloudFile[]>([]);
  const current = selected.filter(item => files.some(file => file.id === item.id));
  const term = search.trim().toLowerCase();
  return (
    <LibraryPanel
      files={files.filter(file => file.name.toLowerCase().includes(term) &&
        (origin === "all" || (file.origin ?? "uploaded") === origin))}
      searchRef={searchRef}
      search={search}
      onSearch={setSearch}
      origin={origin}
      onOrigin={setOrigin}
      preview={preview && files.some(file => file.id === preview.file.id) ? preview : undefined}
      onPreview={file => setPreview({ file, attachment: read(file), loading: false, failed: false })}
      onBack={() => setPreview(undefined)}
      onRemove={onRemove}
      selection={onAttach && {
        selected: current, setSelected, max: MAX_ITEMS,
        attach() {
          onAttach(current.map(read));
          setSelected([]);
        },
      }}
    />
  );
}

type Scope = "all" | "conversation";
type PanelProps = {
  files: readonly CloudFile[];
  searchRef: RefObject<HTMLInputElement | null>;
  search: string;
  onSearch(value: string): void;
  origin: OriginFilter;
  onOrigin(value: OriginFilter): void;
  scope?: Scope;
  onScope?(value: Scope): void;
  onClose?(): void;
  state?: "loading" | "error" | "ready";
  busy?: Busy;
  loadingMore?: boolean;
  loadMore?(): void;
  retry?(): void;
  notice?: string;
  rowNotice?: { id: string; text: string } | null;
  preview?: Preview;
  onPreview(file: CloudFile): void;
  onBack(): void;
  onDownload?(file: CloudFile): void;
  onRemove?(file: CloudFile): Promise<void> | void;
  selection?: {
    selected: CloudFile[];
    setSelected(next: CloudFile[]): void;
    existingIds?: ReadonlySet<string>;
    max: number;
    attach(): void;
  };
};

function LibraryPanel({
  files, searchRef, search, onSearch, origin, onOrigin, scope, onScope, onClose,
  state = "ready", busy = null, loadingMore, loadMore, retry, notice, rowNotice,
  preview, onPreview, onBack, onDownload, onRemove, selection,
}: PanelProps) {
  const [confirm, setConfirm] = useState<CloudFile>();
  const cancel = useRef<HTMLButtonElement>(null);
  const afterDelete = useRef<HTMLElement | null>(null);
  const previous = useRef<HTMLButtonElement | null>(null);
  const locked = busy !== null;
  const { selected = [], max = 0 } = selection ?? {};

  useLayoutEffect(() => {
    // The confirmation may close in the same commit that re-enables search.
    // Restore focus after the input is enabled, including failed deletions.
    if (!confirm && !locked && afterDelete.current) {
      const target = afterDelete.current.isConnected ? afterDelete.current : searchRef.current;
      target?.focus({ preventScroll: true });
      afterDelete.current = null;
    }
    if (!preview && previous.current) {
      const target = previous.current.isConnected ? previous.current : searchRef.current;
      target?.focus({ preventScroll: true });
      previous.current = null;
    }
  }, [preview, searchRef, confirm, locked]);

  return (
    <div className={styles.library} data-file-library="">
      <div className={styles.collection} hidden={!!preview}>
        <div className={styles.toolbar}>
          {scope && onScope && (
            <ManagementFilters
              label="文件范围"
              options={[{ value: "all", label: "全部文件" }, { value: "conversation", label: "当前对话" }]}
              value={scope}
              onChange={onScope}
              disabled={locked}
            />
          )}
          <div className={styles.search} onKeyDown={event => {
            // The library can be mounted inside a chat form. Search never sends a draft.
            if (event.target === searchRef.current && event.key === "Enter" &&
                !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}>
            <ManagementSearch inputRef={searchRef} label="搜索文件名" placeholder="搜索文件名…"
              maxLength={255} disabled={locked} value={search} onChange={onSearch} onEscape={onClose} />
            <ManagementSelect aria-label="按来源筛选" value={origin} disabled={locked}
              onChange={event => onOrigin(event.currentTarget.value as OriginFilter)}>
              <option value="all">全部来源</option>
              <option value="uploaded">上传</option>
              <option value="generated">生成</option>
            </ManagementSelect>
          </div>
        </div>
        {selection && max === 0 && <ManagementNotice>已达到附件数量上限，移除已有附件后可继续选择。</ManagementNotice>}
        <section className={styles.rows} aria-label="文件列表" aria-busy={state === "loading" || loadingMore || undefined}>
          {state === "loading" ? (
            <p className={styles.status} role="status">正在加载文件…</p>
          ) : state === "error" ? (
            <ManagementNotice tone="warning" actions={
              <Button type="button" variant="outline" onClick={retry} disabled={locked}>
                <RefreshCw aria-hidden />重试
              </Button>
            }>无法加载文件列表。</ManagementNotice>
          ) : !files.length ? (
            <div className={styles.status} role="status">
              <FileText aria-hidden />
              {search.trim() || origin !== "all" ? "没有匹配的文件。" : scope === "conversation"
                ? "这个对话还没有上传或生成的文件。" : "还没有上传或生成的文件。"}
            </div>
          ) : (
            <ul className={styles.list}>
              {files.map(file => {
                const attached = selection?.existingIds?.has(file.id);
                const checked = attached || selected.some(item => item.id === file.id);
                const Icon = fileIcon(file.name, file.kind);
                const originLabel = file.origin === "generated" ? "生成" : "上传";
                const meta = [originLabel, kindLabel(file.kind), formatBytes(file.sizeBytes)].join(" · ");
                const lastUsed = formatTime(file.lastUsedAt);
                const downloading = !!busy && typeof busy === "object" && busy.download === file.id;
                return (
                  <li key={file.id} className={styles.row} data-selected={checked || undefined}>
                    {selection && (
                      <input type="checkbox" checked={checked}
                        disabled={locked || attached || (!checked && selected.length >= max)}
                        aria-label={attached ? `已在当前草稿中 ${file.name}` : `选择 ${file.name}`}
                        title={attached ? "已在当前草稿中" : undefined}
                        onChange={() => selection.setSelected(checked
                          ? selected.filter(item => item.id !== file.id) : [...selected, file])} />
                    )}
                    <ManagementRow
                      className={styles.file}
                      icon={<Icon aria-hidden />}
                      title={<span className={styles.name}>{file.name}</span>}
                      description={
                        <span className={styles.meta} title={meta + " · " + lastUsed}>
                          {meta}<time dateTime={file.lastUsedAt}> · {lastUsed}</time>
                        </span>
                      }
                      trigger={{
                        "aria-label": `预览 ${file.name}`, title: file.name, disabled: locked,
                        onClick: event => {
                          previous.current = event.currentTarget;
                          onPreview(file);
                        },
                      }}
                      actions={
                        <>
                          {onDownload && (
                            <IconButton type="button" title="下载" aria-label={`下载 ${file.name}`}
                              loading={downloading} disabled={locked} onClick={() => onDownload(file)}>
                              <Download aria-hidden />
                            </IconButton>
                          )}
                          {onRemove && (
                            <IconButton type="button" title="删除" aria-label={`删除 ${file.name}`}
                              disabled={locked || loadingMore} onClick={event => {
                                afterDelete.current = event.currentTarget;
                                setConfirm(file);
                              }}>
                              <Trash2 aria-hidden />
                            </IconButton>
                          )}
                        </>
                      }
                    >
                      {rowNotice?.id === file.id && <p className={styles.error} role="alert">{rowNotice.text}</p>}
                    </ManagementRow>
                  </li>
                );
              })}
            </ul>
          )}
          {state === "ready" && loadMore && (
            <div className={styles.more}>
              <Button type="button" variant="ghost" onClick={loadMore} loading={!!loadingMore} disabled={locked}>
                {loadingMore ? "加载中…" : "加载更多"}
              </Button>
            </div>
          )}
        </section>
      </div>

      {preview && (
        <FilePreview {...preview} disabled={locked} onBack={onBack} onRetry={() => onPreview(preview.file)} />
      )}

      {notice && <p className={styles.error} role="alert">{notice}</p>}
      {selection && (
        <footer className={styles.footer}>
          <span aria-live="polite">已选 {selected.length} / {max}</span>
          <div className={styles.actions}>
            <Button type="button" variant="ghost" disabled={locked || !selected.length}
              onClick={() => selection.setSelected([])}>清空选择</Button>
            <Button type="button" disabled={locked || !selected.length || selected.length > max}
              loading={busy === "attach"} onClick={selection.attach}>
              <Plus aria-hidden />{busy === "attach" ? "正在添加…" : "添加到聊天"}
            </Button>
          </div>
        </footer>
      )}

      {confirm && onRemove && (
        <Dialog size="sm" title="删除文件？"
          description={<>将从文件库删除「<bdi>{confirm.name}</bdi>」，此操作无法撤销。</>}
          onClose={() => setConfirm(undefined)}
          busy={busy === "delete"}
          initialFocus={cancel}
          returnFocus={afterDelete}
          footer={
            <>
              <Button type="button" variant="outline" ref={cancel} disabled={locked} onClick={() => setConfirm(undefined)}>取消</Button>
              <Button type="button" variant="destructive" loading={busy === "delete"}
                disabled={locked || loadingMore || !files.some(file => file.id === confirm.id)}
                onClick={async () => {
                  if (locked || loadingMore) return;
                  afterDelete.current = searchRef.current;
                  await onRemove(confirm);
                  setConfirm(undefined);
                }}>
                {busy === "delete" ? "删除中…" : "确认删除"}
              </Button>
            </>
          }
        />
      )}
    </div>
  );
}
