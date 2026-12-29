import { useEffect, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import {
  ArrowLeft,
  ChevronDown,
  FolderOpen,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Sparkles,
  Upload,
  Cloud,
  FileText,
  X,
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
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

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
    props.onCreate(value);
  };

  return (
    <header
      ref={ref}
      className={styles.topbar}
      data-desktop={props.desktop || undefined}
    >
      <div className={styles.leading}>
        <button
          type="button"
          className={styles.iconButton}
          title="返回聊天"
          aria-label="返回聊天"
          onClick={props.close}
        >
          <ArrowLeft size={16} />
        </button>
        {props.compact && (
          <button
            type="button"
            className={styles.iconButton}
            title="切换侧边栏"
            aria-label="切换侧边栏"
            onClick={props.toggleSidebar}
          >
            <PanelLeft size={16} />
          </button>
        )}
        <h2 className={styles.title}>资料空间</h2>
      </div>
      {props.showSearch && (
        <div className={styles.search}>
          <Search size={14} className={styles.searchIcon} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            aria-label="搜索"
            value={props.query}
            onChange={(e) => props.setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                props.setQuery("");
              }
            }}
            placeholder="搜索名称或路径"
          />
          {props.query && (
            <button
              type="button"
              className={styles.clear}
              title="清空搜索"
              aria-label="清空搜索"
              onClick={() => {
                props.setQuery("");
                inputRef.current?.focus();
              }}
            >
              <X size={14} />
            </button>
          )}
        </div>
      )}
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.iconButton}
          title="刷新"
          aria-label="刷新"
          onClick={props.reload}
          disabled={props.loading}
          data-spinning={props.loading || undefined}
        >
          <RefreshCw size={16} />
        </button>
        {props.native && (
          <button
            type="button"
            className={styles.iconButton}
            title="打开本机资料目录"
            aria-label="打开本机资料目录"
            onClick={props.reveal}
            disabled={!props.ready}
          >
            <FolderOpen size={16} />
          </button>
        )}
        <Menu.Root open={open} onOpenChange={setOpen} modal={false}>
          <Menu.Trigger
            ref={triggerRef}
            className={styles.create}
            disabled={!props.ready}
            aria-label="新建"
          >
            <Plus size={16} />
            <span className={styles.createLabel}>新建</span>
            <ChevronDown size={14} className={styles.caret} />
          </Menu.Trigger>
          <Menu.Portal container={ref}>
            <Menu.Positioner
              className={styles.positioner}
              side="bottom"
              align="end"
              sideOffset={6}
              collisionPadding={8}
            >
              <Menu.Popup ref={popupRef} className={styles.popup}>
                <Menu.Item className={styles.item} onClick={() => choose("page")}>
                  <FileText size={15} aria-hidden="true" />
                  页面
                </Menu.Item>
                <Menu.Item className={styles.item} onClick={() => choose("space")}>
                  <FolderOpen size={15} aria-hidden="true" />
                  分组
                </Menu.Item>
                <Menu.Item className={styles.item} onClick={() => choose("rule")}>
                  <Sparkles size={15} aria-hidden="true" />
                  智能分类
                </Menu.Item>
                <Menu.Separator className={styles.separator} />
                <Menu.Item
                  className={styles.item}
                  onClick={() => choose("import")}
                >
                  {props.native ? (
                    <Upload size={15} aria-hidden="true" />
                  ) : (
                    <Cloud size={15} aria-hidden="true" />
                  )}
                  {props.native ? "导入本机副本" : "上传到云端"}
                </Menu.Item>
                <Menu.Item
                  className={styles.item}
                  onClick={() => choose("library")}
                >
                  <Settings2 size={15} aria-hidden="true" />
                  管理云端文件
                </Menu.Item>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </div>
    </header>
  );
}
