import { FeedbackState } from "../../_components/feedback";
import { Button } from "@best/ui/button";
import { Check, Globe, Monitor, Puzzle } from "lucide-react";
import type { ChatTool } from "../_lib/chat-mcp";
import type { ChatPluginChoice, ChatPluginOptions } from "../_lib/chat-plugins";
import ui from "./chat-tools.module.css";

type Source =
  | { personal: ChatTool }
  | { options: ChatPluginOptions; tool: ChatPluginOptions["tools"][number] };

export function ChatToolOptions({
  items,
  sources,
  term,
  personal,
  plugin,
  full,
  onPersonal,
  onPlugin,
}: {
  items: ChatTool[];
  sources: ChatPluginOptions[];
  term: string;
  personal: ChatTool[];
  plugin?: ChatPluginChoice;
  full: boolean;
  onPersonal: (next: ChatTool[]) => void;
  onPlugin: (next?: ChatPluginChoice) => void;
}) {
  const groups = new Map<string, Source[]>();
  function add(id: string, source: Source) {
    const key = id.split("@")[0];
    const group = groups.get(key);
    if (group) group.push(source);
    else groups.set(key, [source]);
  }
  for (const options of sources) {
    for (const tool of options.tools) add(tool.link.toolId, { options, tool });
  }
  for (const item of items) add(item.id, { personal: item });
  const search = term.trim().toLowerCase();
  const visible = [...groups].filter(([, group]) =>
    group.some((source) => {
      const fields =
        "personal" in source
          ? [
              source.personal.name,
              source.personal.service,
              source.personal.description,
              source.personal.id,
            ]
          : [
              source.tool.name,
              source.tool.service,
              source.tool.origin,
              source.options.plugin.name,
            ];
      return fields.some((s) => s.toLowerCase().includes(search));
    }),
  );
  if (!visible.length)
    return (
      <FeedbackState compact tone="empty" title={search
          ? "未找到匹配的工具"
          : "暂无可用工具，请在扩展中心的 MCP 页逐项启用工具。"} />
    );

  function checked(source: Source) {
    return "personal" in source
      ? personal.includes(source.personal)
      : !!plugin?.selected.includes(source.tool);
  }
  function toggle(source: Source) {
    if ("personal" in source) {
      const item = source.personal;
      onPersonal(
        checked(source)
          ? personal.filter((t) => t !== item)
          : [...personal, item],
      );
      return;
    }
    const { options, tool } = source;
    if (!options.current()) return;
    const previous = plugin?.selected ?? [];
    const selected = checked(source)
      ? previous.filter((t) => t !== tool)
      : [...previous, tool];
    onPlugin(selected.length ? { options, selected } : undefined);
  }

  return visible.map(([key, group]) => {
    const picked = group.some(checked);
    return (
      <div key={key} className={ui.item} role="group" aria-label="工具来源">
        {group.map((source) => {
          const direct = "personal" in source;
          const item = direct ? source.personal : source.tool;
          const local = direct && source.personal.transport === "stdio";
          const Icon = direct ? (local ? Monitor : Globe) : Puzzle;
          const selected = checked(source);
          const other = !direct && plugin && plugin.options !== source.options;
          return (
            <Button variant="ghost"
              key={direct ? "personal" : source.tool.link.linkId}
              type="button"
              aria-pressed={selected}
              disabled={!selected && (picked || !!other || full)}
              onClick={() => toggle(source)}
            >
              <Icon aria-hidden />
              <span>
                <strong>
                  <bdi>{item.name}</bdi>
                </strong>
                <small>
                  {direct ? (
                    "个人工具"
                  ) : (
                    <>
                      插件 · <bdi>{source.options.plugin.name}</bdi>{" "}
                      <bdi>{source.options.plugin.version}</bdi>
                    </>
                  )}
                </small>
                <small>
                  {local ? "本机" : "远程"} · <bdi>{item.service}</bdi> · 修订{" "}
                  {direct
                    ? source.personal.revision
                    : source.tool.link.revision}
                </small>
                <bdi>
                  {direct ? source.personal.description : source.tool.origin}
                </bdi>
                {!selected && (picked || other) && (
                  <small>
                    {picked
                      ? "请先取消此工具的已选来源"
                      : "每轮限一个插件，请先取消已选插件工具"}
                  </small>
                )}
              </span>
              {selected && <Check aria-hidden />}
            </Button>
          );
        })}
      </div>
    );
  });
}
