import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import type { LocalContext, ReviewRequest, ReviewResult } from "@best/contracts";
import { Braces, CircleAlert, Folder, X } from "lucide-react";
import { useEffect, useState } from "react";
import { fileIcon } from "../file-library/file-kind";
import { ImagePreview } from "../image-preview";
import { label } from "./attachments";
import styles from "./context.module.css";

type FilePreview = { review(request: ReviewRequest): Promise<ReviewResult> };

function ProjectFile({
  review, projectId, path,
}: {
  review: FilePreview["review"];
  projectId: string;
  path: string;
}) {
  const [result, setResult] = useState<{ text: string } | { failed: true }>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let current = true;
    void review({ op: "file", projectId, path }).then(
      value => {
        if (current) setResult(value.op === "file" ? { text: value.content } : { failed: true });
      },
      () => { if (current) setResult({ failed: true }); },
    );
    return () => { current = false; };
  }, [projectId, review, path, attempt]);
  if (!result) return <p role="status">正在读取文件…</p>;
  if ("failed" in result) return (
    <div className={styles.notice} role="alert">
      <CircleAlert aria-hidden />
      无法预览。请检查文件状态和项目授权。
      <Button variant="outline" type="button" onClick={() => {
        setResult(undefined);
        retry(value => value + 1);
      }}>重试</Button>
    </div>
  );
  return (
    <>
      <p>
        {result.text.length > 32768
          ? "文件超过 32768 个字符，仅引用路径。"
          : "发送时将附上此项目文件的内容。"}
      </p>
      <pre tabIndex={0}>{result.text || "空文件"}</pre>
    </>
  );
}

type ChipItem = LocalContext & { folderId?: string };

type Props = {
  items: readonly ChipItem[];
  projectId: string;
  bridge?: FilePreview;
  linkedFolders?: readonly { id: string; name: string }[];
  disabled: boolean;
  remove(index: number): void;
};
type TextItem = Exclude<ChipItem, { kind: "image" }>;

export function ContextChips({
  items, projectId, bridge, linkedFolders, disabled, remove,
}: Props) {
  const [selection, show] = useState<{ item: TextItem; projectId: string }>();
  const preview = selection?.projectId === projectId && items.includes(selection.item)
    ? selection.item : undefined;
  if (selection && !preview) show(undefined);
  const images = items.flatMap((item, index) =>
    item.kind === "image" ? [{ src: item.data, name: item.name, index }] : [],
  );

  return (
    <>
      <div className={styles.chips} role="group" aria-label="本轮上下文">
        {items.map((item, index) => {
          // A sibling reference has its own authorization. Never resolve that
          // filename through the current project's preview handler.
          const folderId = item.kind === "file" ? item.folderId : undefined;
          const folder = folderId ? linkedFolders?.find(source => source.id === folderId) : undefined;
          const invalid = !!folderId && !folder;
          const name = (folderId ? (folder?.name ?? "引用已失效") + ": " : "") + label(item);
          const tip = item.kind === "file"
            ? " · 发送时将附上不超过 32768 个字符的文本文件内容"
            : item.kind === "directory" ? " · 仅引用目录路径" : "";
          const icon = item.kind === "directory" ? Folder : item.kind === "selection"
            ? Braces : fileIcon(name, item.kind === "text" ? "text" : undefined);
          const Icon = invalid ? CircleAlert : icon;
          const short = name.slice(name.lastIndexOf("/", name.length - 2) + 1);
          return (
            <div
              className={styles.chip}
              key={index + "-" + name}
              data-image={item.kind === "image" || undefined}
              data-invalid={invalid || undefined}
            >
              {item.kind === "image" ? (
                <ImagePreview
                  src={item.data} name={item.name} label={"预览 " + name}
                  className={styles.thumbnail} group={images} index={images.findIndex(image => image.index === index)}
                />
              ) : folderId || (item.kind === "file" && !bridge) ? (
                <span className={styles.reference} title={name}>
                  <Icon aria-hidden />
                  <bdi>{name}</bdi>
                </span>
              ) : (
                <Button
                  type="button" variant="ghost" className={styles.reference}
                  title={name + tip} aria-label={"预览 " + name} aria-haspopup="dialog"
                  onClick={() => show({ item, projectId })}
                >
                  <Icon aria-hidden />
                  <bdi>{short}</bdi>
                </Button>
              )}
              <IconButton
                type="button" className={styles.remove} disabled={disabled}
                title="移除" aria-label={"移除 " + name}
                onClick={event => {
                  const field = event.currentTarget.closest("[data-chat-composer]")?.querySelector("textarea");
                  remove(index);
                  field?.focus({ preventScroll: true });
                }}
              >
                <X aria-hidden />
              </IconButton>
            </div>
          );
        })}
      </div>
      {preview && (
        <Dialog
          title={<bdi>{label(preview)}</bdi>}
          size="lg" className={styles.preview}
          onClose={() => show(undefined)} closeLabel="关闭预览"
        >
          {preview.kind === "file" ? (
            bridge && !preview.folderId ? (
              <ProjectFile review={bridge.review} projectId={projectId} path={preview.path} />
            ) : <p role="alert">当前项目不可用，请检查文件状态和项目授权。</p>
          ) : preview.kind === "directory" ? (
            <p>只引用项目内的相对目录路径，不展开目录中的文件。</p>
          ) : (
            <pre tabIndex={0}>{preview.text}</pre>
          )}
        </Dialog>
      )}
    </>
  );
}
