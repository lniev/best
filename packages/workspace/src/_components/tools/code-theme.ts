import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { javascript } from "@codemirror/lang-javascript";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
// Keep one grammar and syntax palette for editors, read-only files and guides.
// The grammar only interprets source as text, including HTML and Markdown.
export function codeLanguage(path: string): Extension {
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

export const syntaxColors = syntaxHighlighting(
  HighlightStyle.define([
    {
      tag: [tags.keyword, tags.modifier, tags.operatorKeyword],
      color: "var(--ev-code-keyword)",
    },
    {
      tag: [tags.string, tags.regexp, tags.attributeValue],
      color: "var(--ev-code-string)",
    },
    {
      tag: [tags.number, tags.bool, tags.null, tags.constant(tags.name)],
      color: "var(--ev-code-literal)",
    },
    {
      tag: [tags.heading, tags.tagName, tags.className, tags.typeName],
      color: "var(--ev-code-type)",
    },
    {
      tag: [
        tags.function(tags.variableName),
        tags.attributeName,
        tags.propertyName,
      ],
      color: "var(--ev-code-property)",
    },
    { tag: tags.comment, color: "var(--ev-text-muted)", fontStyle: "italic" },
  ]),
);

export const codeTheme = EditorView.theme({
  "&": { height: "100%", color: "var(--ev-text-primary)", backgroundColor: "var(--ev-surface-canvas)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { font: "var(--ev-type-code)", overscrollBehavior: "contain", scrollbarWidth: "thin" },
  ".cm-content": { caretColor: "var(--ev-text-primary)", paddingBlock: "var(--ev-space-2)" },
  ".cm-line": { paddingInline: "var(--ev-space-3)" },
  ".cm-cursor": { borderLeftColor: "var(--ev-text-primary)" },
  ".cm-gutters": {
    color: "var(--ev-text-muted)",
    backgroundColor: "var(--ev-surface-sidebar)",
    borderColor: "var(--ev-border-default)",
  },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--ev-surface-hover)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection, .cm-content::selection": {
    backgroundColor: "var(--ev-selection)",
  },
  ".cm-panels, .cm-tooltip": {
    color: "var(--ev-text-primary)",
    backgroundColor: "var(--ev-surface-sidebar)",
    borderColor: "var(--ev-border-default)",
    font: "var(--ev-type-control)",
  },
  ".cm-panel.cm-search": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "var(--ev-space-1)",
    padding: "var(--ev-space-2) var(--ev-space-8) var(--ev-space-2) var(--ev-space-2)",
  },
  ".cm-panel.cm-search br": { flexBasis: "100%" },
  ".cm-panel.cm-search input[type=text]": {
    flex: "1 1 120px",
    width: "120px",
    minWidth: "0",
    paddingInline: "var(--ev-space-2)",
    border: "1px solid var(--ev-border-input)",
  },
  ".cm-panel.cm-search input[type=text], .cm-panel.cm-search button": {
    margin: "0",
    font: "var(--ev-type-caption)",
    minHeight: "var(--ev-button-height)",
    borderRadius: "var(--ev-radius-control)",
    background: "var(--ev-surface-field)",
    color: "var(--ev-text-primary)",
  },
  ".cm-panel.cm-search button": { border: "1px solid var(--ev-border-default)", cursor: "pointer" },
  ".cm-panel.cm-search button:hover": { backgroundColor: "var(--ev-surface-hover)" },
  ".cm-panel.cm-search button[name=close]": { width: "var(--ev-icon-button-size)", top: "var(--ev-space-2)", right: "var(--ev-space-1)" },
  ".cm-panel.cm-search label": { display: "flex", alignItems: "center", font: "var(--ev-type-caption)" },
  ".cm-panel :focus-visible": { outline: "var(--ev-focus-width) solid var(--ev-focus)", outlineOffset: "1px" },
  ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, var(--ev-warning) 20%, transparent)" },
  ".cm-searchMatch.cm-searchMatch-selected": { outline: "1px solid var(--ev-warning)" },
});
