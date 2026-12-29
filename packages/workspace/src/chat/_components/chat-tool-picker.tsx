import { Button } from "@best/ui/button";
import { SKILL_PACKAGE_LIMITS } from "@best/contracts";
import { Globe, Monitor, Puzzle, Search, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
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

export function SelectedTools({ selected, change, plugin, choose }: ToolProps) {
  if (!selected.length && !plugin) return null;
  return (
    <div className={ui.tags} aria-label="本轮工具" role="group">
      {plugin?.selected.map((tool) => {
        const { name, version } = plugin.options.plugin;
        const label = `插件 ${name} ${version} · ${tool.service} · ${tool.name}`;
        return (
          <button
            type="button"
            key={tool.link.linkId}
            className={styles.skillTag}
            title={label}
            aria-label={`移除工具：${label}`}
            onClick={() => {
              const next = plugin.selected.filter((item) => item !== tool);
              if (plugin.options.current())
                choose?.(
                  selected,
                  next.length
                    ? { options: plugin.options, selected: next }
                    : undefined,
                );
            }}
          >
            <Puzzle aria-hidden />
            <bdi>{label}</bdi>
            <X aria-hidden />
          </button>
        );
      })}
      {selected.map((tool) => (
        <button
          key={tool.id}
          type="button"
          className={styles.skillTag}
          title={`个人工具 · ${tool.service} · ${tool.name}`}
          aria-label={`移除工具：${tool.service} · ${tool.name}`}
          onClick={() => change(selected.filter((item) => item !== tool))}
        >
          {tool.transport === "stdio" ? (
            <Monitor aria-label="本机" />
          ) : (
            <Globe aria-label="远程" />
          )}
          <bdi>
            个人 · {tool.service} · {tool.name}
          </bdi>
          <X aria-hidden />
        </button>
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
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId();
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
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector("input")?.focus();
    const active = requests.current;
    return () => {
      dialog.close();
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
    <dialog
      ref={ref}
      className={ui.picker}
      aria-labelledby={title}
      onClose={(event) => {
        if (!event.currentTarget.open) close();
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter" && event.target instanceof HTMLInputElement)
          event.preventDefault();
      }}
    >
      <div className={ui.top}>
        <h2 id={title}>本轮工具</h2>
        <button
          className={styles.icon}
          type="button"
          aria-label="关闭工具选择"
          onClick={() => ref.current?.close()}
        >
          <X aria-hidden />
        </button>
      </div>
      <p>仅本条消息可用，已启用工具调用及结果发送无需再次确认。</p>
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
                <button
                  type="button"
                  aria-disabled={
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
                </button>
                {state === "failed" && (
                  <p role="alert">无法核对插件工具，请重试。</p>
                )}
                {typeof state === "object" && !state.tools.length && (
                  <p role="status">
                    暂无可用工具，请到扩展中心的插件详情中绑定工具。
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
      <label className={ui.search}>
        <Search aria-hidden size={16} />
        <input
          value={term}
          autoComplete="off"
          aria-label="搜索工具"
          placeholder="搜索工具或服务"
          onChange={(event) => setTerm(event.target.value)}
        />
      </label>
      <div className={ui.list}>
        {items === undefined ? (
          <p role="status">正在核对可用工具…</p>
        ) : items === null ? (
          <p role="alert">
            暂时无法加载工具。
            <button
              type="button"
              onClick={() => {
                setItems(undefined);
                setAttempt((a) => a + 1);
              }}
            >
              重新加载
            </button>
          </p>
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
        <p role="alert">
          插件工具已失效，请重新选择或
          <button type="button" onClick={() => setDraft(undefined)}>
            本轮不用插件
          </button>
          。
        </p>
      )}
      <div className={ui.actions}>
        <span role="status">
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
      </div>
    </dialog>
  );
}
