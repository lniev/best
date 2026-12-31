import type { CloudAttachment, CloudGeneratedFile } from "@best/contracts";
import { ApiError } from "@best/api-client";
import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { Download, Plus } from "lucide-react";
import { fileExtension, fileIcon } from "./file-kind";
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
import library from "./file-library.module.css";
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
function stillListed(files: readonly CloudGeneratedFile[], file: CloudGeneratedFile) {
  return files.some(item => item.id === file.id && item.name === file.name && item.sizeBytes === file.sizeBytes);
}

const READ_ERROR = "无法读取此文件。";
const GONE_ERROR = "该文件已删除或不可用。";
const SAVE_ERROR = "下载已取消或未能保存。";
const SAVE_FAILED = "下载失败，请稍后重试。";

export function GeneratedFiles({ files, attachments, onAttachmentsChange }: Props) {
  const { api, auth } = useWorkspaceApi();
  const [owner] = useState(() => auth.getSnapshot());
  const returnFocus = useRef<HTMLButtonElement>(null);
  const alive = useRef(true);
  const latest = useRef({ attachments, onAttachmentsChange });
  const filesRef = useRef(files);
  const request = useRef<Request | null>(null);
  const [ui, setUi] = useState<Ui>(() => ({ removed: new Set() }));
  const { busy = null, preview, notice, removed } = ui;
  if ((preview && !stillListed(files, preview.file)) ||
      (busy && !files.some(file => file.id === busy.id))) {
    setUi({ ...ui, preview: undefined, busy: null });
  }
  const patch = (next: Partial<Ui>) => setUi((prev) => ({ ...prev, ...next }));
  const authorized = useCallback(
    () => owner.user !== null && auth.getSnapshot().user === owner.user,
    [auth, owner],
  );
  useLayoutEffect(() => {
    latest.current = { attachments, onAttachmentsChange };
    filesRef.current = files;
    const pending = request.current;
    if (pending && (!busy || pending.id !== busy.id)) {
      pending.controller.abort();
      request.current = null;
    }
  }, [attachments, onAttachmentsChange, files, busy]);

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
    const unsubscribe = auth.subscribe(check);
    window.addEventListener(LIBRARY_REMOVED, onRemoved);
    return () => {
      alive.current = false;
      unsubscribe();
      window.removeEventListener(LIBRARY_REMOVED, onRemoved);
      stopAll();
    };
  }, [auth, authorized]);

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
      if (!stillListed(filesRef.current, file)) return;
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
    <>
      <GeneratedFileList files={shown} busy={busy} blocked={blocked} notice={notice}
        onPreview={(file, button) => {
          returnFocus.current = button;
          void openFile(file, "preview");
        }}
        onAdd={onAttachmentsChange ? add : undefined}
        onDownload={download}
      />
      {preview && (
        <GeneratedFileDialog {...preview} returnFocus={returnFocus}
          onClose={closePreview} onRetry={() => void openFile(preview.file, "preview")} />
      )}
    </>
  );
}

export function GeneratedFileDialog({
  file, attachment, loading, failed, onClose, onRetry, returnFocus,
}: NonNullable<Ui["preview"]> & {
  onClose(): void;
  onRetry(): void;
  returnFocus?: React.RefObject<HTMLElement | null>;
}) {
  return (
    <Dialog title={<bdi title={file.name}>{file.name}</bdi>} className={library.dialog}
      onClose={onClose} closeLabel="关闭预览" dismissOnBackdrop returnFocus={returnFocus}>
      <FilePreview embedded file={file} attachment={attachment} loading={loading}
        failed={failed} onBack={onClose} onRetry={onRetry} />
    </Dialog>
  );
}

export function GeneratedFileList({
  files, busy, blocked = false, notice, onPreview, onAdd, onDownload,
}: {
  files: readonly CloudGeneratedFile[];
  busy?: Busy | null;
  blocked?: boolean;
  notice?: Ui["notice"];
  onPreview(file: CloudGeneratedFile, trigger: HTMLButtonElement): void;
  onAdd?(file: CloudGeneratedFile): void;
  onDownload?(file: CloudGeneratedFile): void;
}) {
  return (
    <ul className={styles.list} aria-label="生成的文件">
      {files.map(file => {
        const Icon = fileIcon(file.name, file.kind);
        const ext = fileExtension(file.name);
        const action = busy?.id === file.id ? busy.kind : undefined;
        return (
          <li key={file.id} className={styles.row}>
            <Button type="button" variant="ghost" className={styles.file} title={"预览 " + file.name}
              aria-label={"预览 " + file.name} disabled={!!busy && busy.kind !== "preview"}
              aria-disabled={blocked || undefined}
              onClick={event => { if (!blocked) onPreview(file, event.currentTarget); }}>
              <Icon aria-hidden />
              <span>
                <bdi>{file.name}</bdi>
                <small>{ext && ext + " · "}{formatBytes(file.sizeBytes)}</small>
              </span>
            </Button>
            {onAdd && (
              <IconButton type="button" title="加入当前草稿" aria-label={"将 " + file.name + " 加入当前草稿"}
                disabled={blocked} loading={action === "attach"} onClick={() => onAdd(file)}>
                <Plus aria-hidden />
              </IconButton>
            )}
            {onDownload && (
              <IconButton type="button" title="下载文件" aria-label={"下载 " + file.name}
                disabled={blocked} loading={action === "download"} onClick={() => onDownload(file)}>
                <Download aria-hidden />
              </IconButton>
            )}
            {notice?.id === file.id && <span role="alert" className={styles.notice}>{notice.text}</span>}
          </li>
        );
      })}
    </ul>
  );
}
