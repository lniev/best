import { IconButton } from "@best/ui/button";
import {
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type RefObject,
} from "react";
import { Upload, X } from "lucide-react";
import type { LocalContext } from "@best/contracts";
import {
  attachmentIssue,
  MAX_ITEMS,
  readAttachment,
  transferredFiles,
  type BrowserAttachment,
} from "./attachments";
import styles from "./context.module.css";

function fileDrag(event: DragEvent) {
  return event.dataTransfer.types.includes("Files");
}

type IntakeProps = {
  owner?: string;
  projectId?: string;
  images: boolean;
  disabled: boolean;
  field: RefObject<HTMLTextAreaElement | null>;
  items: LocalContext[];
  append(added: BrowserAttachment[]): void;
};
export function useFileIntake(props: IntakeProps) {
  const { owner, projectId, images, disabled, field, items } = props;
  const pick = useRef<HTMLInputElement>(null);
  const [notice, warn] = useState("");
  const [dragging, drag] = useState(false);
  const [loading, setLoading] = useState(false);
  const latest = useRef(props);
  const intake = useRef<AbortController | undefined>(undefined);
  const scope = JSON.stringify([owner, projectId, images, disabled]);
  const [previous, setPrevious] = useState(scope);
  if (scope !== previous) {
    setPrevious(scope);
    warn("");
    drag(false);
    setLoading(false);
  }
  useLayoutEffect(() => {
    latest.current = props;
  });
  // Like Orca native-chat-local-attachment-drop.ts, reserve the current owner
  // before reading and refuse late arrivals after a tab or grant change.
  useLayoutEffect(
    () => () => {
      intake.current?.abort();
      intake.current = undefined;
    },
    [scope],
  );

  async function read(
    files: File[],
    attach?: (item: BrowserAttachment) => BrowserAttachment,
  ) {
    if (disabled || !files.length) return;
    if (intake.current) {
      warn("请等附件读取完成后再添加。");
      return;
    }
    if (items.length + files.length > MAX_ITEMS) {
      warn("每条消息最多添加 10 项上下文。");
      return;
    }
    const request = new AbortController();
    intake.current = request;
    setLoading(true);
    warn("");
    try {
      const attached: BrowserAttachment[] = [];
      for (const file of files) {
        if (request.signal.aborted) return;
        const item = await readAttachment(file, images);
        attached.push(attach ? attach(item) : item);
        const issue = attachmentIssue(
          [...latest.current.items, ...attached],
          images,
        );
        if (issue) throw new Error(issue);
      }
      if (request.signal.aborted) return;
      const current = latest.current;
      current.append(attached);
      field.current?.focus();
    } catch (error) {
      if (!request.signal.aborted) {
        const text =
          error instanceof Error && /^[\p{Script=Han}]/u.test(error.message)
            ? error.message
            : "无法读取文件，请检查格式和权限。";
        warn((files.length > 1 ? "此批附件未添加。" : "") + text);
      }
    } finally {
      if (!request.signal.aborted) {
        intake.current = undefined;
        setLoading(false);
      }
    }
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = transferredFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    void read(files);
  }

  return {
    warn,
    read,
    pending: loading,
    pickFiles() {
      if (!disabled && !loading) pick.current?.click();
    },
    onPaste,
    dropProps: {
      onDragOver(e: DragEvent) {
        if (!fileDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = disabled ? "none" : "copy";
        if (!disabled) drag(true);
      },
      onDragLeave(e: DragEvent) {
        if (
          !(e.relatedTarget instanceof Node) ||
          !e.currentTarget.contains(e.relatedTarget)
        )
          drag(false);
      },
      onDrop(e: DragEvent) {
        drag(false);
        if (!fileDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        const files = transferredFiles(e.dataTransfer);
        if (files.length) void read(files);
        else warn("请选择普通文件，或用 @ 引用项目目录。");
      },
    },
    beforeInput: (
      <>
        <input
          key={owner}
          type="file"
          aria-label="选择本机附件"
          ref={pick}
          hidden
          multiple
          disabled={disabled}
          onChange={(e) => {
            const files = Array.from(e.currentTarget.files ?? []);
            e.currentTarget.value = "";
            void read(files);
          }}
        />
        {dragging && (
          <div className={styles.drop}>
            <Upload aria-hidden />
            松开以添加附件
          </div>
        )}
        {loading && (
          <div className={styles.notice} role="status">
            正在读取附件…
          </div>
        )}
        {notice && (
          <div className={styles.notice} role="alert">
            {notice}
            <IconButton
              type="button"
              aria-label="关闭附件提示"
              onClick={() => warn("")}
            >
              <X aria-hidden />
            </IconButton>
          </div>
        )}
      </>
    ),
  };
}
