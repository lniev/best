import type { CloudAttachment, CloudGeneratedFile } from "@best/contracts";
import { ApiError } from "@best/api-client";
import { Download, FileText, Plus, RefreshCw } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useWorkspaceApi } from "../../../api";
import { libraryAttachmentId, markLibraryAttachment } from "../../_lib/library-attachments";
import { attachmentIssue } from "../cloud-context/attachments";
import {
  LIBRARY_REMOVED,
  formatBytes,
  matchesFile,
  saveLibraryFile,
} from "./api";
import { FilePreview } from "./file-preview";
import styles from "./generated-files.module.css";

type Props = {
  files: readonly CloudGeneratedFile[];
  attachments: CloudAttachment[];
  onAttachmentsChange?: (items: CloudAttachment[]) => void;
};
type Action = "preview" | "attach";
type Busy = { id: string; kind: Action | "download" };
type Request = { id: string; controller: AbortController };
type Ui = {
  busy?: Busy | null;
  preview?: { file: CloudGeneratedFile; attachment?: CloudAttachment; loading: boolean; failed: boolean };
  notice?: { id: string; text: string };
  removed: ReadonlySet<string>;
};
const READ_ERROR = "无法读取此文件。";
const GONE_ERROR = "该文件已删除或不可用。";
const SAVE_ERROR = "下载已取消或未能保存。";
const SAVE_FAILED = "下载失败，请稍后重试。";

export function GeneratedFiles({ files, attachments, onAttachmentsChange }: Props) {
  const { api, auth } = useWorkspaceApi();
  const [owner] = useState(() => auth.getSnapshot());
  const dialog = useRef<HTMLDialogElement>(null);
  const alive = useRef(true);
  const latest = useRef({ attachments, onAttachmentsChange });
  const filesRef = useRef(files);
  const request = useRef<Request | null>(null);
  const [ui, setUi] = useState<Ui>(() => ({ removed: new Set() }));
  const { busy = null, preview, notice, removed } = ui;
  const patch = (next: Partial<Ui>) => setUi((prev) => ({ ...prev, ...next }));
  const authorized = useCallback(
    () => owner.user !== null && auth.getSnapshot().user === owner.user,
    [auth, owner],
  );
  useLayoutEffect(() => {
    latest.current = { attachments, onAttachmentsChange };
    filesRef.current = files;
  }, [attachments, onAttachmentsChange, files]);

  function stop(id?: string) {
    const req = request.current;
    if (!req || (id !== undefined && req.id !== id)) return;
    req.controller.abort();
    request.current = null;
    setUi((prev) => (prev.busy ? { ...prev, busy: null } : prev));
  }
  function begin(id: string): AbortController | null {
    if (request.current || busy || !alive.current || !authorized() || removed.has(id)) return null;
    const controller = new AbortController();
    request.current = { id, controller };
    return controller;
  }
  function active(controller: AbortController) {
    return request.current?.controller === controller && alive.current && authorized();
  }
  function closePreview() {
    const req = request.current;
    if (req && req.controller && busy?.kind === "preview") stop(req.id);
    patch({ preview: undefined });
  }

  useLayoutEffect(() => {
    alive.current = true;
    const stopAll = () => {
      request.current?.controller.abort();
      request.current = null;
    };
    const check = () => {
      if (authorized()) return;
      alive.current = false;
      stopAll();
      patch({ busy: null, preview: undefined, notice: undefined });
    };
    const onRemoved = (event: Event) => {
      const id = (event as CustomEvent<unknown>).detail;
      if (typeof id !== "string") return;
      if (!filesRef.current.some((file) => file.id === id)) return;
      setUi((prev) =>
        prev.removed.has(id) ? prev : { ...prev, removed: new Set(prev.removed).add(id) },
      );
      stop(id);
      setUi((prev) => (prev.preview?.file.id === id ? { ...prev, preview: undefined } : prev));
    };
    const node = dialog.current;
    const unsubscribe = auth.subscribe(check);
    window.addEventListener(LIBRARY_REMOVED, onRemoved);
    return () => {
      alive.current = false;
      unsubscribe();
      window.removeEventListener(LIBRARY_REMOVED, onRemoved);
      stopAll();
      if (node?.open) node.close();
    };
  }, [auth, authorized]);

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (preview && !removed.has(preview.file.id)) { if (!node.open) node.showModal(); }
    else if (node.open) node.close();
  }, [preview, removed]);

  const blocked = Boolean(busy) || Boolean(preview);
  const usable = (file: CloudGeneratedFile) =>
    alive.current && authorized() && !removed.has(file.id) && (!preview || preview.file.id === file.id);

  async function openFile(file: CloudGeneratedFile, action: Action) {
    const retrying = action === "preview" && !!preview && preview.file.id === file.id;
    if (retrying && preview.loading) return;
    if (blocked && !retrying) return;
    if (!retrying && !usable(file)) return;
    const controller = begin(file.id);
    if (!controller) return;
    patch({
      busy: { id: file.id, kind: action },
      notice: undefined,
      ...(action === "preview" ? { preview: { file, loading: true, failed: false } } : {}),
    });
    try {
      const attachment = await api.getCloudFile(file.id, {
        baseUrl: window.location.origin,
        signal: controller.signal,
      });
      if (!active(controller)) return;
      if (!matchesFile(file, attachment))
        return patch(
          action === "preview"
            ? { preview: { file, loading: false, failed: true } }
            : { notice: { id: file.id, text: "文件内容与列表不一致，未添加。" } },
        );
      if (action === "preview") {
        patch({ preview: { file, attachment, loading: false, failed: false } });
        return;
      }
      const current = latest.current;
      if (!active(controller)) return;
      if (!filesRef.current.some((item) => item.id === file.id)) {
        patch({ notice: { id: file.id, text: GONE_ERROR } });
        return;
      }
      if (current.attachments.some((item) => libraryAttachmentId(item) === file.id)) {
        patch({ notice: { id: file.id, text: "该文件已在草稿中。" } });
        return;
      }
      if (!current.onAttachmentsChange) return;
      const next = [...current.attachments, markLibraryAttachment(attachment, file.id)];
      const issue = attachmentIssue(next, true);
      if (issue) return patch({ notice: { id: file.id, text: issue } });
      current.onAttachmentsChange(next);
    } catch (error) {
      if (!active(controller)) return;
      const message =
        error instanceof ApiError && error.status === 404 ? GONE_ERROR : READ_ERROR;
      patch(
        action === "preview"
          ? { preview: { file, loading: false, failed: true } }
          : { notice: { id: file.id, text: message } },
      );
    } finally {
      if (request.current?.controller === controller) {
        request.current = null;
        patch({ busy: null });
      }
    }
  }

  function add(file: CloudGeneratedFile) {
    if (latest.current.attachments.some((item) => libraryAttachmentId(item) === file.id)) {
      patch({ notice: { id: file.id, text: "该文件已在草稿中。" } });
      return;
    }
    void openFile(file, "attach");
  }

  function download(file: CloudGeneratedFile) {
    if (blocked || !usable(file)) return;
    const controller = begin(file.id);
    if (!controller) return;
    patch({ busy: { id: file.id, kind: "download" }, notice: undefined });
    const finish = (saved: boolean, error?: unknown) => {
      if (request.current?.controller !== controller) return;
      request.current = null;
      patch({ busy: null });
      if (saved || !alive.current || !authorized()) return;
      patch({
        notice: {
          id: file.id,
          text:
            error instanceof ApiError && error.status === 404
              ? GONE_ERROR
              : error
                ? SAVE_FAILED
                : SAVE_ERROR,
        },
      });
    };
    void saveLibraryFile(file, api, controller.signal, () => active(controller))
      .then((saved) => finish(saved), (error) => finish(false, error));
  }

  const shown = files.filter((file) => !removed.has(file.id));
  if (!shown.length) return null;
  return (
    <div className={styles.wrap}>
      <ul className={styles.list} aria-label="生成的文件">
        {shown.map((file) => {
          const dot = file.name.lastIndexOf(".");
          const ext = dot > 0 ? file.name.slice(dot + 1).toUpperCase() : "";
          const text = notice?.id === file.id ? notice.text : "";
          const spin = busy?.id === file.id ? busy.kind : "";
          return (
            <li key={file.id} className={styles.row}>
              <button type="button" className={styles.file} title={`预览 ${file.name}`}
                aria-label={`预览 ${file.name}`} disabled={blocked} onClick={() => void openFile(file, "preview")}>
                <span className={styles.icon} aria-hidden="true"><FileText /></span>
                <span className={styles.info}>
                  <bdi className={styles.name} title={file.name}>{file.name}</bdi>
                  <small className={styles.meta}>
                    {ext && <><span className={styles.ext}>{ext}</span>{" · "}</>}
                    {formatBytes(file.sizeBytes)}
                  </small>
                </span>
              </button>
              <div className={styles.actions}>
                {onAttachmentsChange && (
                  <button type="button" className={styles.iconButton} title="加入当前草稿"
                    aria-label={`将 ${file.name} 加入当前草稿`} disabled={blocked}
                    onClick={() => add(file)}>
                    {spin === "attach"
                      ? <RefreshCw className={styles.spin} aria-hidden="true" />
                      : <Plus aria-hidden="true" />}
                  </button>
                )}
                <button type="button" className={styles.iconButton} title="下载文件"
                  aria-label={`下载 ${file.name}`} disabled={blocked} onClick={() => download(file)}>
                  {spin === "download"
                    ? <RefreshCw className={styles.spin} aria-hidden="true" />
                    : <Download aria-hidden="true" />}
                </button>
              </div>
              {text && <small className={styles.notice} role="alert">{text}</small>}
            </li>
          );
        })}
      </ul>
      <dialog ref={dialog} className={styles.dialog} aria-label="文件预览"
        onCancel={(e) => { e.preventDefault(); closePreview(); }}
        onClick={(e) => { if (e.target === e.currentTarget) closePreview(); }}>
        {preview && (
          <FilePreview file={preview.file} attachment={preview.attachment} loading={preview.loading}
            failed={preview.failed} closeOnly onBack={closePreview}
            onRetry={() => void openFile(preview.file, "preview")} />
        )}
      </dialog>
    </div>
  );
}
