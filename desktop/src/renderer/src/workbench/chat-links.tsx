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
import { FileShortcut, WebLinkLabel } from "@best/workspace/quick-link";
import { ImageLightbox } from "@best/workspace/image-preview";
import type { Open } from "../review/review";
import { browserAddress } from "./sidebar-browser";
import { chatLinkPreviews } from "./chat-link-preview";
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
        <ImageLightbox name={photo.path} src={photo.src} onClose={() => setPhoto(undefined)} />
      )}
    </HostContext.Provider>
  );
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
    return (
      <WebLinkMenu address={address} host={host}>
        <WebLinkLabel address={address}>{label || address}</WebLinkLabel>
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
  return (
    <span ref={element} className={styles.anchor}>
      {info || explicit ? (
        <FileShortcut
          href={href} info={info} label={label} standalone={link.standalone}
          busy={busy} disabled={blocked || !active} onOpen={open}
        >
          {children}
        </FileShortcut>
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
