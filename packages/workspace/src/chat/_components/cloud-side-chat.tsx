"use client";
import { useMemo, useState, useRef, useEffect, useLayoutEffect } from "react";
import type { CloudAttachment } from "@best/contracts";
import { cloudAttachmentsSchema } from "@best/contracts";
import { type ProjectFileAccess, useSession } from "../../session";
import { useChatWorkspace } from "../_hooks/use-chat-workspace";
import { libraryAttachmentId } from "../_lib/library-attachments";
import { conversationRoute } from "../../routes";
import { ChatMessages } from "./chat-messages";
import { ChatComposer } from "./chat-composer";
import styles from "./chat.module.css";

export type ResourceChat = {
  name: string;
  current?: CloudAttachment;
  local: boolean;
  initialId?: string;
  onRoute: (id: string | null) => void;
  quote?: { key: number; text: string };
  extras: {
    id: string;
    name: string;
    read: (signal: AbortSignal) => Promise<CloudAttachment>;
  }[];
  save: (body: string, replace: boolean) => void;
  editable: boolean;
};

const CURRENT_REFRESH_ID = "__current__";

type CloudSideChatProps = {
  active: boolean;
  back(): void;
  onCreated?(conversationId: string): void;
  projectFiles?: ProjectFileAccess;
  resource?: ResourceChat;
};

export function CloudSideChat(props: CloudSideChatProps) {
  const { session } = useSession();
  // 父组件按 resource 的 id 作为 key 渲染 CloudSideChat，保证隔离状态。
  return session.status === "authenticated" ? (
    <Conversation {...props} key={session.user.id} user={session.user} />
  ) : null;
}

function Conversation({
  user,
  active,
  back,
  onCreated,
  projectFiles,
  resource,
}: CloudSideChatProps & {
  user: Parameters<typeof useChatWorkspace>[0]["user"];
}) {
  const [routeId, select] = useState<string | null>(() =>
    resource?.initialId ? conversationRoute(resource.initialId) : null,
  );
  const input = useRef<HTMLTextAreaElement>(null);
  const [attaching, setAttaching] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const attachAbort = useRef<AbortController | null>(null);

  // 路由变化回调始终取最新实现，但不随挂载触发。
  const onResourceRef = useRef(resource?.onRoute);
  useLayoutEffect(() => {
    onResourceRef.current = resource?.onRoute;
  }, [resource?.onRoute]);

  const router = useMemo(() => {
    const go = (path: string) => {
      let id: string | null | undefined;
      if (path === "/chat") id = null;
      else if (path.startsWith("/chat/")) id = conversationRoute(path.slice(6));
      if (id === undefined) return;
      select(id);
      onResourceRef.current?.(id);
    };
    return { push: go, replace: go };
  }, []);

  // An independent route and request gate keep the main conversation intact.
  const chat = useChatWorkspace({
    user,
    routeId,
    router,
    projectFiles: resource ? undefined : projectFiles,
  });
  const createdId = chat.createdChat?.id;
  const reported = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    // A later sidebar move must survive callback changes and tab switches.
    if (!onCreated || !createdId || reported.current === createdId) return;
    reported.current = createdId;
    onCreated(createdId);
  }, [createdId, onCreated]);
  const { attachments, onAttachmentsChange } = chat;
  // 每个渲染都同步最新会话，异步回调里不再引用过期状态。
  const latestChat = useRef(chat);
  useLayoutEffect(() => {
    latestChat.current = chat;
  }, [chat]);

  // 卸载时取消进行中的资料读取，避免过期结果覆盖新状态。
  useEffect(() => () => attachAbort.current?.abort(), []);

  // 首次打开全新的资料会话时预填当前资料为附件；不发送任何内容。
  // 存在初始引用或恢复了历史路由时不自动附加。
  const prefilledRef = useRef(false);
  useEffect(() => {
    if (!resource || prefilledRef.current) return;
    // 恢复的历史会话不再是全新资料会话，不自动附加。
    if (routeId !== null) {
      prefilledRef.current = true;
      return;
    }
    // 首个动作是引用时跳过自动附加，但仍视为已处理。
    if (resource.quote) {
      prefilledRef.current = true;
      return;
    }
    if (
      !resource.current ||
      chat.model?.kind !== "select" ||
      chat.loadingMessages
    ) {
      return;
    }
    prefilledRef.current = true;
    if (!onAttachmentsChange || attachments?.length) return;
    const next = [resource.current];
    if (!cloudAttachmentsSchema.safeParse(next).success) {
      // 超出可发送限制时不阻塞，仍允许通过引用方式提问。
      return;
    }
    onAttachmentsChange(next);
  }, [
    resource,
    routeId,
    attachments,
    onAttachmentsChange,
    chat.model?.kind,
    chat.loadingMessages,
  ]);

  // 引用键变化时，把引用内容和资料名补进草稿一次并聚焦；不触发附加整个文档。
  // 初始化为 undefined，保证第一条引用也能注入一次。
  const quotedRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!resource?.quote) return;
    if (quotedRef.current === resource.quote.key) return;
    if (chat.model?.kind !== "select" || chat.loadingMessages) return;
    quotedRef.current = resource.quote.key;
    const quoted = resource.quote.text
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    const source = `—— 引用自《${resource.name}》`;
    const latest = latestChat.current;
    latest.onDraftChange(
      latest.draft
        ? `${latest.draft}\n\n${quoted}\n${source}\n`
        : `${quoted}\n${source}\n`,
    );
    input.current?.focus();
  }, [resource, chat.model?.kind, chat.loadingMessages]);

  const sameAttachment = (a: CloudAttachment, b: CloudAttachment) => {
    const aId = libraryAttachmentId(a);
    const bId = libraryAttachmentId(b);
    if (aId !== undefined || bId !== undefined) {
      return aId !== undefined && aId === bId;
    }
    return (
      a.name === b.name &&
      a.kind === b.kind &&
      (a.kind === "text"
        ? b.kind === "text" && a.text === b.text
        : b.kind === "image" && a.data === b.data)
    );
  };

  const attachExtra = async (id: string) => {
    if (!resource) return;
    const started = latestChat.current;
    const extra =
      id === CURRENT_REFRESH_ID
        ? undefined
        : resource.extras.find((e) => e.id === id);
    if (id !== CURRENT_REFRESH_ID && !extra) return;
    attachAbort.current?.abort();
    const controller = new AbortController();
    attachAbort.current = controller;
    setAttaching(true);
    setAttachError(null);
    try {
      const attachment = extra
        ? await extra.read(controller.signal)
        : resource.current;
      if (controller.signal.aborted || !attachment) return;
      const latest = latestChat.current;
      // 读取期间切换了会话或已开始发送，结果视为过期并丢弃。
      if (latest.conversationId !== started.conversationId || latest.sending) {
        return;
      }
      const update = latest.onAttachmentsChange;
      if (!update) return;
      const base = latest.attachments ?? [];
      // 只替换内容完全相同的附件，其他文件一律保留。
      const combined = [
        ...base.filter((a) => !sameAttachment(a, attachment)),
        attachment,
      ];
      const parsed = cloudAttachmentsSchema.safeParse(combined);
      if (!parsed.success) {
        setAttachError("所选资料超出可发送限制，未能引用。");
        return;
      }
      // 保留原始实例（WeakMap 引用），不要克隆。
      update(combined);
    } catch {
      if (!controller.signal.aborted)
        setAttachError("读取所选资料失败，请重试。");
    } finally {
      if (attachAbort.current === controller) {
        attachAbort.current = null;
        setAttaching(false);
      }
    }
  };

  const lastSaved = [...chat.messages]
    .reverse()
    .find(
      (m) =>
        m.role === "assistant" &&
        m.status === "completed" &&
        !m.redacted &&
        m.content.trim().length > 0,
    );

  const warning =
    attachError ??
    (resource?.current &&
    !cloudAttachmentsSchema.safeParse([resource.current]).success
      ? "当前资料超出可发送限制，请改用引用提问。"
      : null);
  const busy = chat.sending || attaching;
  // 有错误时不视为空状态，交给会话界面展示错误。
  const empty = !chat.error && !chat.messages.length && !chat.loadingMessages;
  const attachOptions = [
    ...(resource?.current
      ? [{ id: CURRENT_REFRESH_ID, name: `${resource.name}（刷新）` }]
      : []),
    ...(resource?.extras ?? []).map((e) => ({ id: e.id, name: e.name })),
  ];

  return (
    <section
      aria-label={
        resource
          ? `Best Cloud 资料聊天：${resource.name}`
          : "Best Cloud 侧边聊天"
      }
      hidden={!active}
      data-model-pane=""
      className={styles.main}
      style={{
        height: "100%",
        minWidth: 0,
        display: active ? "flex" : "none",
        flexDirection: "column",
      }}
    >
      {resource ? (
        <header
          style={{
            display: "flex",
            gap: 8,
            padding: "8px 12px",
            alignItems: "center",
            borderBottom: "1px solid var(--line)",
            fontSize: 12,
            flexWrap: "wrap",
          }}
        >
          {/* 资料模式下即使发送中也允许关闭，父组件折叠时保持挂载。 */}
          <button type="button" onClick={back} title="返回">
            ←
          </button>
          <strong>{resource.name}</strong>
          {resource.local && (
            <span style={{ color: "var(--label)" }}>
              非云端资料，发送请留意内容
            </span>
          )}
          {attachOptions.length > 0 && (
            <select
              value=""
              aria-label="引用其他资料"
              title="引用其他资料"
              style={{
                maxWidth: "100%",
                background: "var(--field)",
                color: "var(--text)",
              }}
              disabled={chat.loadingMessages || busy}
              onChange={(e) => {
                const next = e.target.value;
                e.target.value = "";
                if (next) void attachExtra(next);
              }}
            >
              <option value="" disabled>
                引用其他资料
              </option>
              {attachOptions.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          )}
          <span style={{ color: "var(--label)", flexBasis: "100%" }}>
            发送后，所选附件和引用将交给 Best Cloud 并随会话保存。
          </span>
          {warning && (
            <span
              role="alert"
              style={{ color: "var(--danger)", flexBasis: "100%" }}
            >
              {warning}
            </span>
          )}
        </header>
      ) : (
        <header
          style={{
            display: "flex",
            gap: 12,
            padding: "10px 14px",
            alignItems: "center",
            borderBottom: "1px solid var(--line)",
            fontSize: 13,
          }}
        >
          <button
            type="button"
            disabled={chat.sending}
            onClick={back}
            title="返回本机 Agent"
          >
            ←
          </button>
          <strong>Best Cloud</strong>
          <span style={{ color: "var(--label)" }}>侧边聊天</span>
        </header>
      )}
      {empty ? (
        <div
          style={{
            flex: 1,
            display: "grid",
            placeItems: "center",
            color: "var(--label)",
            fontSize: 13,
            padding: 20,
          }}
        >
          {resource
            ? chat.error
              ? chat.error
              : "可直接提问，附件将随消息一起发送"
            : "可在输入框选择共享浏览器"}
        </div>
      ) : (
        <ChatMessages
          {...chat}
          key={`${user.id}:${chat.conversationId}`}
          active={active}
        />
      )}
      {resource && lastSaved && !chat.sending && (
        <div
          style={{
            display: "flex",
            gap: 8,
            padding: "6px 12px",
            borderTop: "1px solid var(--line)",
            fontSize: 12,
          }}
        >
          <button
            type="button"
            onClick={() => resource.save(lastSaved.content, false)}
          >
            存为页面
          </button>
          {resource.editable && (
            <button
              type="button"
              onClick={() => resource.save(lastSaved.content, true)}
            >
              预览替换
            </button>
          )}
        </div>
      )}
      <ChatComposer {...chat} active={active} welcome={false} input={input} side />
    </section>
  );
}
