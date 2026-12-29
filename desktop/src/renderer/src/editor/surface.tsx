import { useLayoutEffect, useRef, useState } from "react";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { basicSetup } from "codemirror";
import { javascript } from "@codemirror/lang-javascript";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import type { Buffer, Editors, FileTab } from "./buffers";
import type { FileTarget, ReviewContext } from "../review/review";
import { clampPosition, columnOffset } from "../review/file-position";
import { MessageSquarePlus } from "lucide-react";
import styles from "./editor.module.css";

function language(path: string): Extension {
  const ext = path.split(".").at(-1)?.toLowerCase() ?? "";
  if (/^[cm]?[jt]sx?$/.test(ext))
    return javascript({
      jsx: ext.endsWith("x"),
      typescript: ext.includes("ts"),
    });
  if (ext === "html" || ext === "htm" || ext === "vue") return html();
  if (ext === "css") return css();
  if (ext === "json" || ext === "jsonc") return json();
  if (ext === "md" || ext === "markdown") return markdown();
  return [];
}

const colors = syntaxHighlighting(
  HighlightStyle.define([
    {
      tag: [tags.keyword, tags.modifier, tags.operatorKeyword],
      color: "light-dark(#9a2878,#ec98d5)",
    },
    {
      tag: [tags.string, tags.regexp, tags.attributeValue],
      color: "light-dark(#146c47,#95dcaa)",
    },
    {
      tag: [tags.number, tags.bool, tags.null, tags.constant(tags.name)],
      color: "light-dark(#9b5000,#ffbd86)",
    },
    {
      tag: [tags.heading, tags.tagName, tags.className, tags.typeName],
      color: "light-dark(#146792,#86cff7)",
    },
    {
      tag: [
        tags.function(tags.variableName),
        tags.attributeName,
        tags.propertyName,
      ],
      color: "light-dark(#514dc6,#b3b8ff)",
    },
    { tag: tags.comment, color: "var(--mut)", fontStyle: "italic" },
  ]),
);

const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--fg)", backgroundColor: "var(--base)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { font: "var(--code)", overscrollBehavior: "contain" },
  ".cm-content": {
    caretColor: "var(--fg)",
    paddingBlock: "10px",
    outline: "none",
  },
  ".cm-line": { paddingInline: "12px" },
  ".cm-cursor": { borderLeftColor: "var(--fg)" },
  ".cm-gutters": {
    color: "var(--mut)",
    backgroundColor: "var(--side)",
    borderColor: "var(--line)",
  },
  ".cm-activeLine,.cm-activeLineGutter": { backgroundColor: "var(--select)" },
  "&.cm-focused .cm-selectionBackground,.cm-selectionBackground,.cm-content ::selection":
    { backgroundColor: "light-dark(#c9e5fa,#365376)" },
  ".cm-panels, .cm-tooltip": {
    color: "var(--fg)",
    backgroundColor: "var(--side)",
    borderColor: "var(--line)",
  },
  ".cm-panel input, .cm-panel button": {
    color: "var(--fg)",
    background: "var(--base)",
    borderColor: "var(--line)",
  },
});

function location(state: EditorState) {
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  return "行 " + line.number + "，列 " + (pos - line.from + 1);
}

export default function Surface({
  tab,
  buffer,
  editors,
  quote,
  reveal,
}: {
  quote?: ReviewContext["quote"];
  reveal: FileTarget;
  tab: FileTab;
  buffer: Buffer;
  editors: Editors;
}) {
  const target = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState("");
  const [range, select] = useState<{
    start: number;
    end: number;
    size: number;
  }>();
  const viewRef = useRef<EditorView | null>(null);
  function update(state: EditorState) {
    setPosition(location(state));
    const { from, to } = state.selection.main;
    select(
      from === to
        ? undefined
        : {
            start: state.doc.lineAt(from).number,
            end: state.doc.lineAt(to - 1).number,
            size: to - from,
          },
    );
  }
  function add() {
    const state = viewRef.current?.state;
    if (!state || !range || range.size > 32768) return;
    const { from, to } = state.selection.main;
    if (from === to) return;
    quote?.({
      kind: "selection",
      path: tab.request.path,
      startLine: range.start,
      endLine: range.end,
      text: state.sliceDoc(from, to),
    });
  }
  useLayoutEffect(() => {
    if (!target.current) return;
    const run = () => {
      void editors.save(tab);
      return true;
    };
    const state =
      buffer.state ??
      EditorState.create({
        doc: buffer.source.doc,
        extensions: [
          basicSetup,
          theme,
          colors,
          language(tab.request.path),
          EditorView.contentAttributes.of({
            "aria-label": "代码编辑器",
            spellcheck: "false",
            autocorrect: "off",
          }),
          keymap.of([
            { key: "Ctrl-s", run },
            { key: "Meta-s", run },
            indentWithTab,
          ]),
        ],
      });
    const view = new EditorView({
      state,
      parent: target.current,
      dispatchTransactions(transactions, view) {
        view.update(transactions);
        editors.update(tab, buffer, view.state);
        update(view.state);
      },
    });
    if (buffer.scroll) view.scrollDOM.scrollTo(buffer.scroll);
    viewRef.current = view;
    update(view.state);
    view.focus();
    return () => {
      buffer.scroll = {
        top: view.scrollDOM.scrollTop,
        left: view.scrollDOM.scrollLeft,
      };
      view.destroy();
      viewRef.current = null;
    };
  }, [tab, buffer, editors]);
  useLayoutEffect(() => {
    const view = viewRef.current;
    // Adapted from Orca's monaco-reveal.ts. Consume each link only once.
    // Returning to an editor tab should still restore the user's own cursor.
    if (!view || !reveal.line || !editors.consumeReveal(tab, buffer, reveal))
      return;
    const doc = view.state.doc;
    const line = doc.line(clampPosition(reveal.line, doc.lines));
    const anchor = line.from + columnOffset(line.text, reveal.column);
    view.dispatch({
      selection: { anchor },
      effects: EditorView.scrollIntoView(anchor, { y: "center" }),
    });
  }, [tab, buffer, editors, reveal]);
  const { mixed, eol, bom } = buffer.source;
  return (
    <>
      <div
        className={styles.mount}
        ref={target}
        onKeyDownCapture={(e) => {
          if (
            range &&
            quote &&
            !e.nativeEvent.isComposing &&
            (e.metaKey || e.ctrlKey) &&
            e.key.toLowerCase() === "l"
          ) {
            e.preventDefault();
            e.stopPropagation();
            if (!e.repeat) add();
          }
        }}
      />
      <footer className={styles.status}>
        {range && quote && (
          <button
            type="button"
            className={styles.quote}
            disabled={range.size > 32768}
            title="将当前选区加入同项目的本机对话（⌘L）"
            aria-label="将选区加入对话"
            onMouseDown={(e) => e.preventDefault()}
            onClick={add}
          >
            <MessageSquarePlus size={14} />
            {range.size > 32768
              ? "选区过长"
              : "加入对话 · L" +
                range.start +
                (range.end !== range.start ? "–" + range.end : "")}
          </button>
        )}
        <span>{position}</span>
        <span>UTF-8{bom ? " BOM" : ""}</span>
        <span>
          {mixed ? "混合换行，保存为 " : ""}
          {eol === "\r\n" ? "CRLF" : "LF"}
        </span>
      </footer>
    </>
  );
}
