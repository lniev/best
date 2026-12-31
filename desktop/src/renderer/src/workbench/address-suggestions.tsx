import { useEffect, useRef } from "react";
import { Clock, Search, Star } from "lucide-react";
import { Button } from "@best/ui/button";
import styles from "./sidebar-browser.module.css";
import { matchLibrary, type Entry } from "./browser-menu";

export type Suggestion =
  | { kind: "url"; url: string; label: string }
  | { kind: "entry"; entry: Entry; bookmarked: boolean }
  | { kind: "search"; query: string };

/**
 * 判断输入是否可作为搜索关键词（trim 后 1..200 字符）。
 * 允许空白、普通中文/英文/数字与常见标点；拒绝路径、协议、控制字符、
 * 裸点串、明显 token 以及包含敏感 key=value 的内容。
 */
export function canSearch(value: string): boolean {
  const query = value.trim();
  if (query.length < 1 || query.length > 200) return false;
  if (/[\p{Cc}\p{Cf}]/u.test(query)) return false;
  // 斜杠、反斜杠、冒号、@、?# 等 URL 结构字符
  if (/[\\/:@?#]/.test(query)) return false;
  // 明显 token：JWT、带前缀的密钥（如 sk-、ghp_、AKIA、xoxb-）、长随机串
  if (/(?:^|[\s"'“”‘’([{<])(?:eyJ[A-Za-z0-9_-]{8,}|(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xox[bapr]|akia|asia)-*[A-Za-z0-9_]{6,})/i.test(query)) return false;
  if (/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/.test(query)) return false;
  if (/(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/i.test(query)) return false;
  if (/(?<![A-Za-z0-9])(?:[A-Za-z0-9+/]{40,}={0,2})(?![A-Za-z0-9+/=])/.test(query)) return false;
  // 敏感 key=value 形式，例如 token=xxx、password: xxx、api_key=...
  if (
    /\b(?:pass(?:word|wd)?|pwd|secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|auth|authorization|session(?:[_-]?id)?|cookie|private[_-]?key|bearer)\b\s*[:=]\s*\S+/i.test(
      query,
    )
  )
    return false;
  return true;
}

export function buildSuggestions(raw: string, history: Entry[], bookmarks: Entry[], address: string | undefined): Suggestion[] {
  const value = raw.trim();
  const out: Suggestion[] = [];
  if (!value) return out;
  if (address) out.push({ kind: "url", url: address, label: address });
  const seen = new Set<string>();
  const bookmarked = new Set(bookmarks.map((b) => b.url));
  const byRecent = (a: Entry, b: Entry) => Math.min(b.at, 9e15) - Math.min(a.at, 9e15) || a.url.localeCompare(b.url);
  for (const entry of matchLibrary(bookmarks, value, 3).sort(byRecent)) {
    if (seen.has(entry.url) || entry.url === address) continue;
    seen.add(entry.url);
    out.push({ kind: "entry", entry, bookmarked: true });
  }
  for (const entry of matchLibrary(history, value, 5)) {
    if (seen.has(entry.url) || entry.url === address) continue;
    seen.add(entry.url);
    out.push({ kind: "entry", entry, bookmarked: bookmarked.has(entry.url) });
  }
  // 可搜索关键词允许纯英文与带空格词组；地址可解析时仍由地址优先。
  // 内部协议（如 javascript:、data:）始终不提供搜索。
  if (address === undefined && canSearch(value) && !/^[a-z][a-z0-9+.-]*:/i.test(value))
    out.push({ kind: "search", query: value });
  return out.slice(0, 8);
}

export function searchUrl(query: string) {
  return `https://www.baidu.com/s?wd=${encodeURIComponent(query)}`;
}

type Props = {
  items: Suggestion[];
  active: number;
  listId: string;
  onActive(index: number): void;
  onPick(item: Suggestion): void;
  onClose(): void;
};

export function AddressSuggestions({ items, active, listId, onActive, onPick, onClose }: Props) {
  const ref = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
    };
  }, [listId, onClose]);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);
  return (
    <ul id={listId} ref={ref} className={styles.suggestions} role="listbox" aria-label="地址与搜索建议" data-browser-menu="" data-density="compact">
      {items.map((item, index) => {
        const title =
          item.kind === "url" ? "打开网址"
            : item.kind === "search" ? `用百度搜索“${item.query}”` : item.entry.title.trim() || item.entry.url;
        const sub =
          item.kind === "url" ? item.label
            : item.kind === "search" ? `将搜索：${item.query}（百度）` : item.entry.url;
        const Icon = item.kind === "url" ? Search : item.kind === "search" ? Search : item.bookmarked ? Star : Clock;
        return (
          <li key={`${item.kind}:${item.kind === "search" ? item.query : item.kind === "url" ? item.url : item.entry.url}`}>
            <Button variant="ghost"
              type="button"
              role="option"
              tabIndex={-1}
              id={`${listId}-${index}`}
              data-index={index}
              aria-selected={index === active}
              className={styles.suggestion}
              onClick={(e) => { if (e.detail === 0) onPick(item); }}
              onMouseEnter={() => onActive(index)}
              onMouseDown={(e) => {
                e.preventDefault();
                onPick(item);
              }}
            >
              <Icon size={13} aria-hidden />
              <span>
                <bdi>{title}</bdi>
                <small><bdi dir="ltr">{sub}</bdi></small>
              </span>
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
