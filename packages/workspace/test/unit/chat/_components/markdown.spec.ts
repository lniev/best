import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatMessage } from "@best/contracts";
import { code as shiki } from "@streamdown/code";
import type { HighlightResult } from "streamdown";
import { Reply, replyCode } from "../../../../src/chat/_components/markdown";
import { copyCode } from "../../../../src/chat/_components/markdown-code";
import {
  ReplyLinksProvider,
  type ReplyLink,
} from "../../../../src/chat/_components/reply-links";

function render(content: string, status: ChatMessage["status"] = "completed") {
  return renderToStaticMarkup(createElement(Reply, { content, status }));
}

function linked(
  content: string,
  status: ChatMessage["status"] = "completed",
  allowLinks = true,
) {
  const links: Array<Pick<ReplyLink, "href" | "label" | "source">> = [];
  const standalone: string[] = [];
  const html = renderToStaticMarkup(
    createElement(
      ReplyLinksProvider,
      {
        render({ href, label, source, standalone: single, children }) {
          links.push({ href, label, source });
          if (single) standalone.push(href);
          return children;
        },
      },
      createElement(Reply, { content, status, allowLinks }),
    ),
  );
  return { links, html, standalone };
}

test("desktop replies expose inert file and web targets without altering the default renderer", () => {
  const content = [
    "![截图](<file:///demo/view 1.png>) [**文档**](docs/guide.pdf)",
    "[代码](manager.ts:12:4) [目录](desktop/release/) [启动](sandbox:/apps/Best.app)",
    "[主页](https://example.org/page) src/index.ts#L2。 `view.ts:55`",
    "\n~~~ts\nsrc/hidden.ts\n~~~",
  ].join("\n");
  const { links, html } = linked(content);
  assert.deepEqual(links, [
    { href: "file:///demo/view%201.png", label: "截图", source: "image" },
    { href: "docs/guide.pdf", label: "文档", source: "link" },
    { href: "manager.ts:12:4", label: "代码", source: "link" },
    { href: "desktop/release/", label: "目录", source: "link" },
    { href: "sandbox:/apps/Best.app", label: "启动", source: "link" },
    { href: "https://example.org/page", label: "主页", source: "link" },
    { href: "src/index.ts#L2", label: "src/index.ts#L2", source: "text" },
    { href: "view.ts:55", label: "view.ts:55", source: "code" },
  ]);
  assert.doesNotMatch(html, /<(a|img|link)\b|href=|src=/);
  assert.match(html, /<strong>文档<\/strong>/);
  assert.match(html, /<code[^>]*>view\.ts:55<\/code>/);
  assert.match(render(content), /href="https:\/\/example.org\/page"/);
  assert.doesNotMatch(render(content), /href="(?:file|sandbox|manager)/);
});

test("desktop replies route loopback addresses from prose, inline code and authored links", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    const url = host + ":3000/app?q=draft#top";
    const { links } = linked(url + " `" + url + "` [预览](" + url + ")");
    assert.deepEqual(
      links.map((link) => link.source),
      ["text", "code", "link"],
    );
    assert.ok(links.every((link) => link.href === url));
  }
});

test("desktop path detection requires explicit tokens and keeps code blocks literal", () => {
  const content = [
    "见 manager.ts:1085，相关位置为 types.ts#L20。版本 1.2.3，模型 v4.1。",
    "`desktop/release` [路径](./app.ts)",
    "\n~~~txt\nmanager.ts:1085\n~~~",
  ].join("\n");
  assert.deepEqual(
    linked(content).links.map((link) => link.href),
    ["manager.ts:1085", "types.ts#L20", "desktop/release", "./app.ts"],
  );
});

test("desktop links skip unsafe schemes, remote images, inactive and partial answers", () => {
  const blocked = linked(
    [
      "[bad](javascript:alert) [bad](jav&#x61;script:alert) [bad](javascript%3Aalert)",
      "[bad](//example.org) [bad](file://remote/path) [bad](data:foo) [bad](../secret)",
      "![alt](https://example.org/image.png) ![bad](./launch.command) www.example.org",
      "<img src='file:///directory/a.png'>",
    ].join("\n"),
  );
  assert.deepEqual(blocked.links, []);
  assert.doesNotMatch(blocked.html, /<(a|img|link)\b|href=|src=/);
  const content = "[浏览](https://example.org) [文件](src/a.ts)";
  for (const status of ["generating", "failed", "stopped"] as const) {
    assert.deepEqual(linked(content, status).links, []);
    assert.doesNotMatch(linked(content, status).html, /<a\b/);
  }
  assert.deepEqual(linked(content, "completed", false).links, []);
});

test("desktop links are standalone only when they occupy their own line in a block", () => {
  const content = [
    "正文 [文档](docs/a.pdf) 后文",
    "[文档](docs/b.pdf) [文档](docs/c.pdf)",
    "前文 **[文档](docs/d.pdf)** 后文",
    "",
    "[文档](docs/e.pdf)",
    "",
    "上一行\n[文档](docs/f.pdf)\n下一行",
    "",
    "[文档](docs/g.pdf)  \n下一行",
    "",
    "- [文档](docs/h.pdf)",
    "",
    "**[文档](docs/i.pdf)**",
    "",
    "![截图](<file:///demo/view 1.png>)",
    "",
    "`docs/j.pdf`",
  ].join("\n");
  const { links, standalone } = linked(content);
  assert.deepEqual(
    links.map((link) => link.href),
    [
      "docs/a.pdf",
      "docs/b.pdf",
      "docs/c.pdf",
      "docs/d.pdf",
      "docs/e.pdf",
      "docs/f.pdf",
      "docs/g.pdf",
      "docs/h.pdf",
      "docs/i.pdf",
      "file:///demo/view%201.png",
      "docs/j.pdf",
    ],
  );
  assert.deepEqual(standalone, [
    "docs/e.pdf",
    "docs/f.pdf",
    "docs/g.pdf",
    "docs/h.pdf",
    "docs/i.pdf",
    "file:///demo/view%201.png",
    "docs/j.pdf",
  ]);
});

function assertCopyButtons(html: string, count: number) {
  const buttons = html.match(/<button\b[^>]*>/g) ?? [];
  assert.equal(buttons.length, count);
  for (const button of buttons) {
    assert.match(button, /type="button"/);
    assert.match(button, /data-best-code-copy=""/);
    assert.match(button, /aria-label="复制代码"/);
  }
  assert.doesNotMatch(
    html,
    /<form\b|\sdownload=|data-streamdown="[^"]*(?:download|preview)"/,
  );
}

function codeBlocks(html: string) {
  return Array.from(
    html.matchAll(/<pre\b[^>]*><code>([\s\S]*?)<\/code><\/pre>/g),
    (match) => match[1],
  );
}

test("renders GFM tables and keeps code literal", () => {
  const html = render(
    "|项目|进度|\n|---|---|\n|**聊天**|完成|\n\n```html\n<script>alert(1)</script>\n```",
  );
  assert.match(html, /<table>/);
  assert.match(html, /aria-label="表格"/);
  assert.match(html, /<td[^>]*><strong[^>]*>聊天<\/strong><\/td>/);
  assert.match(html, /<pre\b/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assertCopyButtons(html, 1);
});

test("never embeds raw HTML or image requests, including reference-style images", () => {
  const html = render(
    '<img src="https://invalid.example/track">\n\n![示意图][image]\n\n[image]: https://invalid.example/pixel\n\n<script>alert(1)</script>\n\n![内联](data:image/svg+xml,test)',
  );
  assert.doesNotMatch(
    html,
    /<(img|link|script)\b|src=|invalid\.example|data:image|Image blocked|alert\(1\)/i,
  );
  assert.match(html, /示意图/);
  assert.match(html, /内联/);
});

test("permits only explicit HTTP(S) links, without opener or referrer", () => {
  for (const target of [
    "javascript:alert%281%29",
    "jav&#x61;script:alert",
    "data:text/html,bad",
    "//invalid.example",
    "/api/logout",
    "file:///etc",
    "https://",
    "https:///example.org",
    "mailto:reader@example.org",
  ]) {
    const html = render(`[阅读](${target})`);
    assert.match(html, /阅读/);
    assert.doesNotMatch(html, /<a\b/);
  }
  const html = render("[阅读](https://example.org/docs)");
  assert.match(html, /href="https:\/\/example.org\/docs"/);
  assert.match(html, /target="_blank"/);
  assert.match(html, /rel="noopener noreferrer nofollow"/);
  assert.match(html, /data-chat-link="web"/);
  assert.match(html, /<small>example.org<\/small>/);
  assert.doesNotMatch(render("[阅读](https://user:password@example.org/docs)"), /<a\b/);
  assert.doesNotMatch(render("[阅读](https://example.org/docs)", "generating"), /href=/);
  assert.doesNotMatch(render("www.example.org"), /<a\b/);
  assert.match(render("[www.example.org](http://www.example.org)"), /<a\b/);
});

test("only live answers repair incomplete Markdown across Chinese deltas", () => {
  let content = "**跨分";
  assert.match(render(content, "generating"), /<strong[^>]*>跨分<\/strong>/);
  content += "片中文";
  assert.match(
    render(content, "generating"),
    /<strong[^>]*>跨分片中文<\/strong>/,
  );
  for (const status of ["stopped", "failed", "completed"] as const) {
    assert.match(render(content, status), /\*\*跨分片中文/);
  }
  assert.match(render(content + "**"), /<strong[^>]*>跨分片中文<\/strong>/);
});

test("incomplete streaming links and images never create a request target", () => {
  for (const content of [
    "[阅读](https://example.org/pa",
    "![图片](https://example.org/pa",
    "[阅读](javascript:alert",
  ]) {
    assert.doesNotMatch(
      render(content, "generating"),
      /<(a|link|img)\b|href=|src=/,
    );
  }
});

test("unclosed fences retain indentation and literal code before highlighting", () => {
  for (const language of ["typescript", "python", "unknown-language", ""]) {
    const content = "```" + language + "\n  中文 <tag>\n    下一行";
    for (const status of [
      "generating",
      "stopped",
      "failed",
      "completed",
    ] as const) {
      const html = render(content, status);
      assert.match(html, /<pre\b/);
      assert.match(html, /  中文 &lt;tag&gt;[\s\S]*    下一行/);
      assert.doesNotMatch(html, /<tag>/);
      assertCopyButtons(html, 1);
    }
  }
});

test("only block code has copy controls, preserving per-block source and whitespace", async (t) => {
  const writes: string[] = [];
  t.mock.getter(globalThis, "navigator", () => ({
    clipboard: {
      writeText: async (value: string) => {
        writes.push(value);
      },
    },
  }));
  const sources = [
    "\tconst 复制代码 = 1;  \n\n    next();\n",
    "  a\nb",
    "    原文",
  ];
  const html = render(
    [
      "前文 `inline`",
      "```js title=demo.js\n" + sources[0] + "\n```",
      "中间",
      "~~~unknown-language\n" + sources[1] + "\n~~~",
      "```\n" + sources[2] + "\n```",
      "结尾",
    ].join("\n\n"),
  );
  assertCopyButtons(html, 3);
  assertCopyButtons(render("只有 `inline`。"), 0);
  assert.deepEqual(codeBlocks(html), sources);
  assert.deepEqual(
    Array.from(
      html.matchAll(/data-best-code-language="">([^<]*)</g),
      (m) => m[1],
    ),
    ["JavaScript", "unknown-language", ""],
  );
  assert.deepEqual(writes, []);
  for (const source of sources) assert.equal(await copyCode(source), "已复制");
  assert.deepEqual(writes, sources);
});

test("missing or denied clipboard access never reports success", async (t) => {
  const navigatorMock = t.mock.getter(globalThis, "navigator", () => ({}));
  assert.equal(await copyCode("one"), "复制失败");
  navigatorMock.mock.mockImplementation(() => ({
    clipboard: {
      writeText: async () => {
        throw new Error("denied");
      },
    },
  }));
  assert.equal(await copyCode("two"), "复制失败");
});

test("streamed blocks keep their own latest text before and after the fence closes", () => {
  const start = "```js\nfirst()\n```\n\n正文\n\n```unknown\n";
  for (const source of ["  第", "  第二段\n\n\tend()"]) {
    const html = render(start + source, "generating");
    assertCopyButtons(html, 2);
    assert.deepEqual(codeBlocks(html), ["first()", source]);
  }
  const html = render(start + "  第二段\n\n\tend()\n```\n\n结束");
  assert.deepEqual(codeBlocks(html), ["first()", "  第二段\n\n\tend()"]);
});

test("Markdown cannot forge actions or turn code into an image, executable or preview", () => {
  const fake =
    '<button data-best-code-copy onclick="bad()">伪造</button>\n\n<a download href="https://invalid.example">下载</a>';
  for (const status of ["generating", "completed"] as const) {
    assertCopyButtons(render(fake, status), 0);
    const html = render(
      fake +
        '\n\n```mermaid preview download\n<img src="https://invalid.example/a">\n<script>bad()</script>\n```',
      status,
    );
    assertCopyButtons(html, 1);
    assert.doesNotMatch(html, /<(?:script|img|iframe|a|link)\b|\sonclick=/i);
    assert.match(html, /&lt;img/);
    assert.match(html, /&lt;script&gt;/);
  }
});

function alignments(html: string) {
  return Array.from(html.matchAll(/<tr\b[^>]*>(.*?)<\/tr>/gs), (row) =>
    Array.from(
      row[1].matchAll(/<t[hd]\b[^>]*>/g),
      (cell) => cell[0].match(/text-align:(\w+)/)?.[1] ?? "default",
    ),
  );
}

test("numeric headers and cells align together, leaving mixed and text columns alone", () => {
  const table = [
    "|变化|项目|占比|数量|混合|空列|备注|",
    "|---|---|---|---|---|---|---|",
    "|**−10**|服务端|12.5%|1,234.50|3||A|",
    "|+2|客户端|-.25 ％|`0`|未完成||B|",
    "|-4.3|合计|100 %||5||C|",
  ].join("\n");
  const expected = [
    "right",
    "default",
    "right",
    "right",
    "default",
    "default",
    "default",
  ];
  for (const status of ["generating", "completed"] as const) {
    const html = render(table, status);
    assertCopyButtons(html, 0);
    assert.deepEqual(alignments(html), [
      expected,
      expected,
      expected,
      expected,
    ]);
  }
});

test("explicit GFM alignment wins and a later text row cancels numeric alignment", () => {
  const table = "|左|中|右|自动|\n|:---|:---:|---:|---|\n|42|3.14|正文|7|";
  const before = ["left", "center", "right", "right"];
  assert.deepEqual(alignments(render(table, "generating")), [before, before]);
  const after = ["left", "center", "right", "default"];
  assert.deepEqual(
    alignments(render(table + "\n|5|6|说明|12,34|", "generating")),
    [after, after, after],
  );
});

function tokenText(result: HighlightResult | null) {
  return result?.tokens
    .map((line) => line.map((token) => token.content).join(""))
    .join("\n");
}

test("local grammars preserve each delta and provide both theme colors", async () => {
  const themes = replyCode.getThemes();
  for (const [language, code] of [
    [
      "typescript",
      "const greet = (name: string) => {\n  return '你好' + name;",
    ],
    ["python", "def greet(name: str):\n    return '你好' + name"],
  ]) {
    const { promise, resolve } = Promise.withResolvers<HighlightResult>();
    const initial = replyCode.highlight(
      { language, code, themes, isIncomplete: true },
      resolve,
    );
    assert.equal(tokenText(initial), code);
    const highlighted = await promise;
    assert.equal(tokenText(highlighted), code);
    for (const property of ["color", "--shiki-dark"]) {
      const colors = highlighted.tokens
        .flat()
        .map((token) => token.htmlStyle?.[property])
        .filter(Boolean);
      assert.ok(new Set(colors).size >= 3, language + " " + property);
    }
  }
});

test("unknown and unlabelled code stays literal without a grammar", () => {
  const code = "  <script>中文</script>\n\n    indented";
  for (const language of ["", "not-a-language"]) {
    const result = replyCode.highlight({
      language,
      code,
      themes: replyCode.getThemes(),
    });
    assert.equal(tokenText(result), code);
  }
});

test("if the grammar never loads each new chunk still replaces the previous text", (t) => {
  t.mock.method(shiki, "highlight", () => null);
  for (const code of ["const text =", "const text = '中文';\n  next()"]) {
    const result = replyCode.highlight({
      code,
      language: "typescript",
      themes: replyCode.getThemes(),
      isIncomplete: true,
    });
    assert.equal(tokenText(result), code);
  }
});
