import { RefreshCw, X } from "lucide-react";
import { IconButton } from "@best/ui/button";
import { ToolToolbar, ToolTabs, ToolTabButton } from "../../_components/tool-panel";

const titles = {
  info: "摘要",
  progress: "执行进度",
  files: "文件",
  changes: "变更",
  browser: "浏览器",
};
type View = keyof typeof titles;

export function InspectorHeader({
  view,
  project,
  browser,
  panelId,
  density,
  onChange,
  onClose,
  onRefresh,
}: {
  view: View;
  project?: boolean;
  browser?: boolean;
  panelId?: string;
  density?: "compact" | "inherit";
  onChange(view: View): void;
  onClose(): void;
  onRefresh?(): void;
}) {
  const options: View[] = project
    ? ["info", "progress", "files", "changes"]
    : ["info", "progress"];
  if (browser) options.push("browser");
  const refresh = view === "files" ? "刷新文件树" : "刷新变更";
  return (
    <ToolToolbar
      density={density}
      actions={
        <>
          {onRefresh && (
            <IconButton type="button" title={refresh} aria-label={refresh} onClick={onRefresh}>
              <RefreshCw aria-hidden />
            </IconButton>
          )}
          <IconButton type="button" title="关闭右侧栏" aria-label="关闭右侧栏" onClick={onClose}>
            <X aria-hidden />
          </IconButton>
        </>
      }
    >
      <ToolTabs label="右侧栏视图">
        {options.map((id) => (
          <ToolTabButton
            key={id}
            selected={view === id}
            aria-controls={view === id ? panelId : undefined}
            onClick={() => onChange(id)}
          >
            {titles[id]}
          </ToolTabButton>
        ))}
      </ToolTabs>
    </ToolToolbar>
  );
}
