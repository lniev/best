import { memo } from "react";
import {
  defaultRehypePlugins,
  Streamdown,
  type ExtraProps,
  type StreamdownProps,
} from "streamdown";
import {
  escapeSummaryControls,
  summaryMarkdownText,
} from "../_lib/summary-text";
import styles from "./summary-markdown.module.css";

export { summaryParagraphs } from "../_lib/summary-text";

type Element = NonNullable<ExtraProps["node"]>;

// Character references can introduce bidi controls after Markdown parsing.
// Preserve soft breaks in prose without doubling authored Markdown breaks.
function summaryText() {
  function visit(parent: Pick<Element, "children">, prose = false) {
    const children: Element["children"] = [];
    for (const child of parent.children) {
      if (child.type === "element") {
        const inline = /^(?:p|strong|em|del|h[1-6])$/.test(child.tagName);
        const tightItem =
          child.tagName === "li" &&
          !child.children.some(
            (item) =>
              item.type === "element" &&
              /^(?:ul|ol|p|pre|blockquote)$/.test(item.tagName),
          );
        visit(child, inline || tightItem);
      } else if (child.type === "text") {
        child.value = escapeSummaryControls(child.value);
        if (prose && child.value.includes("\n")) {
          const last = children.at(-1);
          const value =
            last?.type === "element" && last.tagName === "br"
              ? child.value.replace(/^\n/, "")
              : child.value;
          for (const [i, line] of value.split("\n").entries()) {
            if (i)
              children.push({
                type: "element",
                tagName: "br",
                properties: {},
                children: [],
              });
            if (line) children.push({ type: "text", value: line });
          }
          continue;
        }
      }
      children.push(child);
    }
    parent.children = children;
  }
  return (root: Pick<Element, "children">) => visit(root);
}

const components = {
  p: "p",
  strong: "strong",
  em: "em",
  del: "del",
  br: "br",
  hr: "hr",
  ol: "ol",
  ul: "ul",
  li: "li",
  blockquote: "blockquote",
  pre: "pre",
  code: ({ children }) => <code>{children}</code>,
  h1: "h1",
  h2: "h2",
  h3: "h3",
  h4: "h4",
  h5: "h5",
  h6: "h6",
  table: "table",
  thead: "thead",
  tbody: "tbody",
  tr: "tr",
  td: "td",
  th: "th",
  a: ({ children }) => children,
  img: ({ alt }) => (alt ? escapeSummaryControls(alt) : null),
} satisfies NonNullable<StreamdownProps["components"]>;

const options: StreamdownProps = {
  controls: false,
  lineNumbers: false,
  skipHtml: true,
  remarkRehypeOptions: { allowDangerousHtml: false },
  rehypePlugins: [
    defaultRehypePlugins.raw,
    defaultRehypePlugins.sanitize,
    summaryText,
  ],
  allowedElements: Object.keys(components),
  urlTransform: () => undefined,
  components,
};

export const SummaryMarkdown = memo(function SummaryMarkdown({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const content = summaryMarkdownText(text, streaming);
  if (!content.trim()) return null;
  return (
    <Streamdown
      {...options}
      className={styles.markdown}
      mode={streaming ? "streaming" : "static"}
      isAnimating={streaming}
    >
      {content}
    </Streamdown>
  );
});
