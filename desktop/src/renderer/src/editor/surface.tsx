import type { ReactNode } from "react";
import { Button, IconButton } from "@best/ui/button";
import CodeEditor from "@best/workspace/tools/editor";
import { Eye, RefreshCw } from "lucide-react";
import type { Buffer, Editors, FileTab } from "./buffers";
import { display, type FileTarget, type ReviewContext } from "../review/review";
import { clampPosition, columnOffset } from "../review/file-position";

export default function Surface({
  tab, buffer, editors, quote, reveal, children,
}: {
  quote?: ReviewContext["quote"];
  reveal: FileTarget;
  tab: FileTab;
  buffer: Buffer;
  editors: Editors;
  children?: ReactNode;
}) {
  const { request: { projectId, path }, loading, saving, dirty, external } = tab;
  const blocked = loading || saving;
  return (
    <CodeEditor
      path={display(path)}
      buffer={buffer}
      autoFocus
      dirty={dirty}
      saving={saving}
      blocked={blocked || !!external}
      onSave={() => void editors.save(tab)}
      onUpdate={state => editors.update(tab, buffer, state)}
      onQuote={quote ? selection => quote({ kind: "selection", path, ...selection }) : undefined}
      reveal={state => {
        // Each navigation consumes the link once. Returning to the tab
        // restores the user's own cursor and scroll position.
        if (!reveal.line || !editors.consumeReveal(tab, buffer, reveal)) return;
        const line = state.doc.line(clampPosition(reveal.line, state.doc.lines));
        return line.from + columnOffset(line.text, reveal.column);
      }}
      actions={
        <>
          <Button type="button" variant="ghost" disabled={blocked || dirty}
            title={dirty ? "请先保存或关闭标签" : "返回只读预览"}
            onClick={() => editors.close(projectId, path)}>
            <Eye aria-hidden />预览
          </Button>
          <IconButton type="button" disabled={blocked} title="检查磁盘变更" aria-label="检查磁盘变更"
            onClick={() => void editors.refresh(tab)}>
            <RefreshCw aria-hidden />
          </IconButton>
        </>
      }
    >
      {children}
    </CodeEditor>
  );
}
