import type {
  CloudAttachment,
  CloudFile,
  CloudFileQuery,
} from "@best/contracts";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Plus } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { ManagementNotice } from "../../../_components/management";
import { fileIcon } from "./file-kind";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useWorkspaceApi } from "../../../api";
import { FileLibrary } from "./index";
import { FilePreview } from "./file-preview";
import styles from "./summary-files.module.css";
import {
  FRIENDLY_ERROR,
  LIBRARY_REMOVED,
  formatBytes,
  matchesFile,
  saveLibraryFile,
  type AuthOwner,
} from "./api";

type Props = {
  conversationId: string;
  refreshKey: string;
  attachments?: CloudAttachment[];
  onAttachmentsChange?: (items: CloudAttachment[]) => void;
  toolSources?: ReactNode;
};
type Group = NonNullable<CloudFileQuery["group"]>;
type Preview = {
  file: CloudFile;
  attachment?: CloudAttachment;
  loading: boolean;
  failed: boolean;
};

const GROUPS: readonly [Group, string][] = [
  ["source", "来源"],
  ["artifact", "产物"],
];

function useFiles(conversationId: string, group: Group, refreshKey: string) {
  const { api, auth } = useWorkspaceApi();
  const userId = auth.getSnapshot().user?.id;
  return useInfiniteQuery({
    queryKey: ["chat", userId, "files", conversationId, group, refreshKey],
    enabled: !!userId,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      api.listCloudFiles(
        { conversationId, group, cursor: pageParam ?? undefined },
        { baseUrl: window.location.origin, signal },
      ),
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
}

export function SummaryFiles({
  conversationId,
  refreshKey,
  attachments = [],
  onAttachmentsChange,
  toolSources,
}: Props) {
  const { api, auth } = useWorkspaceApi();
  const queryClient = useQueryClient();
  const [owner] = useState<AuthOwner>(() => auth.getSnapshot());
  const userId = auth.getSnapshot().user?.id;
  const [open, setOpen] = useState<Record<Group, boolean>>({
    source: false,
    artifact: false,
  });
  const [picking, setPicking] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const latest = useRef({ attachments, onAttachmentsChange });
  const request = useRef<AbortController | null>(null);
  const previous = useRef<HTMLButtonElement | null>(null);
  const source = useFiles(conversationId, "source", refreshKey);
  const artifact = useFiles(conversationId, "artifact", refreshKey);

  useLayoutEffect(() => {
    latest.current = { attachments, onAttachmentsChange };
  }, [attachments, onAttachmentsChange]);
  const authorized = useCallback(
    () => owner.user !== null && auth.getSnapshot().user === owner.user,
    [auth, owner],
  );

  useLayoutEffect(() => {
    const cancel = () => {
      request.current?.abort();
      request.current = null;
      setPreview(undefined);
      setPicking(false);
      setBusy(null);
      setError("");
    };
    const stop = auth.subscribe(() => {
      if (!authorized()) cancel();
    });
    if (!authorized()) cancel();
    return () => {
      stop();
      request.current?.abort();
      request.current = null;
    };
  }, [auth, authorized]);

  useLayoutEffect(() => {
    const onRemoved = () => {
      if (!authorized()) return;
      request.current?.abort();
      request.current = null;
      setPreview(undefined);
      setError("");
      setBusy(null);
      void queryClient.resetQueries({
        queryKey: ["chat", userId, "files", conversationId],
      });
    };
    window.addEventListener(LIBRARY_REMOVED, onRemoved);
    return () => window.removeEventListener(LIBRARY_REMOVED, onRemoved);
  }, [conversationId, queryClient, userId, authorized]);

  useLayoutEffect(() => {
    if (!preview && previous.current) {
      previous.current.focus({ preventScroll: true });
      previous.current = null;
    }
  }, [preview]);

  async function openPreview(file: CloudFile) {
    if (busy || !authorized()) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setPreview({ file, loading: true, failed: false });
    try {
      const attachment = await api.getCloudFile(file.id, {
        baseUrl: window.location.origin,
        signal: controller.signal,
      });
      const fresh = request.current === controller && authorized();
      if (fresh)
        setPreview({
          file,
          attachment,
          loading: false,
          failed: !matchesFile(file, attachment),
        });
    } catch {
      if (
        request.current === controller &&
        !controller.signal.aborted &&
        authorized()
      )
        setPreview({ file, loading: false, failed: true });
    } finally {
      if (request.current === controller) request.current = null;
    }
  }
  function closePreview() {
    request.current?.abort();
    request.current = null;
    setPreview(undefined);
  }
  async function download(file: CloudFile) {
    if (busy || !authorized()) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(file.id);
    setError("");
    try {
      const saved = await saveLibraryFile(
        file,
        api,
        controller.signal,
        authorized,
      );
      const fresh = request.current === controller && authorized();
      if (fresh && !saved) setError("下载已取消或未能保存。");
    } catch (err) {
      const fresh = request.current === controller && authorized();
      if (fresh && !(err instanceof DOMException && err.name === "AbortError"))
        setError(FRIENDLY_ERROR);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy((cur) => (cur === file.id ? null : cur));
      }
    }
  }
  function attachFiles(items: CloudAttachment[]) {
    if (!authorized()) return;
    request.current?.abort();
    request.current = null;
    latest.current.onAttachmentsChange?.([
      ...latest.current.attachments,
      ...items,
    ]);
    setPicking(false);
  }

  if (picking && !onAttachmentsChange) setPicking(false);
  const results: Record<Group, typeof source> = { source, artifact };
  return (
    <>
      {preview && (
        <div className={styles.preview}>
          <FilePreview {...preview} onBack={closePreview} onRetry={() => void openPreview(preview.file)} />
        </div>
      )}
      <div className={styles.groups} hidden={!!preview}>
        {picking && onAttachmentsChange && (
          <FileLibrary
            conversationId={conversationId}
            existing={attachments}
            onAttach={attachFiles}
            onClose={() => setPicking(false)}
          />
        )}
        {GROUPS.map(([group, label]) => {
          const query = results[group];
          const rows = new Map<string, CloudFile>();
          for (const page of query.data?.pages ?? []) {
            for (const file of page.list) rows.set(file.id, file);
          }
          const files = [...rows.values()];
          const shown = open[group] ? files : files.slice(0, 3);
          const expanded = open[group];
          return (
            <section key={group} className={styles.group} aria-label={label}>
              <header className={styles.heading}>
                <h4 className={styles.label}>{label}</h4>
                {group === "source" && onAttachmentsChange && (
                  <IconButton
                    type="button"
                    aria-label="从文件库添加来源"
                    disabled={busy !== null}
                    title="从文件库添加到当前草稿"
                    onClick={() => setPicking(true)}
                  >
                    <Plus aria-hidden />
                  </IconButton>
                )}
              </header>
              {query.isPending ? (
                <p className={styles.status}>正在加载…</p>
              ) : query.isError && !files.length ? (
                <ManagementNotice tone="warning" actions={
                  <Button type="button" variant="ghost" onClick={() => void query.refetch()}>重试</Button>
                }>无法加载文件列表。</ManagementNotice>
              ) : !files.length ? (
                group === "artifact" && <p className={styles.status}>暂无产物</p>
              ) : (
                <ul className={styles.list}>
                  {shown.map(file => {
                    const Icon = fileIcon(file.name, file.kind);
                    return (
                      <li key={file.id} className={styles.row}>
                        <Button type="button" variant="ghost" className={styles.file}
                          title={file.name} aria-label={`预览 ${file.name}`} disabled={busy !== null}
                          onClick={event => {
                            previous.current = event.currentTarget;
                            void openPreview(file);
                          }}>
                          <Icon aria-hidden />
                          <span>
                            <bdi>{file.name}</bdi>
                            {expanded && (
                              <small>{group === "source" ? "已附加到对话" : "生成文件"} · {formatBytes(file.sizeBytes)}</small>
                            )}
                          </span>
                        </Button>
                        <IconButton type="button" title="下载" aria-label={`下载 ${file.name}`}
                          disabled={busy !== null} loading={busy === file.id}
                          onClick={() => void download(file)}>
                          <Download aria-hidden />
                        </IconButton>
                      </li>
                    );
                  })}
                </ul>
              )}
              <div className={styles.more}>
                {(files.length > 3 || query.hasNextPage) && (
                  <Button type="button" variant="ghost"
                    disabled={busy !== null}
                    aria-expanded={expanded}
                    onClick={() =>
                      setOpen((prev) => ({ ...prev, [group]: !prev[group] }))
                    }
                  >
                    {expanded ? "收起" : "查看全部"}
                  </Button>
                )}
                {expanded && query.hasNextPage && (
                  <Button type="button" variant="ghost"
                    disabled={busy !== null}
                    loading={query.isFetchingNextPage}
                    onClick={() => void query.fetchNextPage()}
                  >
                    {query.isFetchingNextPage
                      ? "加载中…"
                      : query.isFetchNextPageError
                        ? "加载失败，重试"
                        : "加载更多"}
                  </Button>
                )}
              </div>
              {group === "source" && (
                <div className={styles.tools}>
                  {toolSources}
                  {query.isSuccess && !files.length && (
                    <p className={styles.status}>暂无来源</p>
                  )}
                </div>
              )}
            </section>
          );
        })}
        {error && <ManagementNotice tone="warning">{error}</ManagementNotice>}
      </div>
    </>
  );
}
