import { Suspense, lazy, useContext, useEffect, useRef, useState } from "react";
import type { LucideIcon } from "lucide-react";
import {
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  File,
  FileText,
  Globe,
  Image as ImageIcon,
  ImageOff,
  Presentation,
  Quote,
  Star,
  Table2,
  ZoomIn,
} from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { sourceKind } from "../../../_components/tools/source-kind";
import { ManagementRow } from "../../../_components/management";
import { CopyTextContext } from "../../_lib/copy-text";
import { Streamdown } from "streamdown";
import type { CloudAttachment } from "@best/contracts";
import { categoryLabels, parseTable, slides as splitSlides } from "./model";
import type { Category, Resource } from "./model";
import { sources } from "./model";
import styles from "./space.module.css";

const SourceView = lazy(() => import("../../../_components/tools/source-view"));

const catIcon: Record<Category, LucideIcon> = {
  page: FileText,
  document: File,
  deck: Presentation,
  sheet: Table2,
  image: ImageIcon,
  site: Globe,
  meeting: CalendarClock,
};

const mdComponents = {
  img: (p: { alt?: string }) => (
    <span
      className={styles.imgPh}
      role="img"
      aria-label={p.alt || "图片已屏蔽"}
    >
      <ImageOff size={14} aria-hidden /> 图片已屏蔽
    </span>
  ),
  a: (p: { href?: string; children?: React.ReactNode }) => (
    <span className={styles.linkTxt}>{p.children}</span>
  ),
};

function ext(name: string) {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toUpperCase() : "文件";
}

function fmtTime(t: number) {
  if (!t || t <= 0) return "—";
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return "时间未知";
  return d.toLocaleString("zh-CN", { hour12: false });
}

export function ResourceCards({
  items,
  rows,
  open,
  star,
  stars,
}: {
  items: Resource[];
  rows: boolean;
  open: (id: string) => void;
  star: (id: string) => void;
  stars: string[];
}) {
  if (items.length === 0)
    return (
      <p className={styles.empty} role="status">
        暂无资源
      </p>
    );
  if (rows) {
    return (
      <ul className={styles.rows} aria-label="资源列表">
        {items.map((item) => {
          const Icon = catIcon[item.type];
          return (
            <li key={item.id}>
              <ManagementRow
                title={<span className={styles.rowName}>{item.name}</span>}
                icon={<Icon aria-hidden />}
                description={
                  <span className={styles.path} title={item.path}>
                    {sources[item.source]} · {categoryLabels[item.type]}
                    {item.source !== "cloud" && (
                      <>
                        {" "}
                        · <bdi>{item.path}</bdi>
                      </>
                    )}
                  </span>
                }
                trigger={{
                  "aria-label": item.name,
                  title: item.name,
                  onClick: () => open(item.id),
                }}
                actions={
                  <>
                    <span className={styles.rowTime}>
                      {fmtTime(item.updated)}
                    </span>
                    <Favorite
                      name={item.name}
                      starred={stars.includes(item.id)}
                      toggle={() => star(item.id)}
                    />
                  </>
                }
              />
            </li>
          );
        })}
      </ul>
    );
  }
  return (
    <div className={styles.grid}>
      {items.map((it) => (
        <GridCard
          key={it.id}
          item={it}
          starred={stars.includes(it.id)}
          open={open}
          star={star}
        />
      ))}
    </div>
  );
}

function Favorite({
  name,
  starred,
  toggle,
}: {
  name: string;
  starred: boolean;
  toggle(): void;
}) {
  const label = starred ? "取消收藏" : "收藏";
  return (
    <IconButton
      type="button"
      className={styles.star}
      aria-pressed={starred}
      aria-label={label + " " + name}
      title={label}
      onClick={toggle}
    >
      <Star fill={starred ? "currentColor" : "none"} aria-hidden />
    </IconButton>
  );
}

function GridCard({
  item,
  starred,
  open,
  star,
}: {
  item: Resource;
  starred: boolean;
  open: (id: string) => void;
  star: (id: string) => void;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (item.type !== "image" || !item.read || item.source === "project")
      return;
    const el = ref.current;
    if (!el) return;
    const ac = new AbortController();
    const io = new IntersectionObserver(
      async ([e]) => {
        if (!e.isIntersecting) return;
        io.disconnect();
        try {
          const att = await item.read!(ac.signal);
          if (ac.signal.aborted) return;
          if (att.kind === "image") setUrl(att.data);
        } catch {
          if (!ac.signal.aborted) setFailed(true);
        }
      },
      { rootMargin: "200px" },
    );
    io.observe(el);
    return () => {
      ac.abort();
      io.disconnect();
    };
  }, [item]);
  const Icon = catIcon[item.type];
  return (
    <article className={styles.card}>
      <Button
        type="button"
        variant="ghost"
        className={styles.cardOpen}
        title={item.name}
        aria-label={item.name}
        onClick={() => open(item.id)}
      >
        <span className={styles.thumb} ref={ref} data-cat={item.type}>
          {item.type === "image" && item.source !== "project" ? (
            url ? (
              <img src={url} alt="" loading="lazy" />
            ) : (
              <span className={styles.thumbHint}>
                {failed ? "加载失败" : "加载中…"}
              </span>
            )
          ) : (
            <Icon className={styles.thumbIcon} aria-hidden />
          )}
          <span className={styles.badge}>{ext(item.name)}</span>
        </span>
        <span className={styles.cardInfo}>
          <bdi className={styles.cardName}>{item.name}</bdi>
          <span>
            {sources[item.source]} · {categoryLabels[item.type]}
          </span>
        </span>
      </Button>
      <Favorite
        name={item.name}
        starred={starred}
        toggle={() => star(item.id)}
      />
    </article>
  );
}

export function ResourcePreview({
  item,
  value,
  slide,
  onSlide,
  quote,
}: {
  item: Resource;
  value: CloudAttachment;
  slide: number;
  onSlide: (i: number) => void;
  quote: (text: string) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const cached = useRef("");
  const [sel, setSel] = useState<{ x: number; y: number } | null>(null);
  const [zoom, setZoom] = useState(false);
  const copyText = useContext(CopyTextContext);
  const [copyError, setCopyError] = useState(false);

  function onSelect() {
    setCopyError(false);
    const node = boxRef.current;
    const s = window.getSelection();
    if (!node || !s || s.isCollapsed || node.querySelector("[data-guide-document]")) {
      setSel(null);
      return;
    }
    const text = s.toString().trim();
    if (!text || !node.contains(s.anchorNode) || !node.contains(s.focusNode)) {
      setSel(null);
      return;
    }
    cached.current = text.slice(0, 4000);
    const r = s.getRangeAt(0).getBoundingClientRect();
    const host = node.getBoundingClientRect();
    setSel({
      x: Math.max(0, Math.min(r.left - host.left, host.width - 184)),
      y: r.bottom - host.top + 6,
    });
  }

  function doQuote() {
    quote(cached.current);
    window.getSelection()?.removeAllRanges();
    setSel(null);
  }
  function doCopy() {
    const text = cached.current;
    void Promise.resolve()
      .then(() => copyText(text))
      .catch(() => setCopyError(true));
    window.getSelection()?.removeAllRanges();
    setSel(null);
  }

  const source = value.kind === "text" && sourceKind(item.name);
  let body: React.ReactNode;
  if (value.kind === "image") {
    body = (
      <figure className={styles.imgWrap}>
        <img
          className={zoom ? styles.zoomed : ""}
          src={value.data}
          alt={value.name}
        />
        <Button
          variant="ghost"
          type="button"
          className={styles.zoomBtn}
          aria-pressed={zoom}
          onClick={() => setZoom((z) => !z)}
        >
          <ZoomIn size={16} aria-hidden /> {zoom ? "缩小" : "放大"}
        </Button>
      </figure>
    );
  } else {
    const name = item.name.toLowerCase();
    const text = value.text;
    if (source)
      body = (
        <Suspense fallback={<pre className={styles.plain}>{text || "内容为空"}</pre>}>
          <SourceView key={item.id} name={item.name} text={text} onQuote={quote} />
        </Suspense>
      );
    else if (item.type === "deck")
      body = (
        <SlideView text={text} slide={slide} onSlide={onSlide} quote={quote} />
      );
    else if (item.type === "sheet")
      body = <CsvView name={name} text={text} quote={quote} />;
    else if (item.type === "site")
      body = <pre className={styles.plain}>{text || "内容为空"}</pre>;
    else if (item.type === "meeting")
      body = <MeetingView text={text} quote={quote} />;
    else if (item.type === "document" || item.type === "page")
      body = (
        <Streamdown mode="static" skipHtml components={mdComponents}>
          {text || "*内容为空*"}
        </Streamdown>
      );
    else body = <pre className={styles.plain}>{text || "内容为空"}</pre>;
  }

  return (
    <div
      ref={boxRef}
      className={source ? styles.sourcePreview : styles.preview}
      onMouseUp={onSelect}
      onKeyUp={(event) => {
        if (event.key === "Escape") setSel(null);
        else if (event.shiftKey) onSelect();
      }}
    >
      {copyError && <p role="status">复制失败，请手动复制所选文字。</p>}
      {body}
      {sel && (
        <span
          className={styles.quoteBtn}
          style={{ left: sel.x, top: sel.y }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <Button variant="ghost" size="sm" type="button" onClick={doCopy}>
            复制
          </Button>
          <Button variant="ghost" size="sm" type="button" onClick={doQuote}>
            <Quote size={14} aria-hidden /> 引用追问
          </Button>
        </span>
      )}
    </div>
  );
}

function SlideView({
  text,
  slide,
  onSlide,
  quote,
}: {
  text: string;
  slide: number;
  onSlide: (i: number) => void;
  quote: (text: string) => void;
}) {
  const list = splitSlides(text);
  if (list.length === 0)
    return (
      <p className={styles.empty} role="status">
        无幻灯片内容
      </p>
    );
  const i = Math.min(slide, list.length - 1);
  return (
    <section className={styles.slides} aria-label="幻灯片预览">
      <div className={styles.slideBody}>
        <Streamdown mode="static" skipHtml components={mdComponents}>
          {list[i]}
        </Streamdown>
      </div>
      <div className={styles.slideBar}>
        <Button
          variant="ghost"
          type="button"
          disabled={i <= 0}
          onClick={() => onSlide(i - 1)}
          aria-label="上一页"
        >
          <ChevronLeft size={16} aria-hidden /> 上一页
        </Button>
        <span aria-live="polite">
          {i + 1} / {list.length}
        </span>
        <Button
          variant="ghost"
          type="button"
          disabled={i >= list.length - 1}
          onClick={() => onSlide(i + 1)}
          aria-label="下一页"
        >
          下一页 <ChevronRight size={16} aria-hidden />
        </Button>
        <Button variant="ghost" type="button" onClick={() => quote(list[i])}>
          <Quote size={14} aria-hidden /> 引用本页
        </Button>
      </div>
    </section>
  );
}

function CsvView({
  name,
  text,
  quote,
}: {
  name: string;
  text: string;
  quote: (text: string) => void;
}) {
  const dl = name.endsWith(".tsv") ? "\t" : ",";
  const rows = parseTable(text, dl);
  if (rows.length === 0)
    return (
      <p className={styles.empty} role="status">
        表格为空
      </p>
    );
  const raw = text
    .replace(/^﻿/, "")
    .split(/\r\n|\r|\n/)
    .filter((l) => l.trim() !== "");
  const rawRows = raw.length;
  const rawCols = raw.length > 0 ? raw[0].split(dl).length : 0;
  const head = rows[0].slice(0, 40);
  return (
    <div
      className={styles.tableWrap}
      tabIndex={0}
      role="region"
      aria-label="表格预览"
    >
      {(rawRows > 200 || rawCols > 40) && (
        <p className={styles.limit} role="note">
          仅显示前 200 行、40 列
        </p>
      )}
      <table className={styles.table}>
        <thead>
          <tr>
            {head.map((c, j) => (
              <th key={j} scope="col">
                {c || `列${j + 1}`}
              </th>
            ))}
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          {rows.slice(1, 200).map((r, i) => (
            <tr key={i}>
              {r.slice(0, 40).map((c, j) => (
                <td key={j}>{c}</td>
              ))}
              <td>
                <Button
                  variant="ghost"
                  type="button"
                  className={styles.rowQuote}
                  onClick={() => quote(r.slice(0, 40).join("\t"))}
                >
                  引用本行
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function MeetingView({
  text,
  quote,
}: {
  text: string;
  quote: (text: string) => void;
}) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length === 0)
    return (
      <p className={styles.empty} role="status">
        无会议纪要
      </p>
    );
  return (
    <ul className={styles.minutes}>
      {lines.map((l, i) => {
        const todo = /TODO|待办/i.test(l);
        const hl = l.startsWith("!");
        const clean = hl ? l.slice(1).trim() : l;
        return (
          <li key={i} className={hl ? styles.hl : ""}>
            {todo && <span className={styles.todo}>TODO</span>}
            <span>{clean}</span>
            <Button
              variant="ghost"
              type="button"
              className={styles.rowQuote}
              onClick={() => quote(clean)}
            >
              引用
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
