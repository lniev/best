import { useRef, useState } from "react";
import { Popover } from "@best/ui/popover";
import { Button, IconButton } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { Archive, Search, Trash2, X } from "lucide-react";
import type { RefObject } from "react";
import type { LocalSnapshot } from "@best/desktop-sdk";
import styles from "./archive-list.module.css";

const stamp = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

export function ArchiveList({
  snapshot,
  disabled,
  onConversation,
  popup,
}: {
  snapshot: LocalSnapshot;
  disabled: boolean;
  onConversation(
    op: "archiveConversation" | "restoreConversation" | "removeConversation",
    conversationId: string,
  ): void;
  popup: RefObject<HTMLDivElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const records = snapshot.archivedConversations ?? [];

  if (!records.length) return null;

  let matches: { record: (typeof records)[number]; owner: string }[] = [];
  if (open) {
    const projects = new Map(snapshot.projects.map((p) => [p.id, p]));
    const needle = query.trim().toLocaleLowerCase();
    matches = [...records]
      .map((record) => {
        const project = projects.get(record.projectId);
        return {
          record,
          owner: project ? project.alias || project.name : "未知项目",
          names: project ? [project.alias, project.name] : [],
        };
      })
      .filter(
        ({ record, names }) =>
          !needle ||
          record.title.toLocaleLowerCase().includes(needle) ||
          names.some((name) => name?.toLocaleLowerCase().includes(needle)),
      )
      .sort((a, b) => b.record.archivedAt - a.record.archivedAt);
  }

  function titleOf(record: { title: string }) {
    return record.title.trim() || "未命名会话";
  }
  function timeOf(value: number) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString();
  }
  function textOf(value: number) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : stamp.format(date);
  }

  return (
    <Popover.Root
      modal={false}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <Popover.Trigger
        type="button"
        render={<IconButton aria-label="已归档" />}
        title="已归档"
        disabled={disabled}
      >
        <Archive aria-hidden />
      </Popover.Trigger>
      <Popover.Portal container={popup}>
        <Popover.Positioner
          positionMethod="fixed"
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className={styles.position}
        >
          <Popover.Popup
            className={styles.popup}
            aria-label="已归档会话"
            initialFocus={(kind) =>
              kind === "keyboard" ? search.current : false
            }
          >
            <header className={styles.header}>
              <Popover.Title>已归档</Popover.Title>
              <Popover.Close
                render={<IconButton size="xs" aria-label="关闭已归档" />}
                title="关闭"
              >
                <X aria-hidden />
              </Popover.Close>
            </header>
            <div className={styles.search}>
              <Search aria-hidden />
              <Input
                ref={search}
                type="search"
                autoComplete="off"
                maxLength={200}
                placeholder="按标题或项目名搜索…"
                aria-label="搜索已归档会话"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && query) {
                    event.preventDefault();
                    event.stopPropagation();
                    setQuery("");
                  }
                }}
              />
            </div>
            <div className={styles.list}>
              {matches.map(({ record, owner }) => (
                <article key={record.conversationId} className={styles.item}>
                  <div className={styles.meta}>
                    <bdi className={styles.name} title={titleOf(record)}>
                      {titleOf(record)}
                    </bdi>
                    <small className={styles.owner} title={owner}>
                      {owner}
                    </small>
                    <small className={styles.info}>
                      <time
                        dateTime={timeOf(record.archivedAt) || undefined}
                      >
                        {textOf(record.archivedAt)}
                      </time>
                      {record.count > 1 && <> · 共 {record.count} 个会话</>}
                    </small>
                  </div>
                  <div className={styles.actions}>
                    <Button variant="ghost" size="xs"
                      type="button"
                      disabled={disabled}
                      title={
                        (record.count > 1 ? "恢复会话及分支 " : "恢复 ") +
                        titleOf(record)
                      }
                      aria-label={
                        (record.count > 1 ? "恢复会话及分支 " : "恢复 ") +
                        titleOf(record)
                      }
                      onClick={() =>
                        onConversation(
                          "restoreConversation",
                          record.conversationId,
                        )
                      }
                    >
                      恢复
                    </Button>
                    <IconButton size="xs"
                      type="button"
                      className={styles.remove}
                      disabled={disabled}
                      title={
                        (record.count > 1 ? "删除会话及分支 " : "删除 ") +
                        titleOf(record)
                      }
                      aria-label={
                        (record.count > 1 ? "删除会话及分支 " : "删除 ") +
                        titleOf(record)
                      }
                      onClick={() =>
                        onConversation(
                          "removeConversation",
                          record.conversationId,
                        )
                      }
                    >
                      <Trash2 aria-hidden />
                    </IconButton>
                  </div>
                </article>
              ))}
              {!matches.length && (
                <p className={styles.empty} role="status">
                  未找到匹配的已归档会话
                </p>
              )}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
