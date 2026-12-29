import { useEffect, useRef, useState } from "react";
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
import { Streamdown } from "streamdown";
import type { CloudAttachment } from "@best/contracts";
import { categoryLabels, parseTable, slides as splitSlides } from "./model";
import type { Category, Resource } from "./model";
import { sources } from "./model";
import styles from "./space.module.css";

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
        {items.map((it) => {
          const Icon = catIcon[it.type];
          const starred = stars.includes(it.id);
          return (
            <li
              key={it.id}
              className={styles.row}
              tabIndex={0}
              onClick={() => open(it.id)}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  open(it.id);
                }
              }}
            >
              <Icon className={styles.rowIcon} aria-hidden />
              <span className={styles.rowName}>{it.name}</span>
              <span className={styles.rowLoc}>
                {sources[it.source]} · {categoryLabels[it.type]} · {it.path}
              </span>
              <span className={styles.rowTime}>{fmtTime(it.updated)}</span>
              <button
                type="button"
                className={styles.star}
                aria-pressed={starred}
                aria-label={starred ? "取消收藏" : "收藏"}
                onClick={(e) => {
                  e.stopPropagation();
                  star(it.id);
                }}
              >
                <Star
                  size={16}
                  fill={starred ? "currentColor" : "none"}
                  aria-hidden
                />
              </button>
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
  const ref = useRef<HTMLDivElement>(null);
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
    <article
      className={styles.card}
      tabIndex={0}
      onClick={() => open(item.id)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open(item.id);
        }
      }}
    >
      <div className={styles.thumb} ref={ref} data-cat={item.type}>
        {item.type === "image" && item.source !== "project" ? (
          url ? (
            <img src={url} alt={item.name} loading="lazy" />
          ) : (
            <span className={styles.thumbHint}>
              {failed ? "加载失败" : "加载中…"}
            </span>
          )
        ) : (
          <Icon className={styles.thumbIcon} aria-hidden />
        )}
        <span className={styles.badge}>{ext(item.name)}</span>
        <span className={styles.srcTag}>{sources[item.source]}</span>
      </div>
      <h3 className={styles.cardName} title={item.name}>
        {item.name}
      </h3>
      <button
        type="button"
        className={styles.star}
        aria-pressed={starred}
        aria-label={starred ? "取消收藏" : "收藏"}
        onClick={(e) => {
          e.stopPropagation();
          star(item.id);
        }}
      >
        <Star size={16} fill={starred ? "currentColor" : "none"} aria-hidden />
      </button>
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

  function onSelect() {
    const node = boxRef.current;
    const s = window.getSelection();
    if (!node || !s || s.isCollapsed) {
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
      x: Math.max(0, Math.min(r.left - host.left, host.width - 146)),
      y: r.bottom - host.top + 6,
    });
  }

  function doQuote() {
    quote(cached.current);
    window.getSelection()?.removeAllRanges();
    setSel(null);
  }
  function doCopy() {
    void navigator.clipboard?.writeText(cached.current);
    window.getSelection()?.removeAllRanges();
    setSel(null);
  }

  let body: React.ReactNode;
  if (value.kind === "image") {
    body = (
      <figure className={styles.imgWrap}>
        <img
          className={zoom ? styles.zoomed : ""}
          src={value.data}
          alt={value.name}
        />
        <button
          type="button"
          className={styles.zoomBtn}
          aria-pressed={zoom}
          onClick={() => setZoom((z) => !z)}
        >
          <ZoomIn size={16} aria-hidden /> {zoom ? "缩小" : "放大"}
        </button>
      </figure>
    );
  } else {
    const name = item.name.toLowerCase();
    const text = value.text;
    if (item.type === "deck")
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
      className={styles.preview}
      onMouseUp={onSelect}
      onKeyUp={onSelect}
    >
      {body}
      {sel && (
        <span
          className={styles.quoteBtn}
          style={{ left: sel.x, top: sel.y }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <button type="button" onClick={doCopy}>
            复制
          </button>
          <button type="button" onClick={doQuote}>
            <Quote size={14} aria-hidden /> 引用追问
          </button>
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
        <button
          type="button"
          disabled={i <= 0}
          onClick={() => onSlide(i - 1)}
          aria-label="上一页"
        >
          <ChevronLeft size={16} aria-hidden /> 上一页
        </button>
        <span aria-live="polite">
          {i + 1} / {list.length}
        </span>
        <button
          type="button"
          disabled={i >= list.length - 1}
          onClick={() => onSlide(i + 1)}
          aria-label="下一页"
        >
          下一页 <ChevronRight size={16} aria-hidden />
        </button>
        <button type="button" onClick={() => quote(list[i])}>
          <Quote size={14} aria-hidden /> 引用本页
        </button>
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
    <div className={styles.tableWrap}>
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
          </tr>
        </thead>
        <tbody>
          {rows.slice(1, 200).map((r, i) => (
            <tr key={i}>
              {r.slice(0, 40).map((c, j) => (
                <td key={j}>{c}</td>
              ))}
              <td>
                <button
                  type="button"
                  className={styles.rowQuote}
                  onClick={() => quote(r.slice(0, 40).join("\t"))}
                >
                  引用本行
                </button>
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
            <button
              type="button"
              className={styles.rowQuote}
              onClick={() => quote(clean)}
            >
              引用
            </button>
          </li>
        );
      })}
    </ul>
  );
}
