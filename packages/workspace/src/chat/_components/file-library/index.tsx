import type { CloudAttachment, CloudFile } from "@best/contracts";
import type { ListCloudFilesParams } from "@best/api-client/generated";
import {
  Download,
  Eye,
  FileText,
  ImageIcon,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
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

export function FileLibrary({
  onClose,
  onAttach,
  existing = [],
  conversationId,
}: Props) {
  const { api, auth } = useWorkspaceApi();
  const [owner] = useState<AuthOwner>(() => auth.getSnapshot());
  const dialog = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const titleId = useId();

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
  const [preview, setPreview] = useState<{
    file: CloudFile;
    attachment?: CloudAttachment;
    loading: boolean;
    failed: boolean;
  }>();
  const [selected, setSelected] = useState<CloudFile[]>([]);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [rowNotice, setRowNotice] = useState<{
    id: string;
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState<"download" | "delete" | "attach" | null>(
    null,
  );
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
  const latest = useRef({ onClose, onAttach });
  useLayoutEffect(() => {
    latest.current = { onClose, onAttach };
  }, [onClose, onAttach]);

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
    const node = dialog.current!;
    node.showModal();
    alive.current = true;
    searchRef.current?.focus();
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
      if (node.open) node.close();
    };
  }, [auth, authorized, dismiss]);

  const term = search.trim();
  const originLabel = (file: CloudFile) =>
    file.origin === "generated" ? "生成" : "上传";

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
    setConfirmId(null);
    setRowNotice(null);
    setLoadingMore(false);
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
    setBusy("download");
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
      setConfirmId(null);
      window.dispatchEvent(
        new CustomEvent(LIBRARY_REMOVED, { detail: file.id }),
      );
    } catch {
      if (!alive.current || !authorized() || controller.signal.aborted) return;
      setConfirmId(null);
      setRowNotice({ id: file.id, text: "删除失败，文件可能正在使用中。" });
    } finally {
      if (deleteRef.current === controller) {
        deleteRef.current = null;
        setBusy(null);
      }
    }
  }

  function toggle(file: CloudFile) {
    if (busy || existingIds.has(file.id)) return;
    setSelected((prev) =>
      prev.some((item) => item.id === file.id)
        ? prev.filter((item) => item.id !== file.id)
        : prev.length >= max
          ? prev
          : [...prev, file],
    );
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
      const deliver = latest.current.onAttach;
      if (!deliver) return;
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

  function close() {
    dismiss();
  }

  const canAttach = Boolean(onAttach);
  const quotaText =
    usage === null
      ? "容量读取中…"
      : `已用 ${formatBytes(usage.usedBytes)} / ${formatBytes(usage.quotaBytes)}`;

  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-label="文件库"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <header className={styles.header}>
        <div className={styles.heading}>
          <h2 id={titleId}>文件库</h2>
          <small className={styles.quota}>{quotaText}</small>
        </div>
        <button
          type="button"
          className={styles.iconButton}
          onClick={close}
          aria-label="关闭文件库"
        >
          <X aria-hidden="true" />
        </button>
      </header>

      <div className={styles.toolbar}>
        {conversationId && (
          <div className={styles.scopeGroup} role="group" aria-label="文件范围">
            <button
              type="button"
              className={styles.scope}
              aria-pressed={scope === "all"}
              onClick={() => {
                if (scope === "all" || busy) return;
                resetList();
                setScope("all");
              }}
              disabled={busy !== null}
            >
              全部文件
            </button>
            <button
              type="button"
              className={styles.scope}
              aria-pressed={scope === "conversation"}
              onClick={() => {
                if (scope === "conversation" || busy) return;
                resetList();
                setScope("conversation");
              }}
              disabled={busy !== null}
            >
              当前对话
            </button>
          </div>
        )}
        <div className={styles.search}>
          <Search aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            value={search}
            onChange={(event) => {
              if (event.target.value.trim() !== term) resetList();
              setSearch(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
            placeholder="搜索文件名…"
            aria-label="搜索文件名"
            maxLength={255}
            disabled={busy !== null}
            autoComplete="off"
            spellCheck={false}
          />
          <select
            className={styles.originSelect}
            value={origin}
            onChange={(event) => {
              const next = event.target.value as OriginFilter;
              if (next === origin) return;
              resetList();
              setOrigin(next);
            }}
            aria-label="按来源筛选"
            disabled={busy !== null}
          >
            <option value="all">全部来源</option>
            <option value="uploaded">上传</option>
            <option value="generated">生成</option>
          </select>
        </div>
      </div>

      <div className={styles.body}>
        {preview ? (
          <FilePreview
            file={preview.file}
            attachment={preview.attachment}
            loading={preview.loading}
            failed={preview.failed}
            onBack={backToList}
            onRetry={() => openPreview(preview.file)}
          />
        ) : (
          <section className={styles.pane} aria-label="文件列表">
            {canAttach && max === 0 && (
              <p className={styles.notice} role="status">
                已达到附件数量上限，删除已有附件后可继续选择。
              </p>
            )}
            <div className={styles.paneBody}>
              {loading ? (
                <div className={styles.status} role="status">
                  <span className={styles.spinner} aria-hidden="true" />
                  正在加载文件…
                </div>
              ) : failed ? (
                <div className={styles.status} role="alert">
                  <p>无法加载文件列表。</p>
                  <button
                    type="button"
                    className={styles.secondary}
                    onClick={() => {
                      resetList();
                      setReload((value) => value + 1);
                    }}
                    disabled={busy !== null}
                  >
                    <RefreshCw aria-hidden="true" />
                    重试
                  </button>
                </div>
              ) : !files.length ? (
                <div className={styles.empty}>
                  <FileText aria-hidden="true" />
                  <p>
                    {term || origin !== "all"
                      ? "没有匹配的文件。"
                      : conversationScope
                        ? "这个对话还没有上传或生成的文件。"
                        : "还没有上传或生成的文件。"}
                  </p>
                  <small>
                    {conversationScope
                      ? "在当前对话中上传的文件及图片、Agent 生成的文件会显示在这里。"
                      : "在聊天中上传的文件及图片、Agent 生成的文件会显示在这里。"}
                  </small>
                </div>
              ) : (
                <ul className={styles.list}>
                  {files.map((file) => {
                    const attached = existingIds.has(file.id);
                    const checked =
                      attached ||
                      selected.some((item) => item.id === file.id);
                    const disabledSelect =
                      attached || (!checked && selected.length >= max);
                    const confirming = confirmId === file.id;
                    const noticeText =
                      rowNotice?.id === file.id ? rowNotice.text : "";
                    return (
                      <li
                        key={file.id}
                        className={styles.row}
                        data-selected={checked ? "" : undefined}
                      >
                        {canAttach && (
                          <input
                            type="checkbox"
                            className={styles.check}
                            checked={checked}
                            disabled={disabledSelect || busy !== null}
                            onChange={() => toggle(file)}
                            aria-label={
                              attached
                                ? `已在当前草稿中 ${file.name}`
                                : `选择 ${file.name}`
                            }
                            title={attached ? "已在当前草稿中" : undefined}
                          />
                        )}
                        <span className={styles.kind} aria-hidden="true">
                          {file.kind === "image" ? <ImageIcon /> : <FileText />}
                        </span>
                        <div className={styles.info}>
                          <p className={styles.name} title={file.name}>
                            {file.name}
                          </p>
                          <small
                            className={styles.meta}
                            title={`${originLabel(file)} · ${kindLabel(file.kind)} · ${formatBytes(file.sizeBytes)} · ${formatTime(file.lastUsedAt)}`}
                          >
                            <span
                              className={styles.origin}
                              data-origin={file.origin ?? "uploaded"}
                            >
                              {file.origin === "generated" ? (
                                <Sparkles aria-hidden="true" />
                              ) : (
                                <Upload aria-hidden="true" />
                              )}
                              {originLabel(file)}
                            </span>{" "}
                            · {kindLabel(file.kind)} ·{" "}
                            {formatBytes(file.sizeBytes)} ·{" "}
                            {formatTime(file.lastUsedAt)}
                          </small>
                          {noticeText && (
                            <small className={styles.rowError} role="alert">
                              {noticeText}
                            </small>
                          )}
                        </div>
                        <div className={styles.actions}>
                          {confirming ? (
                            <span className={styles.confirm}>
                              <button
                                type="button"
                                className={styles.danger}
                                onClick={() => remove(file)}
                                disabled={busy !== null || loadingMore}
                              >
                                {busy === "delete" ? "删除中…" : "确认删除"}
                              </button>
                              <button
                                type="button"
                                className={styles.secondary}
                                onClick={() => setConfirmId(null)}
                                disabled={busy !== null}
                              >
                                取消
                              </button>
                            </span>
                          ) : (
                            <>
                              <button
                                type="button"
                                className={styles.iconButton}
                                onClick={() => openPreview(file)}
                                disabled={busy !== null}
                                aria-label={`预览 ${file.name}`}
                                title="预览"
                              >
                                <Eye aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className={styles.iconButton}
                                onClick={() => download(file)}
                                disabled={busy !== null}
                                aria-label={`下载 ${file.name}`}
                                title="下载"
                              >
                                <Download aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className={styles.iconButton}
                                onClick={() => {
                                  if (busy) return;
                                  setNotice("");
                                  setConfirmId(file.id);
                                }}
                                disabled={busy !== null}
                                aria-label={`删除 ${file.name}`}
                                title="删除"
                              >
                                <Trash2 aria-hidden="true" />
                              </button>
                            </>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
              {!loading && !failed && cursor && (
                <div className={styles.more}>
                  <button
                    type="button"
                    className={styles.secondary}
                    onClick={loadMore}
                    disabled={busy !== null || loadingMore}
                  >
                    {loadingMore ? "加载中…" : "加载更多"}
                  </button>
                </div>
              )}
            </div>
          </section>
        )}
      </div>

      {notice && (
        <p className={styles.notice} role="alert">
          {notice}
        </p>
      )}

      {canAttach && (
        <footer className={styles.footer}>
          <small className={styles.count}>
            已选 {selected.length} / {max}
          </small>
          <div className={styles.footerActions}>
            <button
              type="button"
              className={styles.secondary}
              onClick={() => setSelected([])}
              disabled={!selected.length || busy !== null}
            >
              清空选择
            </button>
            <button
              type="button"
              className={styles.primary}
              onClick={attach}
              disabled={!selected.length || busy !== null}
            >
              <Plus aria-hidden="true" />
              {busy === "attach" ? "正在添加…" : "添加到聊天"}
            </button>
          </div>
        </footer>
      )}
    </dialog>
  );
}
