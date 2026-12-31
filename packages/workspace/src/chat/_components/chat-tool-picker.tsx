import { Button } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { FeedbackState } from "../../_components/feedback";
import { ManagementSearch } from "../../_components/management";
import { SKILL_PACKAGE_LIMITS } from "@best/contracts";
import { Globe, Monitor, Puzzle, X, type LucideIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { loadChatTools, sameTool, type ChatTool } from "../_lib/chat-mcp";
import {
  validToolChoice,
  type ChatPlugin,
  type ChatPluginChoice,
  type ChatPluginOptions,
} from "../_lib/chat-plugins";
import type { ChatViewProps } from "../_lib/chat-view";
import { ChatToolOptions } from "./chat-tool-options";
import styles from "./chat.module.css";
import ui from "./chat-tools.module.css";

type ToolProps = NonNullable<ChatViewProps["tools"]>;
const limit = SKILL_PACKAGE_LIMITS.dependencies;

export function ComposerChip({
  icon: Icon, label, title = label, removeLabel, onRemove,
}: {
  icon: LucideIcon;
  label: string;
  title?: string;
  removeLabel: string;
  onRemove(): void;
}) {
  return (
    <Button type="button" variant="outline" className={styles.skillTag}
      title={title} aria-label={removeLabel} onClick={onRemove}>
      <Icon aria-hidden />
      <bdi>{label}</bdi>
      <X aria-hidden />
    </Button>
  );
}

export function SelectedTools({ selected, change, plugin, choose }: ToolProps) {
  if (!selected.length && !plugin) return null;
  return (
    <div className={ui.tags} aria-label="本轮工具" role="group">
      {plugin?.selected.map((tool) => {
        const { name, version } = plugin.options.plugin;
        const label = `插件 ${name} ${version} · ${tool.service} · ${tool.name}`;
        return (
          <ComposerChip
            key={tool.link.linkId}
            icon={Puzzle}
            label={label}
            removeLabel={`移除工具：${label}`}
            onRemove={() => {
              const next = plugin.selected.filter((item) => item !== tool);
              if (plugin.options.current())
                choose?.(
                  selected,
                  next.length
                    ? { options: plugin.options, selected: next }
                    : undefined,
                );
            }}
          />
        );
      })}
      {selected.map((tool) => (
        <ComposerChip
          key={tool.id}
          icon={tool.transport === "stdio" ? Monitor : Globe}
          label={`个人 · ${tool.service} · ${tool.name}`}
          title={`个人工具 · ${tool.service} · ${tool.name}`}
          removeLabel={`移除工具：${tool.service} · ${tool.name}`}
          onRemove={() => change(selected.filter((item) => item !== tool))}
        />
      ))}
    </div>
  );
}

export function ChatToolPicker({
  open,
  ...props
}: ToolProps & { open: boolean; close(): void }) {
  return open ? <ToolDialog {...props} /> : null;
}

type Read = ChatPluginOptions | "loading" | "failed" | "expired";
function ToolDialog({
  api,
  selected,
  change,
  plugins,
  plugin,
  choose,
  pluginExpired,
  close,
}: ToolProps & { close: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [term, setTerm] = useState("");
  const [items, setItems] = useState<ChatTool[] | null>();
  const [choice, setChoice] = useState<ChatTool[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<ChatPluginChoice | null | undefined>(
    pluginExpired ? null : plugin,
  );
  const [reads, setReads] = useState<Record<string, Read>>(() =>
    plugin ? { [plugin.options.plugin.at.installationId]: plugin.options } : {},
  );
  const requests = useRef(new Map<string, AbortController>());

  useLayoutEffect(() => {
    const active = requests.current;
    return () => {
      for (const controller of active.values()) controller.abort();
      active.clear();
    };
  }, []);

  useEffect(() => {
    const request = new AbortController();
    void loadChatTools(api, request.signal).then(
      (result) => {
        if (request.signal.aborted || api.signal.aborted) return;
        setItems(result);
        setChoice(
          result.filter((item) =>
            selected.some((previous) => sameTool(item, previous)),
          ),
        );
      },
      () => {
        if (!request.signal.aborted) setItems(null);
      },
    );
    return () => request.abort();
  }, [api, attempt, selected]);

  useLayoutEffect(() => {
    const watch = new AbortController();
    for (const [id, value] of Object.entries(reads)) {
      if (typeof value === "string") continue;
      function expire() {
        setReads((previous) =>
          previous[id] === value ? { ...previous, [id]: "expired" } : previous,
        );
        setDraft((previous) => (previous?.options === value ? null : previous));
      }
      if (!value.current()) expire();
      else
        value.signal.addEventListener("abort", expire, {
          signal: watch.signal,
        });
    }
    return () => watch.abort();
  }, [reads]);

  async function load(source: ChatPlugin) {
    const id = source.at.installationId;
    const request = new AbortController();
    requests.current.get(id)?.abort();
    requests.current.set(id, request);
    setReads((previous) => ({ ...previous, [id]: "loading" }));
    const result = await source
      .open(request.signal)
      .catch(() => "failed" as const);
    if (!request.signal.aborted)
      setReads((previous) => ({ ...previous, [id]: result }));
  }

  const options = Object.values(reads).filter(
    (value): value is ChatPluginOptions =>
      typeof value !== "string" && value.current(),
  );
  const chosen = draft && draft.options.current() ? draft : undefined;
  const expired = draft === null || (!!draft && !chosen);
  const count = choice.length + (chosen?.selected.length ?? 0);
  function finish() {
    if (
      !items ||
      api.signal.aborted ||
      expired ||
      !validToolChoice(choice, chosen)
    )
      return;
    // The committed snapshot must survive closing the picker.
    if (chosen)
      requests.current.delete(chosen.options.plugin.at.installationId);
    if (choose && (chosen || plugin || pluginExpired)) choose(choice, chosen);
    else change(choice);
    close();
  }
  return (
    <Dialog
      className={ui.picker}
      title="本轮工具"
      closeLabel="关闭工具选择"
      description="仅本条消息可用，已启用工具调用及结果发送无需再次确认。"
      initialFocus={input}
      onClose={close}
      footer={
        <>
          <span className={ui.count} role="status">
            已选 {count} / {limit}
          </span>
          <Button
            type="button"
            variant="ghost"
            disabled={!count}
            onClick={() => {
              setChoice([]);
              if (!expired) setDraft(undefined);
            }}
          >
            清空
          </Button>
          <Button type="button" disabled={!items || expired} onClick={finish}>
            完成
          </Button>
        </>
      }
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter" && event.target instanceof HTMLInputElement)
          event.preventDefault();
      }}
    >
      {choose && !!plugins?.length && (
        <div
          className={ui.plugins}
          role="group"
          aria-label="查看插件已绑定的工具"
        >
          {plugins.map((source) => {
            const id = source.at.installationId;
            const state = reads[id];
            return (
              <div key={id}>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={
                    state === "loading" || typeof state === "object"
                  }
                  onClick={() => {
                    if (state !== "loading" && typeof state !== "object")
                      void load(source);
                  }}
                >
                  <Puzzle aria-hidden />
                  <bdi>
                    {source.name} {source.version}
                  </bdi>
                  <span>
                    {state === "loading"
                      ? "核对中…"
                      : state === "failed"
                        ? "重试"
                        : state === "expired"
                          ? "重新查看"
                          : state
                            ? `已绑定 ${state.tools.length} 项`
                            : "查看已绑定工具"}
                  </span>
                </Button>
                {state === "failed" && (
                  <FeedbackState compact tone="error" title="无法核对插件工具，请重试。" />
                )}
                {typeof state === "object" && !state.tools.length && (
                  <FeedbackState compact tone="empty" title="暂无可用工具，请到扩展中心的插件详情中绑定工具。" />
                )}
              </div>
            );
          })}
        </div>
      )}
      <ManagementSearch
        className={ui.search}
        inputRef={input}
        value={term}
        label="搜索工具"
        placeholder="搜索工具或服务"
        onChange={setTerm}
        onEscape={close}
      />
      <div className={ui.list}>
        {items === undefined ? (
          <FeedbackState compact tone="loading" title="正在核对可用工具…" />
        ) : items === null ? (
          <FeedbackState compact tone="error" title="暂时无法加载工具。"
            actions={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setItems(undefined);
                  setAttempt((a) => a + 1);
                }}
              >
                重新加载
              </Button>
            }
          />
        ) : (
          <ChatToolOptions
            items={items}
            sources={options}
            term={term}
            personal={choice}
            plugin={chosen}
            full={count >= limit}
            onPersonal={setChoice}
            onPlugin={setDraft}
          />
        )}
      </div>
      {expired && (
        <FeedbackState compact tone="warning" role="alert" title="插件工具已失效，请重新选择。"
          actions={
            <Button type="button" variant="outline" size="sm" onClick={() => setDraft(undefined)}>
              本轮不用插件
            </Button>
          }
        />
      )}
    </Dialog>
  );
}
