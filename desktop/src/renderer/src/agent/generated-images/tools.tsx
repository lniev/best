import { Menu } from "@base-ui/react/menu";
import { executionImageSchema, type ExecutionImage } from "@best/contracts";
import {
  Copy,
  Download,
  Ellipsis,
  FolderOpen,
  Maximize,
  Quote,
  Save,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { GeneratedImagesProps } from "./index";
import styles from "./images.module.css";

const messages = {
  copy: "已复制图片",
  download: "已下载图片",
  save: "已保存到项目",
  reveal: "已在 Finder 中显示",
  reference: "已引用图片",
};

type Props = Pick<GeneratedImagesProps, "onAction" | "onReference" | "load"> & {
  id: string;
  original?: ExecutionImage;
  zoom?(): void;
  close?(): void;
};

export function ImageTools({
  id,
  onAction,
  onReference,
  load,
  original,
  zoom,
  close,
}: Props) {
  const host = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 2500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  async function run(action: keyof typeof messages) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setNotice("");
    try {
      if (action === "reference") {
        if (!onReference) return;
        const image =
          original ?? (await load(id, "original", controller.signal));
        if (controller.signal.aborted) return;
        await onReference(executionImageSchema.parse(image));
        close?.();
      } else if (!(await onAction?.(id, action))) return;
      if (!controller.signal.aborted) setNotice(messages[action]);
    } catch (error) {
      if (controller.signal.aborted) return;
      const detail = error instanceof Error ? error.message : "";
      setNotice(
        /^[\p{Script=Han}][^\p{C}\\/]{0,79}$/u.test(detail)
          ? detail
          : "图片操作未完成，请重试",
      );
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <>
      <div
        className={styles.tools}
        role="group"
        aria-label="图片操作"
        ref={host}
      >
        {zoom && (
          <button type="button" aria-label="放大" title="放大" onClick={zoom}>
            <Maximize aria-hidden />
          </button>
        )}
        {onAction && (
          <>
            <button
              type="button"
              aria-label="复制图片"
              title="复制图片"
              disabled={busy}
              onClick={() => void run("copy")}
            >
              <Copy aria-hidden />
            </button>
            <button
              type="button"
              aria-label="下载"
              title="下载"
              disabled={busy}
              onClick={() => void run("download")}
            >
              <Download aria-hidden />
            </button>
          </>
        )}
        {(onReference || onAction) && (
          <Menu.Root modal={false}>
            <Menu.Trigger
              type="button"
              disabled={busy}
              aria-label="更多"
              title="更多"
            >
              <Ellipsis aria-hidden />
            </Menu.Trigger>
            <Menu.Portal container={host} className={styles.portal}>
              <Menu.Positioner
                positionMethod="fixed"
                side="bottom"
                align="end"
                sideOffset={6}
                collisionPadding={8}
                className={styles.position}
              >
                <Menu.Popup className={styles.menu} aria-label="更多图片操作">
                  {onReference && (
                    <Menu.Item onClick={() => void run("reference")}>
                      <Quote aria-hidden />
                      引用图片
                    </Menu.Item>
                  )}
                  {onAction && (
                    <>
                      <Menu.Item onClick={() => void run("save")}>
                        <Save aria-hidden />
                        保存到项目
                      </Menu.Item>
                      <Menu.Item onClick={() => void run("reveal")}>
                        <FolderOpen aria-hidden />在 Finder 中显示
                      </Menu.Item>
                    </>
                  )}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        )}
      </div>
      {notice && (
        <span className={styles.notice} role="status">
          {notice}
        </span>
      )}
    </>
  );
}
