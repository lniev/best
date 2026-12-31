import {
  createContext,
  createElement,
  Fragment,
  memo,
  useContext,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import { Check, CircleAlert, Copy, Plus } from "lucide-react";
import { Button, type ButtonProps } from "@best/ui/button";
import { code } from "@streamdown/code";
import { copyBrowserText, CopyTextContext } from "../_lib/copy-text";
import {
  StreamdownContext,
  useIsCodeFenceIncomplete,
  type CodeHighlighterPlugin,
  type ExtraProps,
  type HighlightOptions,
  type HighlightResult,
} from "streamdown";

const shiki: CodeHighlighterPlugin = code;

function highlightCode(
  options: HighlightOptions,
  onHighlight?: (result: HighlightResult) => void,
) {
  return shiki.supportsLanguage(options.language)
    ? shiki.highlight(options, onHighlight)
    : null;
}

export const replyCode: CodeHighlighterPlugin = {
  ...shiki,
  highlight(options, onHighlight) {
    return (
      highlightCode(options, onHighlight) ?? {
        tokens: options.code.split("\n").map((content) => [{ content }]),
      }
    );
  },
};

const languageNames = new Map([
  ["js", "JavaScript"],
  ["javascript", "JavaScript"],
  ["ts", "TypeScript"],
  ["typescript", "TypeScript"],
  ["py", "Python"],
  ["python", "Python"],
  ["html", "HTML"],
  ["css", "CSS"],
  ["json", "JSON"],
  ["sql", "SQL"],
]);

export async function copyCode(source: string, writeText = copyBrowserText) {
  try {
    await writeText(source);
    return "已复制";
  } catch {
    return "复制失败";
  }
}

type Revision = { source: string; language: string };
type CodeProps = { revision: Revision };
type CodeButtonProps = ButtonProps & { [key: `data-best-${string}`]: string };

// Keep the controls mounted while streaming. Feedback belongs to the exact
// revision acted on, even when a later edit restores the original text.
function useFeedback(revision: Revision, delay: number) {
  const [feedback, report] = useState<{ revision: Revision; label: string }>();
  useEffect(() => {
    if (!feedback || feedback.label === "复制中") return;
    const timer = setTimeout(
      () => report((current) => (current === feedback ? undefined : current)),
      delay,
    );
    return () => clearTimeout(timer);
  }, [feedback, delay]);
  return [
    feedback?.revision === revision ? feedback.label : "",
    report,
  ] as const;
}

function CopyCode({ revision }: CodeProps) {
  const { source } = revision;
  const copyText = useContext(CopyTextContext);
  const [feedback, report] = useFeedback(revision, 2200);
  const label = feedback || "复制代码";
  const pending = label === "复制中";

  async function copy() {
    if (pending || !source) return;
    const request = { revision, label: "复制中" };
    report(request);
    const label = await copyCode(source, copyText);
    report((current) => (current === request ? { revision, label } : current));
  }

  const icon =
    label === "已复制" ? Check : label === "复制失败" ? CircleAlert : Copy;
  return createElement<CodeButtonProps>(
    Button,
    {
      variant: "ghost",
      size: "xs",
      type: "button",
      "aria-label": "复制代码",
      "data-best-code-copy": "",
      "data-best-copy-text": "",
      disabled: !source,
      "aria-disabled": pending || !source,
      onClick: copy,
    },
    createElement(icon, { "aria-hidden": true, size: 16 }),
    createElement("span", { "aria-live": "polite" }, label),
  );
}

// Adjacent text nodes preserve whitespace and selection offsets. Only the
// last node needs a DOM text update when a long fence grows.
function plainCode(source: string) {
  const chunks: string[] = [];
  for (let start = 0; start < source.length;) {
    let end = Math.min(start + 2048, source.length);
    const last = source.charCodeAt(end - 1);
    if (end < source.length && last >= 0xd800 && last <= 0xdbff) end--;
    chunks.push(source.slice(start, end));
    start = end;
  }
  return chunks;
}

function CodeText({ revision }: CodeProps) {
  const { isAnimating } = useContext(StreamdownContext);
  const [highlight, setHighlight] = useState<{
    revision: Revision;
    result: HighlightResult;
  }>();
  useEffect(() => {
    let active = true;
    const apply = (next: HighlightResult) => {
      if (active) setHighlight({ revision, result: next });
    };
    const highlight = () => {
      const result = highlightCode(
        {
          code: revision.source,
          language: revision.language,
          themes: replyCode.getThemes(),
        },
        apply,
      );
      if (result) apply(result);
    };
    // Streamdown may not flag nested list/quote fences as incomplete. Wait
    // for a quiet interval there, while static replies highlight immediately.
    const timer = isAnimating ? setTimeout(highlight, 120) : undefined;
    if (!isAnimating) highlight();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [revision, isAnimating]);

  if (highlight?.revision !== revision) return plainCode(revision.source);
  return highlight.result.tokens.map((line, index) =>
    createElement(
      Fragment,
      { key: index },
      index ? "\n" : null,
      line.map((token, key) =>
        createElement(
          "span",
          {
            key,
            style: {
              "--sdm-c": token.htmlStyle?.color ?? token.color,
              "--shiki-dark": token.htmlStyle?.["--shiki-dark"],
            } as CSSProperties,
          },
          token.content,
        ),
      ),
    ),
  );
}

type AddCode = (
  element: HTMLElement,
  source: string,
  language: string,
) => string;
export const CodeAttachmentContext = createContext<AddCode | undefined>(
  undefined,
);

function AttachCode({ revision }: CodeProps) {
  const { source, language } = revision;
  const add = useContext(CodeAttachmentContext);
  const [result, report] = useFeedback(revision, 3600);
  if (!add) return null;
  return createElement(
    "div",
    { "data-best-code-action": "" },
    createElement<CodeButtonProps>(
      Button,
      {
        variant: "ghost",
        size: "xs",
        "aria-label": "加入对话",
        "data-best-code-attach": "",
        type: "button",
        disabled: !source,
        title: "将选区加入对话，未选择时添加整个代码块",
        // Preserve the text range as the pointer moves from the code to its header.
        onMouseDown: (event) => event.preventDefault(),
        onClick: (event) => {
          const code = event.currentTarget
            .closest("[data-best-code-block]")
            ?.querySelector<HTMLElement>("pre > code");
          if (code) report({ revision, label: add(code, source, language) });
        },
      },
      createElement(Plus, { "aria-hidden": true, size: 15 }),
      "加入对话",
    ),
    result && createElement("span", { role: "status" }, result),
  );
}

export function MarkdownCode({ node }: ExtraProps) {
  const block = node?.children[0];
  if (block?.type !== "element" || block.tagName !== "code") return null;
  const classes = block.properties.className;
  const language = Array.isArray(classes)
    ? (/^language-([\p{L}\d_.+#-]{1,48})$/u.exec(String(classes[0]))?.[1] ?? "")
    : "";
  // mdast-to-hast appends one newline to nonempty code. Keep all other whitespace.
  const text = block.children[0];
  const source = text?.type === "text" ? text.value.replace(/\n$/, "") : "";
  return createElement(CodeBlock, { source, language });
}

const CodeBlock = memo(function CodeBlock({ source, language }: Revision) {
  const incomplete = useIsCodeFenceIncomplete();
  const revision = useMemo(() => ({ source, language }), [source, language]);
  return createElement(
    "div",
    {
      "data-best-code-block": "",
      "data-streamdown": "code-block",
      "data-language": language,
      dir: "ltr",
    },
    createElement(
      "div",
      { "data-best-code-header": "", "data-streamdown": "code-block-header" },
      createElement(
        "span",
        { "data-best-code-language": "" },
        languageNames.get(language.toLowerCase()) ?? language,
      ),
      createElement(AttachCode, { revision }),
      createElement(CopyCode, { revision }),
    ),
    createElement(
      "pre",
      { tabIndex: 0 },
      createElement(
        "code",
        null,
        incomplete ? plainCode(source) : createElement(CodeText, { revision }),
      ),
    ),
  );
});
