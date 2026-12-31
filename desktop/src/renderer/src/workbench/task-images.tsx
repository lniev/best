/// <reference types="vite/client" />
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@best/ui/button";
import { Expand, Image as ImageIcon } from "lucide-react";
import type { LocalTask, TaskImage } from "@best/desktop-sdk";
import { formatBytesOneDecimal } from "./chat-link-preview";
import { useChatLinkHost } from "./chat-links";
import { imageFormat, taskImageGroups } from "./task-image-groups";
import styles from "./task-images.module.css";

type Host = NonNullable<ReturnType<typeof useChatLinkHost>>;

export function TaskImages({ task }: { task: LocalTask }) {
  const host = useChatLinkHost();
  if (
    !host?.project?.authorized ||
    task.projectId !== host.project.id ||
    task.status !== "completed"
  )
    return null;
  const undone = task.changes.filter((change) => change.undone).length;
  const generated = task.events.filter(event => event.text === "已生成图片").length;
  return <ImageList key={task.id + ":" + undone + ":" + generated} host={host} task={task} />;
}

// Orca 1.4.214 NativeChatImageTile.tsx and native-chat-image-visibility.ts
// (MIT, desktop/third-party/orca-LICENSE.txt). Only read visible turns.
// The article is already laid out, so empty results reserve no gallery space.
function ImageList({ host, task }: { host: Host; task: LocalTask }) {
  const { active, bridge } = host;
  const [groups, setGroups] = useState<TaskImage[][]>();
  const anchor = useRef<HTMLSpanElement>(null);
  const [unavailable, setUnavailable] = useState(false);
  const follow = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const article = anchor.current?.closest("article");
    if (!active || !article || groups || unavailable) return;
    let live = true;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void bridge
        .taskImages(task.id)
        .then((images) => {
          if (!live) return;
          if (images.length) {
            // Keep following only if the reader was still at the end before
            // the asynchronous images added height to the transcript.
            let viewport = article.parentElement;
            while (
              viewport &&
              !["auto", "scroll"].includes(getComputedStyle(viewport).overflowY)
            )
              viewport = viewport.parentElement;
            if (
              viewport &&
              viewport.scrollHeight -
                viewport.clientHeight -
                viewport.scrollTop <
                56
            )
              follow.current = viewport;
          }
          setGroups(taskImageGroups(images));
        })
        .catch((error: unknown) => {
          if (
            live &&
            error instanceof Error &&
            error.message.includes("原图已移动")
          )
            setUnavailable(true);
        });
    });
    observer.observe(article);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [active, bridge, task.id, groups, unavailable]);
  useLayoutEffect(() => {
    const viewport = follow.current;
    follow.current = null;
    if (viewport && active) viewport.scrollTop = viewport.scrollHeight;
  }, [groups, active]);
  if (unavailable)
    return (
      <div className={styles.missing} role="status">
        <ImageIcon size={15} aria-hidden />
        原图已移动、已删除或暂时无法预览
        <Button variant="ghost" type="button" onClick={() => setUnavailable(false)}>
          重试
        </Button>
      </div>
    );
  if (!groups) return <span ref={anchor} hidden />;
  if (!groups.length) return null;
  return (
    <div
      className={styles.gallery}
      data-task-images={task.id}
      aria-label="任务图片"
      role="group"
    >
      {groups.map((group) => (
        <ImageTile key={group[0].path} host={host} task={task} images={group} />
      ))}
    </div>
  );
}

function imageName(path: string) {
  const name = path.split("/").at(-1) ?? "";
  if (
    /^best-before-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.jpg$/.test(
      name,
    )
  )
    return "修改前";
  if (
    /^best-after-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.jpg$/.test(
      name,
    )
  )
    return "修改后";
  return name;
}

function ImageTile({
  images,
  host,
  task,
}: {
  images: TaskImage[];
  host: Host;
  task: LocalTask;
}) {
  const [index, select] = useState(0);
  const { path, bytes, thumbnail } = images[index];
  const [broken, setBroken] = useState(false);
  const [opening, open] = useState(false);
  const [error, fail] = useState(false);
  const disabled = !host.active || host.blocked || opening;
  const target = useRef<HTMLButtonElement>(null);
  async function preview() {
    const button = target.current;
    if (disabled || !button) return;
    open(true);
    fail(false);
    try {
      const result = await host.bridge.chatLink({
        op: "open",
        taskId: task.id,
        projectId: task.projectId,
        href: path,
      });
      if (button !== target.current || !button.getClientRects().length) return;
      if (result.kind !== "image" || !result.image || result.path !== path)
        fail(true);
      else host.show({ src: result.image, path });
    } catch {
      if (button === target.current) fail(true);
    } finally {
      if (button === target.current) open(false);
    }
  }

  return (
    <div className={styles.tile}>
      <Button variant="ghost"
        className={styles.preview}
        aria-haspopup="dialog"
        ref={target}
        data-image-preview={path}
        type="button"
        aria-label={"查看图片 " + path}
        title={path}
        aria-busy={opening}
        onClick={preview}
        disabled={disabled}
      >
        {thumbnail && !broken ? (
          <img
            key={path}
            alt={path}
            src={thumbnail}
            decoding="async"
            onError={() => setBroken(true)}
          />
        ) : (
          <ImageIcon aria-hidden />
        )}
        <Expand aria-hidden className={styles.expand} />
      </Button>
      <div className={styles.info}>
        <div>
          <bdi title={path}>{imageName(path)}</bdi>
          <small>{formatBytesOneDecimal(bytes)}</small>
        </div>
        {images.length > 1 && (
          <div role="group" aria-label="图片格式" className={styles.formats}>
            {images.map((item, i) => {
              const format = imageFormat(item.path);
              return (
                <Button variant="ghost"
                  key={item.path}
                  type="button"
                  disabled={disabled}
                  aria-pressed={index === i}
                  title={item.path}
                  data-image-format={format}
                  onClick={() => {
                    select(i);
                    setBroken(false);
                    fail(false);
                  }}
                >
                  {format.toUpperCase()}
                </Button>
              );
            })}
          </div>
        )}
      </div>
      {error && <p role="status">无法打开图片，请核对文件和项目授权。</p>}
    </div>
  );
}
