import { RefreshCw, X } from "lucide-react";
import styles from "./inspector.module.css";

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
  onChange,
  onClose,
  onRefresh,
}: {
  view: View;
  project?: boolean;
  browser?: boolean;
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
    <header className={styles.header}>
      <div
        role="tablist"
        data-project-browser={(browser && project) || undefined}
        aria-label="右侧栏视图"
      >
        {options.map((id, index) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-label={titles[id]}
            aria-selected={view === id}
            tabIndex={view === id ? 0 : -1}
            onClick={() => onChange(id)}
            onKeyDown={(event) => {
              const count = options.length;
              const next = {
                Home: 0,
                End: count - 1,
                ArrowLeft: (index + count - 1) % count,
                ArrowRight: (index + 1) % count,
              }[event.key];
              if (typeof next !== "number") return;
              event.preventDefault();
              event.currentTarget.parentElement
                ?.querySelectorAll("button")
                [next]?.focus();
              onChange(options[next]);
            }}
          >
            {id === "progress" ? (
              <>
                <span>{titles[id].slice(0, 2)}</span>
                {titles[id].slice(2)}
              </>
            ) : (
              titles[id]
            )}
          </button>
        ))}
      </div>
      {onRefresh && (
        <button
          type="button"
          title={refresh}
          aria-label={refresh}
          onClick={onRefresh}
        >
          <RefreshCw aria-hidden />
        </button>
      )}
      <button
        type="button"
        title="关闭右侧栏"
        aria-label="关闭右侧栏"
        onClick={onClose}
      >
        <X aria-hidden />
      </button>
    </header>
  );
}
