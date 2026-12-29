import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { DiffPageContent } from "../../../../../src/renderer/src/document-diff/view";
import type {
  DisplayPage,
  DisplayRow,
} from "../../../../../src/renderer/src/document-diff/session";

const header = {
  changes: 1,
  originalLines: 4,
  revisionLines: 5,
  originalChangedLines: 1,
  revisionChangedLines: 2,
};
const row: DisplayRow = {
  change: 1,
  kind: "replace",
  original: { after: 2, count: 1 },
  revision: { after: 2, count: 2 },
  side: "original",
  line: 3,
  continued: false,
  text: "<img>中文🙂\\s\\t",
  ending: "CRLF",
};
function render(page: DisplayPage) {
  return renderToStaticMarkup(<DiffPageContent page={page} />);
}

it("shows one change with separate side counts, literal text, blank lines and line endings", () => {
  const html = render({
    header,
    rows: [
      row,
      { ...row, side: "revision", text: "", ending: "LF" },
      { ...row, side: "revision", line: 4, text: "[link](file)", ending: "none" },
    ],
    hasNext: false,
  });
  expect(html).toContain("共 1 段差异");
  expect(html).toContain("原版 4 行，涉及 1 行");
  expect(html).toContain("新版 5 行，涉及 2 行");
  expect(html.match(/第 1 段 · 修改/g)).toHaveLength(1);
  expect(html).toContain("&lt;img&gt;中文🙂\\s\\t");
  expect(html).not.toMatch(/<img|<a\b/);
  for (const part of ["原版 3", "新版 4", "空行", "CRLF", ">LF<", "末尾无换行"])
    expect(html).toContain(part);
});

it("keeps the original line number and both continuation markers on middle fragments", () => {
  const html = render({ header, rows: [{ ...row, continued: true, ending: null }], hasNext: true });
  for (const part of ["修改（续）", "原版 3（续行）", "下页续"]) expect(html).toContain(part);
});

it("identifies empty sides without inventing a line zero", () => {
  const html = render({
    header: { ...header, changes: 2, revisionChangedLines: 1 },
    rows: [
      {
        ...row,
        kind: "insert",
        side: "revision",
        original: { after: 0, count: 0 },
        revision: { after: 0, count: 1 },
        line: 1,
      },
      { ...row, kind: "delete", change: 2, revision: { after: 3, count: 0 } },
    ],
    hasNext: false,
  });
  for (const part of ["新增", "原版文首（空）", "删除", "新版第 3 行后（空）"])
    expect(html).toContain(part);
  expect(html).not.toContain("第 0 行");
});

it("reports equal empty documents without rendering any fragments", () => {
  const html = render({
    header: {
      changes: 0,
      originalLines: 0,
      revisionLines: 0,
      originalChangedLines: 0,
      revisionChangedLines: 0,
    },
    rows: [],
    hasNext: false,
  });
  expect(html).toContain("未发现差异");
  expect(html).not.toContain("<code");
});
