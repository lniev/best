import type { CloudAttachment, CloudFile } from "@best/contracts";

export const categoryLabels = {
  page: "页面",
  document: "文档",
  deck: "幻灯片",
  sheet: "电子表格",
  image: "图像",
  site: "站点",
  meeting: "会议",
} as const;

export type Category = keyof typeof categoryLabels;

export type Source = "cloud" | "local" | "project";

export const sources: Record<Source, string> = {
  cloud: "云端",
  local: "本机",
  project: "项目",
};

export type Resource = {
  id: string;
  name: string;
  type: Category;
  source: Source;
  updated: number;
  path: string;
  size?: number;
  cloud?: CloudFile;
  page?: boolean;
  version?: string;
  read: (signal: AbortSignal) => Promise<CloudAttachment>;
};

export type ProjectSource = {
  key: string;
  list: (signal: AbortSignal) => Promise<Resource[]>;
};

export type Space = { id: string; name: string; ids: string[] };

export type Rule = {
  id: string;
  name: string;
  keywords: string;
  type: Category | "";
  source: Source | "";
};

const MEETING_RE =
  /会议纪要|周会|例会|晨会|早会|晚会|评审会|总结会|sync\s*up|minutes/i;
const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp|svg|avif|ico)$/i;
const SLIDES_MD_RE = /\.slides?\.md$/i;
const DECK_RE = /\.(pptx?|key|odp)$/i;
const HTML_RE = /\.(html?|mhtml?|xhtml)$/i;
const SHEET_RE = /\.(csv|tsv)$/i;
const MARKDOWN_RE = /\.(md|markdown|mdown|mkd)$/i;

export function categorize(name: string, kind?: "image" | "text"): Category {
  if (kind === "image" || IMAGE_RE.test(name)) return "image";
  if (MEETING_RE.test(name)) return "meeting";
  if (HTML_RE.test(name)) return "site";
  if (SHEET_RE.test(name)) return "sheet";
  if (SLIDES_MD_RE.test(name) || DECK_RE.test(name)) return "deck";
  if (MARKDOWN_RE.test(name)) {
    if (/演示稿|幻灯片/.test(name)) return "deck";
    return "document";
  }
  return "document";
}

function splitKeywords(keywords: string): string[] {
  return keywords
    .split(/[\s,，、;；|/\\]+/u)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

export function matchesRule(item: Resource, rule: Rule): boolean {
  if (rule.type && item.type !== rule.type) return false;
  if (rule.source && item.source !== rule.source) return false;
  const terms = splitKeywords(rule.keywords);
  if (terms.length === 0) return true;
  const haystack = (item.name + "\n" + item.path).toLowerCase();
  return terms.some((t) => haystack.includes(t));
}

const MAX_ROWS = 200;
const MAX_COLS = 40;

export function parseTable(text: string, delimiter: string): string[][] {
  const dl = delimiter || ",";

  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;

  const pushField = () => {
    row.push(field);
    field = "";
    fieldStarted = false;
  };
  const pushRow = () => {
    pushField();
    if (rows.length < MAX_ROWS) rows.push(row.slice(0, MAX_COLS));
    row = [];
  };

  for (let i = 0; i < src.length; i++) {
    if (inQuotes) {
      const ch = src[i];
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    const ch = src[i];
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
    } else if (src.startsWith(dl, i)) {
      pushField();
      i += dl.length - 1;
    } else if (ch === "\r") {
      if (src[i + 1] === "\n") i++;
      pushRow();
    } else if (ch === "\n") {
      pushRow();
    } else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (field !== "" || row.length > 0 || inQuotes || fieldStarted) pushRow();
  if (rows.length === 0) rows.push([]);

  return rows;
}

export function slides(text: string): string[] {
  const body = text.replace(/^﻿/, "");
  const lines = body.split(/\r\n|\r|\n/);

  let start = 0;
  while (start < lines.length && lines[start].trim() === "") start++;
  if (start < lines.length && /^---+\s*$/.test(lines[start])) {
    let end = start + 1;
    while (end < lines.length && !/^---+\s*$/.test(lines[end])) end++;
    if (
      end < lines.length &&
      lines.slice(start + 1, end).some((l) => /^[A-Za-z_-][\w-]*\s*:/.test(l))
    ) {
      start = end + 1;
    }
  }

  const out: string[] = [];
  let buf: string[] = [];
  const flush = () => {
    const slide = buf.join("\n").trim();
    if (slide) out.push(slide);
    buf = [];
  };
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (/^---+\s*$/.test(line)) flush();
    else buf.push(line);
  }
  flush();
  return out;
}
