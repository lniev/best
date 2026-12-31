"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Compartment, EditorState, type Text } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { openSearchPanel, closeSearchPanel } from "@codemirror/search";
import { basicSetup } from "codemirror";
import { FileCode2, MessageSquarePlus, Save, Search, WrapText } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { ToolToolbar } from "../tool-panel";
import { codeLanguage, codeTheme, syntaxColors } from "./code-theme";
import styles from "./editor.module.css";

export type CodeBuffer = {
  source: { doc: string | Text; bom?: string; eol?: string; mixed?: boolean };
  state?: EditorState;
  scroll?: { top: number; left: number };
};
type Selection = { startLine: number; endLine: number; text: string };
type Props = {
  path: string;
  buffer: CodeBuffer;
  autoFocus?: boolean;
  dirty?: boolean;
  saving?: boolean;
  blocked?: boolean;
  onSave?(): void;
  onUpdate?(state: EditorState): void;
  onQuote?(selection: Selection): void;
  quoteLimit?: number;
  reveal?(state: EditorState): number | undefined;
  actions?: ReactNode;
  children?: ReactNode;
  density?: "compact" | "inherit";
  /** Hosts that already render their own toolbar can hide the editor header. */
  showHeader?: boolean;
};

const wrapping = new Compartment();
const phrases = EditorState.phrases.of({
  Find: "查找", Replace: "替换", next: "下一个", previous: "上一个", all: "全选",
  "match case": "区分大小写", regexp: "正则", "by word": "全词", replace: "替换",
  "replace all": "全部替换", close: "关闭查找", "Go to line": "转到行", go: "跳转",
  "Fold line": "折叠行", "Unfold line": "展开行",
});

function cursor(state: EditorState) {
  const { from, to, head } = state.selection.main;
  const line = state.doc.lineAt(head);
  const wrap = wrapping.get(state);
  return {
    position: "行 " + line.number + "，列 " + (head - line.from + 1),
    size: to - from,
    start: state.doc.lineAt(from).number,
    end: state.doc.lineAt(to === from ? to : to - 1).number,
    wrapped: Array.isArray(wrap) && wrap.length > 0,
  };
}

// The host owns the buffer identity and save policy. Never put a callback
// bound to a project, account or React mount inside a retained EditorState.
export function CodeEditor({
  path, buffer, autoFocus = false, dirty, saving, blocked, onUpdate, onSave, onQuote,
  quoteLimit = 32768, reveal, actions, children, density = "compact", showHeader = true,
}: Props) {
  const target = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const update = useRef(onUpdate);
  const [selection, setSelection] = useState<ReturnType<typeof cursor>>();
  const readOnly = !onUpdate;
  const canSave = !!onSave && !blocked && dirty && !saving;
  useLayoutEffect(() => { update.current = onUpdate; }, [onUpdate]);
  useLayoutEffect(() => {
    if (!target.current) return;
    const state = buffer.state ?? EditorState.create({
      doc: buffer.source.doc,
      extensions: [
        basicSetup, phrases, codeTheme, syntaxColors, codeLanguage(path),
        wrapping.of([]),
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
        EditorView.contentAttributes.of({
          "aria-label": readOnly ? "代码预览" : "代码编辑器",
          "aria-readonly": String(readOnly),
          tabindex: "0",
          spellcheck: "false",
          autocorrect: "off",
        }),
        readOnly ? [] : keymap.of([indentWithTab]),
      ],
    });
    const view = new EditorView({
      state,
      parent: target.current,
      dispatchTransactions(transactions, view) {
        view.update(transactions);
        update.current?.(view.state);
        if (transactions.some(t => t.selection || t.docChanged || t.reconfigured))
          setSelection(cursor(view.state));
      },
    });
    if (buffer.scroll) view.scrollDOM.scrollTo(buffer.scroll);
    editor.current = view;
    setSelection(cursor(view.state));
    if (autoFocus) view.focus();
    return () => {
      buffer.scroll = { top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft };
      view.destroy();
      editor.current = null;
    };
  }, [buffer, path, autoFocus, readOnly]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!view || !reveal) return;
    const anchor = reveal(view.state);
    if (anchor === undefined) return;
    view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: "center" }) });
  }, [buffer, reveal]);

  function quote() {
    const state = editor.current?.state;
    if (!state || !onQuote) return;
    const { from, to } = state.selection.main;
    if (from === to || to - from > quoteLimit) return;
    onQuote({
      startLine: state.doc.lineAt(from).number,
      endLine: state.doc.lineAt(to - 1).number,
      text: state.sliceDoc(from, to),
    });
  }

  const status = readOnly ? "只读" : saving ? "正在保存…" : dirty ? "未保存" : "已同步";
  const { bom, mixed, eol } = buffer.source;
  return (
    <section className={styles.editor} data-code-editor="" aria-label={path}
      onKeyDownCapture={event => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
        const view = editor.current;
        if (event.key === "Escape" && view && closeSearchPanel(view)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
        const key = event.key.toLowerCase();
        if (key === "s" && !readOnly && onSave) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat && canSave) onSave();
        } else if (key === "l" && selection?.size && onQuote && view?.hasFocus) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) quote();
        }
      }}
    >
      {showHeader && (
        <ToolToolbar density={density} className={styles.header} actions={
          <>
            <IconButton type="button" title="查找 (⌘F / Ctrl+F)" aria-label="查找代码"
              onClick={() => { if (editor.current) openSearchPanel(editor.current); }}>
              <Search aria-hidden />
            </IconButton>
            <IconButton type="button" title="自动换行" aria-label="自动换行" aria-pressed={!!selection?.wrapped}
              onClick={() => editor.current?.dispatch({
                effects: wrapping.reconfigure(selection?.wrapped ? [] : [EditorView.lineWrapping]),
              })}>
              <WrapText aria-hidden />
            </IconButton>
            {actions}
            {onSave && !readOnly && (
              <Button type="button" title="保存文件 (⌘S / Ctrl+S)" aria-label="保存"
                disabled={!canSave} loading={saving} onClick={onSave}>
                <Save aria-hidden /><span className={styles.saveText}>保存</span>
              </Button>
            )}
          </>
        }>
          <FileCode2 className={styles.file} aria-hidden />
          <bdi title={path}>{path}</bdi>
        </ToolToolbar>
      )}
      {children}
      <div className={styles.mount} ref={target} />
      <footer className={styles.footer} data-density={density === "inherit" ? undefined : density}>
        {onQuote && !!selection?.size && (
          <Button type="button" variant="ghost" className={styles.quote}
            disabled={selection.size > quoteLimit}
            title={selection.size > quoteLimit ? "最多选择 " + quoteLimit + " 个字符" : "将当前选区加入对话 (⌘L / Ctrl+L)"}
            aria-label="将选区加入对话"
            onMouseDown={event => event.preventDefault()}
            onClick={quote}>
            <MessageSquarePlus aria-hidden />
            {selection.size > quoteLimit ? "选区过长"
              : "加入对话 · L" + selection.start + (selection.end === selection.start ? "" : "–" + selection.end)}
          </Button>
        )}
        <span role="status" data-dirty={dirty || undefined}>{status}</span>
        <span>{selection?.position}</span>
        <span className={styles.encoding}>UTF-8{bom ? " BOM" : ""}</span>
        <span>{mixed ? "混合换行，保存为 " : ""}{eol === "\r\n" ? "CRLF" : "LF"}</span>
      </footer>
    </section>
  );
}

export default CodeEditor;
