import {
  createContext,
  createElement,
  useContext,
  type ReactNode,
} from "react";
import type { ExtraProps } from "streamdown";

export type ReplyLink = {
  href: string;
  label: string;
  source: "link" | "image" | "code" | "text";
  children: ReactNode;
  standalone?: boolean;
};

type RenderLink = (link: ReplyLink) => ReactNode;
export const ReplyLinks = createContext<RenderLink | undefined>(undefined);

export function ReplyLinksProvider({
  children,
  render,
}: {
  children?: ReactNode;
  render: RenderLink;
}) {
  return createElement(ReplyLinks.Provider, { value: render }, children);
}

type Target = Omit<ReplyLink, "children">;
type Element = NonNullable<ExtraProps["node"]>;
type Parent = Pick<Element, "children"> & { tagName?: string };
type LinkedElement = Element & { data?: { replyTarget?: Target } };

export function ReplyLinkElement({
  node,
  children,
}: ExtraProps & { children?: ReactNode }) {
  const render = useContext(ReplyLinks);
  const target = (node as LinkedElement | undefined)?.data?.replyTarget;
  const fallback = node?.tagName === "img" ? altText(node) : children;
  return render && target
    ? render({ ...target, children: fallback })
    : fallback;
}

function altText(node: Element) {
  return typeof node.properties.alt === "string" ? node.properties.alt : "";
}

function text(node: Element): string {
  if (node.tagName === "img") return altText(node);
  return node.children
    .map((child) =>
      child.type === "text"
        ? child.value
        : child.type === "element"
          ? text(child)
          : "",
    )
    .join("");
}

// Adapted from Orca 1.4.214 native-chat-file-link-tree.ts,
// native-chat-href-routing.ts and file-link-location.ts.
// MIT, desktop/third-party/orca-LICENSE.txt. A same-folder filename with a
// line suffix (app.ts:12) can look like a URL scheme.
const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const bareLocation = /^[^\s:/\\]*\.[\p{L}\p{N}_+-]+:\d+(?::\d+)?$/u;
const line =
  /(?::\d+(?::\d+)?|#[Ll]\d+(?:[Cc]\d+)?(?:-[Ll]?\d+(?:[Cc]\d+)?)?)$/;
const extension = /\.[\p{L}][\p{L}\p{N}\p{M}_+-]*$/u;
const forbidden = /[\p{Cc}\p{Cf}\p{Cs}\\]/u;
const development = /^(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}(?:[/?#]|$)/i;

function destination(value: string, image: boolean) {
  if (!value || value.length > 4096 || forbidden.test(value)) return;
  // remark encodes square brackets in Markdown links, including IPv6 hosts.
  const href = value.replace(
    /^((?:https?:\/\/)?)%5B::1%5D(?=[:/?#]|$)/i,
    "$1[::1]",
  );
  try {
    const localServer = development.test(href);
    if (localServer || /^https?:\/\/[^/\\]/i.test(href)) {
      if (image || /\s/.test(href)) return;
      const url = new URL(localServer ? "http://" + href : href);
      if (!url.username && !url.password) return href;
      return;
    }
    const local = href.replace(
      /^(?:file:(?:\/\/(?:localhost)?)?|sandbox:)(?=\/)/i,
      "",
    );
    if (/\?|%(?:2f|5c)/i.test(local)) return;
    const path = decodeURIComponent(local.replace(/%(?![\da-f]{2})/gi, "%25"));
    if (
      !path ||
      path !== path.trim() ||
      path.startsWith("#") ||
      path.startsWith("//") ||
      path.split("/").includes("..") ||
      forbidden.test(path) ||
      (image && !/\.(?:png|jpe?g|webp|gif)(?:#.*)?$/i.test(path))
    )
      return;
    if (!scheme.test(path) || bareLocation.test(path.split("#")[0]))
      return href;
  } catch {
    return;
  }
}

function looksLikePath(value: string, prose: boolean) {
  if (!value || value.length > 4096) return false;
  if (development.test(value)) return true;
  if (!prose && /^https?:\/\//i.test(value)) return !/\s/.test(value);
  if (prose && !value.includes("/"))
    return line.test(value) && extension.test(value.replace(line, ""));
  if (/\s/.test(value) && !/^(?:\.?\/|file:\/|sandbox:\/)/i.test(value))
    return false;
  return (
    /^(?:\.?\/|file:\/|sandbox:\/)/i.test(value) ||
    (!prose && value.includes("/")) ||
    value.endsWith("/") ||
    line.test(value) ||
    extension.test(value)
  );
}

function detected(
  child: Element["children"][number],
  href: string,
  source: "text" | "code",
): LinkedElement {
  return {
    type: "element",
    tagName: "a",
    properties: {},
    data: { replyTarget: { href, label: href, source } },
    children: [child],
  };
}

// Match whole tokens only. In prose require a separator or file location,
// so dotted model names, package versions and common words stay plain.
const token =
  /(?:^|[\s([{'",;=，。！？、：；（【“‘])((?:\[::1\])?[^\s()[\]{}<>,'";!，。！？、：；（）【】“”‘’]+)/gu;

function appendText(value: string, children: Element["children"]) {
  let cursor = 0;
  for (const match of value.matchAll(token)) {
    if (match[1].length > 4096) continue;
    const literal = match[1].replace(/[.:?]+$/, "");
    if (!looksLikePath(literal, true)) continue;
    const href = destination(literal, false);
    if (!href) continue;
    const start = match.index + match[0].length - match[1].length;
    if (start > cursor)
      children.push({ type: "text", value: value.slice(cursor, start) });
    children.push(detected({ type: "text", value: literal }, href, "text"));
    cursor = start + literal.length;
  }
  if (cursor < value.length)
    children.push({ type: "text", value: value.slice(cursor) });
}

function markAuthored(node: LinkedElement) {
  const image = node.tagName === "img";
  const key = image ? "src" : "href";
  const raw = node.properties[key];
  delete node.properties[key];
  const href = typeof raw === "string" && destination(raw, image);
  if (!href) return;
  const first = node.children[0];
  if (
    first?.type === "text" &&
    first.position?.start.offset === node.position?.start.offset &&
    /^www\./i.test(first.value)
  )
    return;
  node.data ??= {};
  node.data.replyTarget = {
    href,
    source: image ? "image" : "link",
    label: text(node) || href,
  };
}

// Keep destinations in HAST data only, never as browser attributes. This
// runs before the unchanged sanitizer strips file: and filename:line URLs.
// The host separately verifies project ownership and handles user gestures.
export function annotateReplyLinks() {
  return function visit(parent: Parent) {
    const children: Element["children"] = [];
    for (const child of parent.children) {
      if (child.type === "text" && /[/:#]/.test(child.value)) {
        appendText(child.value, children);
        continue;
      }
      if (child.type === "element") {
        switch (child.tagName) {
          case "a":
          case "img":
            markAuthored(child);
            break;
          case "pre":
            break;
          case "code": {
            const value = text(child).trim();
            const href =
              looksLikePath(value, false) && destination(value, false);
            if (href) {
              children.push(detected(child, href, "code"));
              continue;
            }
            break;
          }
          default:
            visit(child);
        }
      }
      children.push(child);
    }
    parent.children = children;
    if (parent.tagName === "p" || parent.tagName === "li")
      markStandalone(children, parent.tagName === "p");
  };
}

// Single pass over direct content. Keep the only link per line: undefined
// means empty so far, null means other visible content, Target means link.
function markStandalone(children: Element["children"], preserveBreaks: boolean) {
  let candidate: Target | null | undefined;
  const finishLine = () => {
    if (candidate) candidate.standalone = true;
    candidate = undefined;
  };
  const scan = (item: Element["children"][number]) => {
    if (item.type === "text") {
      const lines = preserveBreaks
        ? item.value.split(/\r\n?|\n/)
        : [item.value];
      for (const [i, part] of lines.entries()) {
        if (i > 0) finishLine();
        if (part.trim()) candidate = null;
      }
      return;
    }
    if (item.type !== "element") return;
    if (item.tagName === "a" || item.tagName === "img") {
      const target = (item as LinkedElement).data?.replyTarget;
      if (target) {
        candidate = candidate === undefined ? target : null;
        return;
      }
    }
    if (/^(?:br|p|ul|ol|pre|blockquote|hr)$/.test(item.tagName ?? "")) {
      finishLine();
      return;
    }
    if (
      item.tagName &&
      /^(?:strong|b|em|i|del|s|u|sub|sup|mark|span|q|cite)$/.test(item.tagName)
    ) {
      item.children.forEach(scan);
      return;
    }
    candidate = null;
  };
  children.forEach(scan);
  finishLine();
}
