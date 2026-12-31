import { useEffect, useRef, useState } from "react";
import { Button, IconButton } from "@best/ui/button";
import { ManagementSearch } from "../../../_components/management";
import { Menu } from "@best/ui/menu";
import {
  ArrowLeft,
  ChevronDown,
  FolderOpen,
  PanelLeft,
  Plus,
  RefreshCw,
  Settings2,
  Sparkles,
  Upload,
  Cloud,
  FileText,
} from "lucide-react";
import styles from "./resource-header.module.css";

type Props = {
  compact: boolean;
  desktop: boolean;
  toggleSidebar(): void;
  close(): void;
  query: string;
  setQuery(value: string): void;
  showSearch: boolean;
  reload(): void;
  loading: boolean;
  native: boolean;
  ready: boolean;
  reveal(): void;
  onCreate(value: string): void;
};

export function ResourceHeader(props: Props) {
  const ref = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const opening = useRef<"pending" | "cancelled" | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    const dismiss = () => setOpen(false);
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") dismiss();
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target)) return;
      if (popupRef.current?.contains(target)) return;
      dismiss();
    };
    window.addEventListener("blur", dismiss);
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      window.removeEventListener("blur", dismiss);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [open]);

  const choose = (value: string) => {
    setOpen(false);
    // Restore to a stable trigger before the selected dialog records its return focus.
    triggerRef.current?.focus({ preventScroll: true });
    props.onCreate(value);
  };

  return (
    <header
      ref={ref}
      className={styles.topbar}
      data-desktop={props.desktop || undefined}
      onKeyDownCapture={(event) => {
        // Escape can arrive before Base UI has transferred focus to its popup.
        if (
          (!open && opening.current !== "pending") ||
          event.key !== "Escape" ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229
        )
          return;
        if (!open) opening.current = "cancelled";
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }}
    >
      <div className={styles.leading}>
        <IconButton
          type="button"
          title="返回聊天"
          aria-label="返回聊天"
          onClick={props.close}
        >
          <ArrowLeft aria-hidden />
        </IconButton>
        {props.compact && (
          <IconButton
            type="button"
            title="切换侧边栏"
            aria-label="切换侧边栏"
            onClick={props.toggleSidebar}
          >
            <PanelLeft aria-hidden />
          </IconButton>
        )}
        <h1 className={styles.title}>资料空间</h1>
      </div>
      {props.showSearch && (
        <ManagementSearch
          className={styles.search}
          label="搜索资料"
          placeholder="搜索名称或路径"
          value={props.query}
          onChange={props.setQuery}
        />
      )}
      <div className={styles.actions}>
        <IconButton
          type="button"
          title="刷新"
          aria-label="刷新"
          loading={props.loading}
          onClick={props.reload}
        >
          <RefreshCw aria-hidden />
        </IconButton>
        {props.native && (
          <IconButton
            type="button"
            title="打开本机资料目录"
            aria-label="打开本机资料目录"
            onClick={props.reveal}
            disabled={!props.ready}
          >
            <FolderOpen aria-hidden />
          </IconButton>
        )}
        <Menu.Root
          open={open}
          onOpenChange={(next, event) => {
            if (next && opening.current === "cancelled") event.cancel();
            else setOpen(next);
            opening.current = undefined;
          }}
          modal={false}
        >
          <Menu.Trigger
            ref={triggerRef}
            onPointerDownCapture={(event) => {
              if (!open && event.button === 0) opening.current = "pending";
            }}
            render={
              <Button
                type="button"
                className={styles.create}
                aria-label="新建"
                title="新建"
              />
            }
            disabled={!props.ready}
          >
            <Plus aria-hidden />
            <span>新建</span>
            <ChevronDown className={styles.caret} aria-hidden />
          </Menu.Trigger>
          <Menu.Content
            ref={popupRef}
            aria-label="新建资料"
            container={ref}
            positioner={{ align: "end", className: styles.positioner }}
            finalFocus={() => !document.querySelector("dialog[open]")}
          >
            <Menu.Item onClick={() => choose("page")}>
              <FileText aria-hidden />
              页面
            </Menu.Item>
            <Menu.Item onClick={() => choose("space")}>
              <FolderOpen aria-hidden />
              分组
            </Menu.Item>
            <Menu.Item onClick={() => choose("rule")}>
              <Sparkles aria-hidden />
              智能分类
            </Menu.Item>
            <Menu.Separator />
            <Menu.Item onClick={() => choose("import")}>
              {props.native ? <Upload aria-hidden /> : <Cloud aria-hidden />}
              {props.native ? "导入本机副本" : "上传到云端"}
            </Menu.Item>
            <Menu.Item onClick={() => choose("library")}>
              <Settings2 aria-hidden />
              管理云端文件
            </Menu.Item>
          </Menu.Content>
        </Menu.Root>
      </div>
    </header>
  );
}
