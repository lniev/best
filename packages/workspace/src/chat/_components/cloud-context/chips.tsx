import { Braces, FileCode2, FileText, Folder, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  LocalContext,
  ReviewRequest,
  ReviewResult,
} from "@best/contracts";
type FilePreview = { review(request: ReviewRequest): Promise<ReviewResult> };
import { label } from "./attachments";
import styles from "./context.module.css";

function Attachment({ item }: { item: LocalContext }) {
  if (item.kind === "image") return <img src={item.data} alt="" />;
  const Icon =
    item.kind === "file"
      ? FileCode2
      : item.kind === "directory"
        ? Folder
        : item.kind === "selection"
          ? Braces
          : FileText;
  const name = label(item);
  return (
    <>
      <Icon />
      <bdi>{name.slice(name.lastIndexOf("/", name.length - 2) + 1)}</bdi>
    </>
  );
}

function ProjectFile({
  review,
  projectId,
  path,
}: {
  review: FilePreview["review"];
  projectId: string;
  path: string;
}) {
  const [result, setResult] = useState<{ text?: string; issue?: string }>();
  useEffect(() => {
    let current = true;
    void review({ op: "file", projectId, path }).then(
      (value) => {
        if (current && value.op === "file") setResult({ text: value.content });
      },
      () => {
        if (current)
          setResult({ issue: "无法预览。请检查文件状态和项目授权。" });
      },
    );
    return () => {
      current = false;
    };
  }, [projectId, review, path]);
  if (!result) return <p>正在读取文件…</p>;
  if (result.issue) return <p role="alert">{result.issue}</p>;
  return (
    <>
      <p>
        {(result.text?.length ?? 0) > 32768
          ? "文件超过 32768 个字符，仅引用路径。"
          : "发送时将附上此项目文件的内容。"}
      </p>
      <pre>{result.text || "空文件"}</pre>
    </>
  );
}

function Preview({
  item,
  projectId,
  bridge,
  close,
}: {
  item: LocalContext;
  projectId: string;
  bridge?: FilePreview;
  close(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label="上下文预览"
      className={styles.preview}
      onCancel={close}
    >
      <header>
        <bdi>{label(item)}</bdi>
        <button type="button" aria-label="关闭预览" onClick={close}>
          <X />
        </button>
      </header>
      {item.kind === "image" ? (
        <img src={item.data} alt={item.name} />
      ) : item.kind === "file" ? (
        bridge && (
          <ProjectFile
            review={bridge.review}
            projectId={projectId}
            path={item.path}
          />
        )
      ) : item.kind === "directory" ? (
        <p>只引用项目内的相对目录路径，不展开目录中的文件。</p>
      ) : (
        <pre>{item.text}</pre>
      )}
    </dialog>
  );
}

type Props = {
  items: LocalContext[];
  projectId: string;
  bridge?: FilePreview;
  disabled: boolean;
  remove(index: number): void;
};
export function ContextChips({
  items,
  projectId,
  bridge,
  disabled,
  remove,
}: Props) {
  const [preview, show] = useState<LocalContext>();
  return (
    <>
      <div className={styles.chips} aria-label="本轮上下文">
        {items.map((item, index) => {
          const name = label(item);
          const tip =
            item.kind === "file"
              ? " · 发送时将附上不超过 32768 个字符的文本文件内容"
              : item.kind === "directory"
                ? " · 仅引用目录路径"
                : "";
          return (
            <div
              className={styles.chip}
              key={index + "-" + name}
              data-image={item.kind === "image"}
            >
              <button
                type="button"
                title={name + tip}
                aria-label={"预览 " + name}
                onClick={() => show(item)}
              >
                <Attachment item={item} />
              </button>
              <button
                type="button"
                disabled={disabled}
                title="移除"
                aria-label={"移除 " + name}
                onClick={() => remove(index)}
              >
                <X />
              </button>
            </div>
          );
        })}
      </div>
      {preview && items.includes(preview) && (
        <Preview
          bridge={bridge}
          projectId={projectId}
          item={preview}
          close={() => show(undefined)}
        />
      )}
    </>
  );
}
