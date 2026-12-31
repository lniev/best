import { Button } from "@best/ui/button";
import type { ChatActivity, ChatMessage } from "@best/contracts";
import { GitFork, Globe, Plug } from "lucide-react";
import type { ComponentType } from "react";
import type { ChatViewProps } from "../../_lib/chat-view";
import styles from "./tool-sources.module.css";

export type ToolSourcesProps = {
  chat: Pick<ChatViewProps, "messages" | "conversationId"> &
    Partial<
      Pick<
        ChatViewProps,
        "hasOlderMessages" | "loadingOlderMessages" | "onOlderMessages"
      >
    >;
};

type Glyph = ComponentType<{ "aria-hidden"?: boolean | "true" }>;
type SourceAction = { key: string; label: string; count: number };
export type ToolSourceGroup = {
  key: string;
  label: string;
  icon: Glyph;
  actions: SourceAction[];
};

type SourceData = Extract<ChatActivity, { kind: "mcp" | "tool" }>;
type Target = { group: string; label: string; icon: Glyph; action: string };

const WEB_SERVICES = new Set([
  "web_search",
  "websearch",
  "网页搜索",
  "联网搜索",
  "网络搜索",
]);
const WEB_SEARCH = new Set(["web_search", "search_web", "search", "websearch"]);
const WEB_OPEN = new Set([
  "open_url",
  "open",
  "open_page",
  "open_webpage",
  "openurl",
  "openpage",
  "openwebpage",
]);

function normalize(value: string) {
  return value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[\s_.-]+/g, "_")
    .toLowerCase();
}

export function toolLabel(name: string) {
  return (
    name
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/[_.-]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join(" ") || name
  );
}

function webAction(name: string) {
  const key = normalize(name);
  return WEB_SEARCH.has(key) ? "已搜索" : WEB_OPEN.has(key) ? "打开网页" : null;
}

function targetFor(data: SourceData): Target | null {
  const rawService = data.kind === "mcp" ? data.service.trim() : "";
  const service = data.kind === "mcp" ? normalize(data.service) : "";
  if (data.kind === "tool" || WEB_SERVICES.has(service)) {
    if (
      data.kind === "tool" &&
      ["search", "open"].includes(normalize(data.name))
    )
      return null;
    const action = webAction(data.name);
    return action
      ? { group: "web", label: "网页搜索", icon: Globe, action }
      : null;
  }
  return {
    group: `mcp:${rawService}:${data.connection}`,
    label: `${rawService} · ${data.connection === "local" ? "本地" : "远程"}`,
    icon: /^github(?:$|[ ._-])/i.test(rawService) ? GitFork : Plug,
    action: data.name.trim(),
  };
}

export function collectToolSources(
  messages: readonly ChatMessage[],
  conversationId: string | null,
): ToolSourceGroup[] {
  if (!conversationId) return [];
  const seen = new Set<string>();
  const groups = new Map<
    string,
    {
      key: string;
      label: string;
      icon: Glyph;
      actions: Map<string, SourceAction>;
    }
  >();
  for (const message of messages) {
    if (
      message.role !== "assistant" ||
      message.redacted ||
      message.status !== "completed" ||
      message.conversationId !== conversationId
    )
      continue;
    for (const { part } of message.activities ?? []) {
      if (part?.type !== "data-activity") continue;
      const dedupe = `@${message.id.toLowerCase()}:${part.id.toLowerCase()}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      const data = part.data;
      if (
        data.status !== "completed" ||
        (data.kind !== "mcp" && data.kind !== "tool")
      )
        continue;
      const target = targetFor(data);
      if (!target) continue;
      const key = target.action;
      let group = groups.get(target.group);
      if (!group) {
        group = {
          key: target.group,
          label: target.label,
          icon: target.icon,
          actions: new Map(),
        };
        groups.set(target.group, group);
      }
      const action = group.actions.get(key);
      if (action) action.count += 1;
      else
        group.actions.set(key, {
          key,
          label:
            target.group === "web" ? target.action : toolLabel(target.action),
          count: 1,
        });
    }
  }
  return [...groups.values()].map(({ key, label, icon, actions }) => ({
    key,
    label,
    icon,
    actions: [...actions.values()].sort((a, b) => b.count - a.count),
  }));
}

export function ToolSources({ chat }: ToolSourcesProps) {
  const groups = collectToolSources(chat.messages, chat.conversationId);
  const hasOlder = !!chat.hasOlderMessages;
  if (!groups.length && !hasOlder) return null;
  const loading = !!chat.loadingOlderMessages;
  return (
    <section className={styles.sources} aria-label="工具来源">
      {groups.length > 0 && (
        <ul className={styles.groups}>
          {groups.map((group) => {
            const Icon = group.icon;
            return (
              <li key={group.key} className={styles.group}>
                <div className={styles.heading}>
                  <span className={styles.icon} aria-hidden="true">
                    <Icon aria-hidden="true" />
                  </span>
                  <bdi className={styles.service} title={group.label}>
                    {group.label}
                  </bdi>
                </div>
                <ul className={styles.actions}>
                  {group.actions.map((action) => (
                    <li key={action.key} className={styles.action}>
                      <bdi className={styles.name} title={action.label}>
                        {action.label}
                      </bdi>
                      <span className={styles.count}>{action.count} 次</span>
                    </li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      )}
      {hasOlder && (
        <div className={styles.older}>
          <span className={styles.note}>仅统计已加载消息</span>
          {chat.onOlderMessages && (
            <Button
              type="button"
              variant="ghost"
              loading={loading}
              onClick={chat.onOlderMessages}
            >
              {loading ? "加载中…" : "加载更早记录"}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
