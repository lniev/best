import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("./activity-view-loader.mjs", import.meta.url);
const { SummaryMarkdown, summaryParagraphs } =
  await import("../../../../src/chat/_components/summary-markdown.tsx");

function render(text: string, streaming = false) {
  return renderToStaticMarkup(
    createElement(SummaryMarkdown, { text, streaming }),
  );
}

const history = "**Evaluating commit recreation****Reviewing exact metadata**";

test("shows legacy adjacent headings as separate summaries without changing ordinary text", () => {
  const titles = [
    "**Evaluating commit recreation**",
    "**Reviewing exact metadata**",
  ];
  assert.deepEqual(summaryParagraphs(history), titles);
  assert.deepEqual(summaryParagraphs(titles.join("\r\n")), titles);
  assert.deepEqual(
    summaryParagraphs("**第一步****第二步**\n**第三步**\n\n普通正文\n继续"),
    ["**第一步**", "**第二步**", "**第三步**", "普通正文\n继续"],
  );
  assert.deepEqual(summaryParagraphs(""), []);
  const html = render(history);
  assert.match(
    html,
    /<p><strong>Evaluating commit recreation<\/strong><\/p>\s*<p><strong>Reviewing exact metadata<\/strong><\/p>/,
  );
  assert.doesNotMatch(html.replace(/<[^>]+>/g, ""), /\*/);
});

test("streaming hides incomplete delimiters, including boundaries in a run of legacy titles", () => {
  for (const text of [
    history,
    "**甲****乙****丙**",
    "**检查文件**\n**确认路径**",
    "正在 **检查**",
  ]) {
    for (let end = 1; end <= text.length; end++) {
      const part = text.slice(0, end);
      assert.doesNotMatch(render(part, true).replace(/<[^>]+>/g, ""), /\*/, part);
    }
  }
  assert.match(render("**正在检查", true), /<strong>正在检查<\/strong>/);
});

test("preserves list structure, inline markup, quotes, escapes, horizontal rules and code boundaries", () => {
  const literal = "**A****B**";
  for (const text of [
    "正文 **标题** 和 **强调**",
    "**bold** and **bold**",
    "任务输出 **** 结束",
    "\\**A****B**",
    "- " + literal + "\n- **C**",
    "1. first\n\n2. second",
    "> " + literal,
    "    " + literal,
    "`" + literal + "`",
    "```md\n" + literal + "\n\n**C**\n```",
    "~~~txt\n" + literal + "\n~~~",
    "**A**\n**B**\n---",
    "***",
    "****",
  ])
    assert.deepEqual(summaryParagraphs(text), [text]);
  assert.match(
    render("**第一行**\n`第二行`  \n第三行"),
    /<strong>第一行<\/strong><br\/><code>第二行<\/code><br\/>第三行/,
  );
  assert.match(
    render("1. 一\n2. 二"),
    /<ol>\s*<li>一<\/li>\s*<li>二<\/li>\s*<\/ol>/,
  );
  assert.match(render("* * *", true), /<hr\/>/);
  assert.match(
    render("```md\n" + literal + "\n\n**C**\n```"),
    /<pre><code>\*\*A\*\*\*\*B\*\*\n\n\*\*C\*\*\n<\/code><\/pre>/,
  );
});

test("summary Markdown has no interactive nodes or URL targets, even during streaming", () => {
  const text = [
    '<img src="https://invalid.example/raw">',
    "<script>alert(1)</script>",
    "[**说明**](file:///tmp/private) ![示意图](https://invalid.example/img)",
    "[命令](javascript:alert) [外站](https://invalid.example/test)",
    "![引用图片][id]\n\n[id]: https://invalid.example/ref",
    "- [x] 完成",
    "```mermaid\ngraph TD\n```",
    "```html\n<button>按钮</button>\n```",
    "| 表头 |\n| --- |\n| 单元格 |",
  ].join("\n\n");
  for (const streaming of [false, true]) {
    const html = render(text, streaming);
    assert.match(html, /<strong>说明<\/strong>/);
    assert.match(html, /示意图/);
    assert.match(html, /引用图片/);
    assert.match(html, /<pre><code>graph TD/);
    assert.match(html, /&lt;button&gt;按钮&lt;\/button&gt;/);
    assert.doesNotMatch(
      html,
      /<(?:a|img|script|button|input|form|svg|iframe|link|video|audio)\b|(?:src|href)=|invalid\.example|javascript:|file:\/\/|alert\(1\)/i,
    );
  }
});

test("shows raw and entity-encoded bidi control characters as literal escapes", () => {
  const html = render(
    "a\u202eb &#x2066; ![文本&#x202e;](https://invalid.example) `x\u202cy`",
  );
  assert.doesNotMatch(html, /\p{Bidi_Control}/u);
  assert.match(html, /a\\u202eb \\u2066 文本\\u202e/);
  assert.match(html, /<code>x\\u202cy<\/code>/);
});
