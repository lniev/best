import { createElement, memo, useContext } from "react";
import type { ChatMessage } from "@best/contracts";
import {
  defaultRehypePlugins,
  Streamdown,
  type StreamdownProps,
} from "streamdown";
import { WebLinkLabel } from "./web-link-label";
import { MarkdownCode, replyCode } from "./markdown-code";
import { alignNumericColumns } from "./markdown-table";
import {
  annotateReplyLinks,
  ReplyLinkElement,
  ReplyLinks,
} from "./reply-links";

export { replyCode };

const markdownOptions: StreamdownProps = {
  plugins: { code: replyCode },
  controls: false,
  lineNumbers: false,
  codeBlockMaxHeight: 0,
  // Drop HTML before Streamdown's default rehype-raw can turn it into elements.
  remarkRehypeOptions: { allowDangerousHtml: false },
  skipHtml: true,
  // Let the components below keep just the label instead of "Image blocked".
  rehypePlugins: [
    defaultRehypePlugins.raw,
    defaultRehypePlugins.sanitize,
    alignNumericColumns,
  ],
  urlTransform(url, key, node) {
    if (key !== "href" || !/^https?:\/\/[^/\\]/i.test(url)) return;
    // GFM adds http:// to bare www. text. Only explicit URLs are clickable.
    const label = node.children[0];
    if (
      label?.type === "text" &&
      label.position?.start.offset === node.position?.start.offset &&
      /^www\./i.test(label.value)
    )
      return;
    try {
      const parsed = new URL(url);
      if (parsed.username || parsed.password) return;
      return parsed.href;
    } catch {
      return;
    }
  },
  components: {
    strong: "strong",
    blockquote: "blockquote",
    thead: "thead",
    pre: MarkdownCode,
    img: ({ alt }) => alt || null,
    a: ({ href, children }) =>
      href
        ? createElement(
            "a",
            { href, title: href, "data-chat-link": "web", target: "_blank", rel: "noopener noreferrer nofollow" },
            createElement(WebLinkLabel, { address: href }, children),
          )
        : children,
    table: ({ children }) =>
      createElement(
        "div",
        { role: "region", "aria-label": "表格", tabIndex: 0 },
        createElement("table", null, children),
      ),
  },
};

const linkedOptions: StreamdownProps = {
  ...markdownOptions,
  rehypePlugins: [
    defaultRehypePlugins.raw,
    annotateReplyLinks,
    defaultRehypePlugins.sanitize,
    alignNumericColumns,
  ],
  components: {
    ...markdownOptions.components,
    a: ReplyLinkElement,
    img: ReplyLinkElement,
  },
  urlTransform: () => undefined,
};

const pendingOptions: StreamdownProps = {
  ...markdownOptions,
  urlTransform: () => undefined,
};

type ReplyProps = Pick<ChatMessage, "content" | "status"> & {
  className?: string;
  allowLinks?: boolean;
};

export const Reply = memo(function Reply({
  content,
  status,
  className,
  allowLinks = true,
}: ReplyProps) {
  const streaming = status === "generating";
  const renderLinks = useContext(ReplyLinks);
  const options = !allowLinks || status !== "completed"
    ? pendingOptions
    : renderLinks ? linkedOptions : markdownOptions;
  return createElement(
    Streamdown,
    {
      ...options,
      className,
      mode: streaming ? "streaming" : "static",
      isAnimating: streaming,
    },
    content,
  );
});
