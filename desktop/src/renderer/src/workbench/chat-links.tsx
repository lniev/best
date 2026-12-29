/// <reference types="vite/client" />
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  ChatLinkResult,
  LocalAgentBridge,
  LocalProject,
} from "@best/desktop-sdk";
import { ReplyLinksProvider, type ReplyLink } from "@best/workspace";
import {
  ArrowUpRight,
  ChevronRight,
  Expand,
  FileCode2,
  FileText,
  Folder,
  Globe,
  Image,
  Layers,
  Play,
  SquareTerminal,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { Open } from "../review/review";
import { browserAddress } from "./sidebar-browser";
import { chatLinkPreviews, formatBytesOneDecimal } from "./chat-link-preview";
import { WebLinkMenu, isWebLink } from "./web-link-menu";
import styles from "./chat-links.module.css";

type Props = {
  children: ReactNode;
  project?: LocalProject;
  bridge: LocalAgentBridge;
  active: boolean;
  blocked: boolean;
  version?: string;
  onPreview: Open;
  onWeb(url: string): void;
};
type Photo = { src: string; path: string };
type Reader = ReturnType<typeof chatLinkPreviews>;
type Host = Omit<Props, "children" | "version"> & {
  reader?: Reader;
  show(photo: Photo): void;
};
const HostContext = createContext<Host | null>(null);
export function useChatLinkHost() {
  return useContext(HostContext);
}

function renderLink(link: ReplyLink) {
  return <ScopedShortcut link={link} />;
}

function ScopedShortcut({ link }: { link: ReplyLink }) {
  const host = useContext(HostContext)!;
  const scope = host.project?.authorized ? host.project.id : "";
  return (
    <Shortcut
      key={JSON.stringify([scope, host.active, link.href])}
      link={link}
      host={host}
    />
  );
}

// Only resolve links near the visible transcript. Hide results immediately
// when the grant changes, including while a hidden side tab is still mounted.
export function ChatLinks({ children, version, ...props }: Props) {
  const { project, active, bridge } = props;
  const owner = project?.authorized ? project.id : undefined;
  const reader = useMemo(
    () => (owner ? chatLinkPreviews(bridge, owner, version) : undefined),
    [owner, bridge, version],
  );
  useLayoutEffect(() => reader?.connect(), [reader]);
  const [photo, setPhoto] = useState<Photo & { owner: string }>();
  if (photo && (!active || photo.owner !== owner)) setPhoto(undefined);
  return (
    <HostContext.Provider
      value={{
        ...props,
        reader,
        show: (image) => {
          if (owner) setPhoto({ ...image, owner });
        },
      }}
    >
      <ReplyLinksProvider render={renderLink}>{children}</ReplyLinksProvider>
      {active && owner && photo && (
        <Picture photo={photo} close={() => setPhoto(undefined)} />
      )}
    </HostContext.Provider>
  );
}

function Picture({ photo, close }: { photo: Photo; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [actual, zoom] = useState(false);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      className={styles.photo}
      aria-label="查看图片"
      ref={dialog}
      onCancel={close}
      onClick={(event) => {
        if (event.target === dialog.current) close();
      }}
    >
      <div>
        <header>
          <bdi title={photo.path}>{photo.path}</bdi>
          <button
            type="button"
            aria-label={actual ? "适应窗口" : "原始尺寸"}
            onClick={() => zoom(!actual)}
          >
            {actual ? <ZoomOut aria-hidden /> : <ZoomIn aria-hidden />}
          </button>
          <button type="button" aria-label="关闭图片" onClick={close}>
            <X aria-hidden />
          </button>
        </header>
        <div className={styles.canvas} data-actual={actual}>
          <img src={photo.src} alt={photo.path} />
        </div>
      </div>
    </dialog>
  );
}

function LocalLabel({
  link,
  info,
  compact,
}: {
  link: ReplyLink;
  info: ChatLinkResult;
  compact: boolean;
}) {
  const { path, kind, bytes, pages, thumbnail, line, column } = info;
  const names = path.split("/");
  const name = names.at(-1)!;
  const caption = link.label && link.label !== link.href ? link.label : name;
  const label = <bdi className={styles.name}>{caption}</bdi>;
  switch (kind) {
    case "image":
      return (
        <>
          {thumbnail && !compact ? (
            <img src={thumbnail} alt="" />
          ) : (
            <Image aria-hidden />
          )}
          {label}
          {!compact && <Expand aria-hidden className={styles.small} />}
        </>
      );
    case "document":
      if (compact)
        return (
          <>
            <FileText aria-hidden />
            {label}
          </>
        );
      return (
        <>
          <FileText aria-hidden />
          <span>
            {label}
            <small>
              {[
                name.split(".").at(-1)?.toUpperCase(),
                pages && pages + " 页",
                bytes !== undefined && formatBytesOneDecimal(bytes),
              ]
                .filter(Boolean)
                .join(" · ")}
            </small>
          </span>
          <ArrowUpRight className={styles.small} aria-hidden />
        </>
      );
    case "code":
      return (
        <>
          <FileCode2 aria-hidden />
          <bdi className={styles.name}>
            {name}
            {line && (
              <span>
                :{line}
                {column ? ":" + column : ""}
              </span>
            )}
          </bdi>
        </>
      );
    case "folder":
      return (
        <>
          <Folder aria-hidden />
          {!compact && names.length > 1 && (
            <>
              <bdi className={styles.parent}>{names.at(-2)}</bdi>
              <ChevronRight className={styles.small} aria-hidden />
            </>
          )}
          <bdi className={styles.name}>{name}</bdi>
        </>
      );
    case "app": {
      const script = /\.command$/i.test(path);
      const Icon = script ? SquareTerminal : Layers;
      const appLabel = caption.replace(/\.app$/i, "");
      return (
        <>
          {compact ? (
            <Icon aria-hidden />
          ) : (
            <span className={styles.icon}>
              <Icon aria-hidden />
            </span>
          )}
          <bdi className={styles.name}>{appLabel}</bdi>
          {!compact && (
            <span className={styles.start}>
              <Play className={styles.small} aria-hidden />
              {script ? "运行脚本" : "启动"}
            </span>
          )}
        </>
      );
    }
  }
}

function Shortcut({ link, host }: { link: ReplyLink; host: Host }) {
  const { project, active, blocked, bridge, reader, onPreview, show } =
    host;
  const { href, label, source, children } = link;
  const element = useRef<HTMLSpanElement>(null);
  const [info, receive] = useState<ChatLinkResult>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const isWeb = isWebLink(href);
  const address = isWeb ? browserAddress(href) : undefined;
  const owner = project?.authorized ? project.id : undefined;
  // The key includes the grant and href. During a same-project recheck keep
  // the visible row stable until its replacement arrives.

  useEffect(() => {
    const node = element.current;
    if (!node || !active || !reader || isWeb) return;
    let live = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        void reader.inspect(href).then((info) => {
          if (live) receive(info);
        });
      },
      { rootMargin: "180px" },
    );
    observer.observe(node);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [active, href, reader, isWeb]);
  if (isWeb) {
    if (!address) return children;
    const url = new URL(address);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    const bare = href === label || !label;
    return (
      <WebLinkMenu address={address} host={host}>
        {local ? <span className={styles.dot} /> : <Globe aria-hidden />}
        <bdi className={styles.name}>{label || address}</bdi>
        {!bare && <bdi className={styles.domain}>{url.host}</bdi>}
        <ArrowUpRight className={styles.small} aria-hidden />
      </WebLinkMenu>
    );
  }

  async function open() {
    if (!owner) {
      fail(project ? "请先重新授权此项目" : "请先在工具区关联本机项目");
      return;
    }
    if (blocked || !active || busy) return;
    const target = element.current;
    if (!target) return;
    setBusy(true);
    fail("");
    try {
      const file = await bridge.chatLink({
        op: "open",
        projectId: owner,
        href,
      });
      if (target !== element.current || !target.getClientRects().length) return;
      const { path, line, column } = file;
      if (reader)
        receive({
          ...file,
          image: undefined,
          thumbnail: info?.thumbnail,
          pages: info?.pages,
        });
      if (file.kind === "image" && file.image) show({ src: file.image, path });
      else if (file.kind === "folder") onPreview({ kind: "folder", path });
      else if (file.kind === "code" || file.inline)
        onPreview({
          kind: "file",
          path,
          ...(line && { line }),
          ...(column && { column }),
        });
    } catch (e) {
      if (target === element.current) {
        const message =
          e instanceof Error ? e.message.replace(/^Error: /, "") : "";
        fail(
          message === "已取消启动"
            ? ""
            : /^[\p{Script=Han}][^/\\\p{Cc}]{0,95}$/u.test(message)
              ? message
              : "无法打开，请核对当前项目和文件",
        );
      }
    } finally {
      if (target === element.current) setBusy(false);
    }
  }

  const explicit = source === "link" || source === "image";
  const compact = !!info && !link.standalone;
  let title = href;
  if (info) {
    title = [info.path, info.line, info.column].filter(Boolean).join(":");
    if (compact) {
      if (info.pages) title += " · " + info.pages + " 页";
      if (info.bytes !== undefined)
        title += " · " + formatBytesOneDecimal(info.bytes);
      if (info.kind === "app")
        title += /\.command$/i.test(info.path) ? " · 运行脚本" : " · 启动";
    }
  }
  return (
    <span ref={element} className={styles.anchor}>
      {info || explicit ? (
        <button
          type="button"
          className={styles.quick}
          data-chat-link={info?.kind ?? "local"}
          data-inline-file={compact ? "true" : undefined}
          aria-busy={busy}
          title={title}
          onClick={open}
          disabled={blocked || !active || busy}
        >
          {info ? (
            <LocalLabel link={link} info={info} compact={compact} />
          ) : (
            children || label
          )}
        </button>
      ) : (
        children
      )}
      {error && (
        <span role="status" className={styles.error}>
          {error}
        </span>
      )}
    </span>
  );
}
