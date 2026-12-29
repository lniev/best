import {
  createContext,
  createElement,
  Fragment,
  useContext,
  useEffect,
  useState,
  type CSSProperties,
} from "react";
import { Check, CircleAlert, Copy, Plus } from "lucide-react";
import { code } from "@streamdown/code";
import {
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

export async function copyCode(source: string) {
  try {
    await navigator.clipboard.writeText(source);
    return "已复制";
  } catch {
    return "复制失败";
  }
}

function CopyCode({ source }: { source: string }) {
  const [label, setLabel] = useState("复制代码");
  const pending = label === "复制中";
  useEffect(() => {
    if (pending || label === "复制代码") return;
    const timer = setTimeout(() => setLabel("复制代码"), 2200);
    return () => clearTimeout(timer);
  }, [label, pending]);

  async function copy() {
    if (pending || !source) return;
    setLabel("复制中");
    setLabel(await copyCode(source));
  }

  const icon =
    label === "已复制" ? Check : label === "复制失败" ? CircleAlert : Copy;
  return createElement(
    "button",
    {
      type: "button",
      "aria-label": "复制代码",
      "data-best-code-copy": "",
      disabled: !source,
      "aria-disabled": pending || !source,
      onClick: copy,
    },
    createElement(icon, { "aria-hidden": true, size: 16 }),
    createElement("span", { "aria-live": "polite" }, label),
  );
}

function CodeText({ source, language }: { source: string; language: string }) {
  const isIncomplete = useIsCodeFenceIncomplete();
  const [highlight, setHighlight] = useState<HighlightResult | null>(null);
  useEffect(() => {
    let active = true;
    const apply = (next: HighlightResult) => {
      if (active) setHighlight(next);
    };
    // Render plain source until Shiki returns cached tokens or calls back.
    const result = highlightCode(
      { code: source, language, isIncomplete, themes: replyCode.getThemes() },
      apply,
    );
    if (result) apply(result);
    return () => {
      active = false;
    };
  }, [source, language, isIncomplete]);

  if (!highlight) return source;
  return highlight.tokens.map((line, index) =>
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

function AttachCode({
  source,
  language,
}: {
  source: string;
  language: string;
}) {
  const add = useContext(CodeAttachmentContext);
  const [result, report] = useState("");
  useEffect(() => {
    if (!result) return;
    const timeout = setTimeout(() => report(""), 3600);
    return () => clearTimeout(timeout);
  }, [result]);
  if (!add) return null;
  return createElement(
    "div",
    { "data-best-code-action": "" },
    createElement(
      "button",
      {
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
          if (code) report(add(code, source, language));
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
  // Reset feedback and late tokens on each revision, keeping the scrollable pre mounted.
  const key = language + ":" + source;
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
      createElement(AttachCode, { key: "attach-" + key, source, language }),
      createElement(CopyCode, { key, source }),
    ),
    createElement(
      "pre",
      { tabIndex: 0 },
      createElement(
        "code",
        null,
        createElement(CodeText, { key, source, language }),
      ),
    ),
  );
}
