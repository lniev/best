import { lazy, Suspense, useRef, useState } from "react";
import { createTwoFilesPatch } from "diff";
import { Button } from "@best/ui/button";
import { Globe } from "lucide-react";
import { ManagementFilters, ManagementNotice } from "../management";
import { ToolToolbar } from "../tool-panel";
import { BrowserToolbar } from "../tools/browser";
import { TerminalFrame, TerminalOutput, TerminalServiceRow, type TerminalMode } from "../tools/terminal";
import { DiffMode, FileTreeView, Patch } from "../tools/review";
import type { CodeBuffer } from "../tools/editor";
import styles from "./tools-preview.module.css";

const CodeEditor = lazy(() => import("../tools/editor"));
const modes = [
  { value: "files", label: "文件树" },
  { value: "editor", label: "代码编辑器" },
  { value: "changes", label: "Diff 审阅" },
  { value: "terminal", label: "内置终端" },
  { value: "browser", label: "浏览器" },
] as const;
type Mode = (typeof modes)[number]["value"];
type Sample = ReturnType<typeof sample>;

function sample(path: string, original: string, saved: string) {
  const buffer: CodeBuffer = { source: { doc: saved } };
  const text = () => buffer.state?.doc.toString() ?? saved;
  return {
    path, original, buffer, text,
    dirty: () => text() !== saved,
    update(state: CodeBuffer["state"]) { buffer.state = state; },
    save() { saved = text(); },
  };
}

function sampleFiles() {
  return [
    sample("src/status.ts",
      'export function status(count: number) {\n  return "待处理 " + count;\n}\n',
      'export function status(count: number) {\n  if (count === 0) {\n    return "已全部完成";\n  }\n\n  return `还有 ${count} 项待处理`;\n}\n'),
    sample("src/theme.css", ".title { color: black; }\n", ".title {\n  color: var(--ev-text-primary);\n  font: var(--ev-type-section);\n}\n"),
    sample("README.md", "# 任务清单\n", "# 任务清单\n\n完成所有任务后显示「已全部完成」。\n"),
  ];
}

function TerminalSample() {
  const [mode, select] = useState<TerminalMode>("terminal");
  const [running, run] = useState(true);
  return (
    <TerminalFrame
      density="inherit" title="示例项目" mode={mode} onModeChange={select}
      phase={running ? "running" : "exited"} onStart={() => run(true)} onStop={() => run(false)}
      services={
        <TerminalServiceRow
          service={{
            name: "清单预览", port: 4311, state: running ? "running" : "stopped",
            source: "managed", cwd: "example/web", command: "pnpm dev",
          }}
          actions={<Button variant="outline" onClick={() => run(!running)}>{running ? "停止服务" : "启动服务"}</Button>}
        />
      }
    >
      <TerminalOutput>
        {["$ pnpm dev", "示例页面已就绪", "http://localhost:4311", "", running ? "正在等待文件变化…" : "示例进程已停止"].join("\n")}
      </TerminalOutput>
    </TerminalFrame>
  );
}

const examples = [
  { address: "https://example.invalid/tasks", title: "任务清单", text: "还有 1 项待处理", action: "查看任务" },
  { address: "https://example.invalid/tasks/1", title: "检查空列表", text: "完成最后一项时显示「已全部完成」。", action: "返回清单" },
];

// The address bar only changes an index into local fixtures. It cannot
// navigate, create a webview or access a profile.
function BrowserSample() {
  const [index, change] = useState(0);
  const [visited, setVisited] = useState(false);
  const [value, edit] = useState(examples[0].address);
  const [stars, setStars] = useState<number[]>([]);
  const [message, notify] = useState("");
  const current = examples[index];
  function go(next: number) {
    if (next === 1) setVisited(true);
    change(next);
    edit(examples[next].address);
    notify("");
  }
  return (
    <>
      <BrowserToolbar
        density="inherit"
        value={value}
        onChange={edit}
        onSubmit={address => {
          const next = examples.findIndex(item => item.address === address.trim());
          if (next < 0) notify("预览只支持内置示例页面，未访问该网址。");
          else go(next);
        }}
        canGoBack={index > 0}
        canGoForward={index === 0 && visited}
        onBack={() => go(0)} onForward={() => go(1)}
        onReload={() => { go(index); notify("已刷新示例页面"); }}
        bookmarked={stars.includes(index)}
        onBookmark={() => setStars(ids => ids.includes(index) ? ids.filter(id => id !== index) : [...ids, index])}
      />
      <div className={styles.page}>
        <Globe aria-hidden />
        <h3>{current.title}</h3>
        <p>{current.text}</p>
        <Button variant="outline" onClick={() => go(1 - index)}>{current.action}</Button>
        {message && <ManagementNotice>{message}</ManagementNotice>}
      </div>
    </>
  );
}

function Changes({ file, text }: { file: Sample; text: string }) {
  const [split, setSplit] = useState(false);
  const patch = file.original !== text && createTwoFilesPatch(
    "a/" + file.path, "b/" + file.path, file.original, text, undefined, undefined,
    { maxEditLength: 8192, timeout: 120 },
  );
  return (
    <>
      <ToolToolbar density="inherit" actions={<DiffMode split={split} toggle={() => setSplit(!split)} />}>
        <bdi>{file.path}</bdi>
      </ToolToolbar>
      <div className={styles.patch}>
        {patch ? <Patch patch={patch} split={split} /> :
          <ManagementNotice>{patch === false ? "没有变更" : "示例变更过大，无法展示差异"}</ManagementNotice>}
      </div>
    </>
  );
}

export function ToolsPreview() {
  const [mode, select] = useState<Mode>("files");
  const [revision, refresh] = useState(0);
  const [files] = useState(sampleFiles);
  const [file, choose] = useState(files[0]);
  const [dirty, setDirty] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const editor = mode === "editor" || mode === "files";
  return (
    <div data-tools-preview="">
      <div className={styles.tabs}>
        <ManagementFilters<Mode> label="开发工具类型" options={modes} value={mode} onChange={select} />
      </div>
      <div className={styles.frame} ref={frame}>
        {mode === "files" && (
          <div className={styles.tree}>
            <FileTreeView
              title="示例项目" density="inherit" defaultExpanded={["src"]}
              revision={revision} onRefresh={() => refresh(value => value + 1)}
              load={async path => ({
                entries: path === "src"
                  ? files.filter(item => item.path.startsWith("src/")).map(item => ({ name: item.path.slice(4), kind: "file" as const }))
                  : [{ name: "src", kind: "directory" }, { name: "README.md", kind: "file" }],
              })}
              onOpen={path => {
                const next = files.find(item => item.path === path);
                if (!next) return;
                choose(next);
                setDirty(next.dirty());
                if ((frame.current?.clientWidth ?? 0) < 620) select("editor");
              }}
            />
          </div>
        )}
        {editor && (
          <div className={styles.editor}>
            <Suspense fallback={<ManagementNotice>正在打开编辑器…</ManagementNotice>}>
              <CodeEditor
                path={file.path} buffer={file.buffer} density="inherit" dirty={dirty}
                onUpdate={state => {
                  file.update(state);
                  setDirty(file.dirty());
                }}
                onSave={() => {
                  file.save();
                  setDirty(false);
                }}
              />
            </Suspense>
          </div>
        )}
        {mode === "changes" && <Changes file={file} text={file.text()} />}
        <div hidden={mode !== "terminal"} className={styles.pane}><TerminalSample /></div>
        <div hidden={mode !== "browser"} className={styles.pane}><BrowserSample /></div>
      </div>
      <p className={styles.note}>
        {mode === "browser" ? "仅在两个内置页面间切换，不访问网络。" :
          mode === "terminal" ? "模拟终端输出和服务状态，不运行命令。" :
            "修改只保存在本页。Diff 比较原始内容与当前草稿，重置可恢复示例文件。"}
      </p>
    </div>
  );
}
