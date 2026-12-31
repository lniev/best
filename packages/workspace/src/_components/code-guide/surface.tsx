import { useLayoutEffect, useMemo, useRef } from "react";
import { EditorState, Compartment, type Range } from "@codemirror/state";
import { Decoration, EditorView, lineNumbers } from "@codemirror/view";
import { codeLanguage, codeTheme, syntaxColors } from "../tools/code-theme";
import type { GuideFile, GuideRow, GuideSelection, Mode } from "./rows";
import { isNoteOpen, type NoteMode } from "./inline-notes";
import { InlineNote, type InlineActions } from "./inline-widget";

const annotationsTheme = EditorView.theme({
  "&": { backgroundColor: "transparent" },
  ".cm-content": { cursor: "text" },
  ".cm-gutters": { backgroundColor: "transparent" },
  ".cm-activeLine,.cm-activeLineGutter": { backgroundColor: "transparent" },
  ".cm-guideAdd": {
    backgroundColor: "color-mix(in srgb, var(--ev-diff-add) 11%, transparent)",
    boxShadow: "inset 3px 0 0 color-mix(in srgb, var(--ev-diff-add) 50%, transparent)",
  },
  ".cm-guideDel": {
    backgroundColor: "color-mix(in srgb, var(--ev-diff-remove) 11%, transparent)",
    boxShadow: "inset 3px 0 0 color-mix(in srgb, var(--ev-diff-remove) 50%, transparent)",
  },
  ".cm-guideNote": {
    backgroundColor: "color-mix(in srgb, var(--ev-warning) 14%, transparent)",
    boxShadow: "inset 3px 0 0 var(--ev-warning)",
  },
  ".cm-guideActive": {
    backgroundColor: "color-mix(in srgb, var(--ev-warning) 25%, transparent)",
    boxShadow:
      "inset 2px 0 0 var(--ev-focus), inset 0 0 0 1px color-mix(in srgb, var(--ev-focus) 35%, transparent)",
  },
  ".cm-guideAdd.cm-guideActive, .cm-guideAdd.cm-guideNote": {
    boxShadow: "inset 4px 0 0 var(--ev-diff-add)",
  },
});
export function GuideCode({
  file,
  mode,
  rows,
  note,
  annotations,
  folded,
  anchors,
  onSelectNote,
  onSelection,
  onToggle,
  onAsk,
  active,
  focusKey,
  line,
}: {
  file: GuideFile;
  mode: Mode;
  rows: GuideRow[];
  note: number;
  annotations: NoteMode;
  folded: readonly number[];
  anchors: number[][];
  onSelectNote: (index: number) => void;
  onSelection: (selection: GuideSelection | undefined) => void;
  onToggle: (index: number) => void;
  onAsk: (index: number) => void;
  active: boolean;
  focusKey: number;
  line?: number;
}) {
  const mount = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const deco = useRef(new Compartment());
  const cb = useRef({ onSelectNote, onSelection, onToggle, onAsk, annotations });
  const actions = useRef<InlineActions>({
    toggle: (index) => cb.current.onToggle(index),
    ask: (index) => cb.current.onAsk(index),
  });
  const last = useRef({ note: -1, focusKey: -1, line: -1 });
  const lineMatches = useMemo(
    () =>
      line && line > 0
        ? rows.map((r) =>
            mode === "before" ? r.oldLine === line : r.newLine === line,
          )
        : null,
    [rows, mode, line],
  );
  useLayoutEffect(() => {
    cb.current = { onSelectNote, onSelection, onToggle, onAsk, annotations };
  });
  const rangesIndex = useMemo(() => {
    const out = rows.map((): number[] => []);
    anchors.forEach((indices, i) => {
      for (const idx of indices) {
        const def = file.notes[idx];
        if (!def) continue;
        let remaining = (def.endLine ?? def.line) - def.line + 1;
        for (let k = i; k >= 0 && remaining > 0; k--) {
          if (rows[k].type === "del") continue;
          out[k].push(idx);
          remaining--;
        }
      }
    });
    return out;
  }, [file, rows, anchors]);
  useLayoutEffect(() => {
    const parent = mount.current;
    if (!parent) return;
    last.current = { note: -1, focusKey: -1, line: -1 };
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: rows.map((r) => r.text).join("\n"),
        extensions: [
          deco.current.of([]),
          lineNumbers({
            formatNumber: (n) => {
              const r = rows[n - 1];
              if (!r) return "";
              const sign =
                mode === "diff" ? (r.type === "add" ? "+" : r.type === "del" ? "−" : "") : "";
              const num = r.newLine ?? r.oldLine;
              return `${sign}${num ?? ""}`;
            },
          }),
          annotationsTheme,
          codeTheme,
          syntaxColors,
          codeLanguage(file.path),
          EditorState.readOnly.of(true),
          EditorView.lineWrapping,
          EditorView.editable.of(false),
          EditorView.contentAttributes.of({ tabindex: "0", "aria-label": file.path + " 代码片段" }),
          EditorView.updateListener.of((u) => {
            if (!u.selectionSet) return;
            const { from, to } = u.state.selection.main;
            cb.current.onSelection(
              from === to ? undefined : { from, to, text: u.state.sliceDoc(from, to) },
            );
          }),
          EditorView.domEventHandlers({
            copy(event, v) {
              const sel = v.state.selection.main;
              if (sel.from === sel.to) return false;
              event.clipboardData?.setData("text/plain", v.state.sliceDoc(sel.from, sel.to));
              event.preventDefault();
              return true;
            },
            click(event, v) {
              const target = event.target as HTMLElement | null;
              if (target?.closest?.("[data-guide-note]")) return false;
              const sel = v.state.selection.main;
              if (sel.from !== sel.to || window.getSelection()?.toString()) return false;
              const current = cb.current;
              if (current.annotations === "hidden") return false;
              const pos = v.posAtCoords({ x: event.clientX, y: event.clientY });
              const line = pos === null ? -1 : v.state.doc.lineAt(pos).number - 1;
              const idx = line >= 0 ? (rangesIndex[line]?.[0] ?? -1) : -1;
              if (idx >= 0) current.onSelectNote(idx);
              return false;
            },
          }),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      viewRef.current = null;
      view.destroy();
    };
  }, [file, rows, mode, rangesIndex]);
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    let first = 0;
    const diff = mode === "diff";
    const hidden = annotations === "hidden";
    const notes = file.notes ?? [];
    const ranges: Range<Decoration>[] = [];
    const mapped = hidden ? null : anchors;
    const targetRow = lineMatches ? lineMatches.indexOf(true) : -1;
    rows.forEach((r, i) => {
      const on = !hidden && rangesIndex[i].includes(note);
      if (on && !first) first = i + 1;
      const single = !hidden && rangesIndex[i].length > 0;
      const cls = [
        diff && r.type === "add" ? "cm-guideAdd" : "",
        diff && r.type === "del" ? "cm-guideDel" : "",
        lineMatches && lineMatches[i] ? "cm-guideActive" : "",
        on ? "cm-guideActive" : single ? "cm-guideNote" : "",
      ]
        .filter(Boolean)
        .join(" ");
      if (cls && i + 1 <= view.state.doc.lines)
        ranges.push(Decoration.line({ class: cls }).range(view.state.doc.line(i + 1).from));
    });
    if (mapped) {
      mapped.forEach((indices, i) => {
        if (!indices || indices.length === 0) return;
        if (i + 1 > view.state.doc.lines) return;
        const to = view.state.doc.line(i + 1).to;
        indices.forEach((idx, ord) => {
          const def = notes[idx];
          if (!def) return;
          const open = isNoteOpen(annotations, folded, idx);
          const oldLine = mode === "before" ? rows[i]?.oldLine : undefined;
          const widget = new InlineNote(
            def,
            idx,
            open,
            idx === note,
            oldLine,
            actions.current,
          );
          ranges.push(Decoration.widget({ widget, block: true, side: 1 + ord }).range(to));
        });
      });
    }
    const moved = last.current.note !== note || last.current.focusKey !== focusKey;
    const lineChanged = last.current.line !== (line ?? -1);
    last.current = { note, focusKey, line: line ?? -1 };
    const target =
      targetRow >= 0
        ? lineChanged && targetRow < view.state.doc.lines
          ? view.state.doc.line(targetRow + 1).from
          : undefined
        : moved && first && !hidden
          ? view.state.doc.line(first).from
          : undefined;
    const effects = [
      deco.current.reconfigure(EditorView.decorations.of(Decoration.set(ranges, true))),
    ];
    if (target === undefined) view.dispatch({ effects });
    else
      view.dispatch({
        selection: { anchor: target },
        effects: [...effects, EditorView.scrollIntoView(target, { y: "nearest" })],
      });
    if (active) view.requestMeasure();
  }, [
    file,
    rows,
    mode,
    note,
    active,
    focusKey,
    annotations,
    folded,
    anchors,
    rangesIndex,
    line,
    lineMatches,
  ]);
  return (
    <div ref={mount} style={{ height: "100%", minWidth: 0 }} />
  );
}
