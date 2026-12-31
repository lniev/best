"use client";

import { useRef, type KeyboardEvent, type Ref } from "react";
import { ArrowLeft, ArrowRight, MoreHorizontal, RotateCw, Search, Shield, Square, Star, X } from "lucide-react";
import { IconButton } from "@best/ui/button";
import { InputGroup, InputGroupInput } from "@best/ui/input-group";
import { ToolToolbar } from "../tool-panel";
import styles from "./browser.module.css";

type Density = "compact" | "inherit";

export type BrowserToolbarProps = {
  value: string;
  onChange(value: string): void;
  onSubmit(value: string): void;
  canGoBack?: boolean;
  canGoForward?: boolean;
  canReload?: boolean;
  onBack(): void;
  onForward(): void;
  onReload(): void;
  loading?: boolean;
  onStop?(): void;
  canBookmark?: boolean;
  bookmarked?: boolean;
  onBookmark?(): void;
  moreOpen?: boolean;
  onMore?(): void;
  privateMode?: boolean;
  detached?: boolean;
  density?: Density;
  host?: string;
  addressTitle?: string;
  addressRef?: Ref<HTMLInputElement>;
  moreRef?: Ref<HTMLButtonElement>;
  pageId?: string;
  suggestionsId?: string;
  activeSuggestion?: string;
  onAddressKeyDown?(event: KeyboardEvent<HTMLInputElement>): void;
  onAddressFocus?(): void;
  onAddressBlur?(): void;
};

// Input and controls only. The host validates addresses, handles navigation,
// and owns both the native web view and any suggestion or menu surfaces.
export function BrowserToolbar({
  value, onChange, onSubmit, canGoBack, canGoForward, canReload = !!value, onBack, onForward,
  onReload, loading, onStop, canBookmark = !!value, bookmarked, onBookmark,
  moreOpen, onMore, privateMode, detached, density, host, addressTitle,
  addressRef, moreRef, pageId, suggestionsId, activeSuggestion, onAddressKeyDown,
  onAddressFocus, onAddressBlur,
}: BrowserToolbarProps) {
  const composing = useRef(false);
  const refresh = loading ? "停止加载" : "刷新网页";
  const bookmark = bookmarked ? "取消收藏" : "收藏当前页";
  return (
    <ToolToolbar
      density={density}
      className={styles.toolbar}
      data-private={privateMode || undefined}
      data-detached={detached || undefined}
    >
      <form
        className={styles.navigation}
        aria-label="浏览器导航"
        onSubmit={event => {
          event.preventDefault();
          if (!composing.current) onSubmit(value);
        }}
      >
        <IconButton type="button" aria-label="后退" title="后退" disabled={!canGoBack} onClick={onBack}>
          <ArrowLeft aria-hidden />
        </IconButton>
        <IconButton type="button" aria-label="前进" title="前进" disabled={!canGoForward} onClick={onForward}>
          <ArrowRight aria-hidden />
        </IconButton>
        <IconButton type="button" aria-label={refresh} title={refresh}
          disabled={loading ? !onStop : !canReload} onClick={loading ? onStop : onReload}>
          {loading ? <Square aria-hidden /> : <RotateCw aria-hidden />}
        </IconButton>
        <InputGroup className={styles.address} title={addressTitle}>
          {privateMode && <Shield aria-hidden />}
          <InputGroupInput
            ref={addressRef}
            id={pageId ? pageId + "-address" : undefined}
            aria-label="浏览器地址"
            placeholder={privateMode ? "无痕浏览：输入网址或搜索" : "输入网址或搜索关键词"}
            dir="ltr"
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="none"
            inputMode="text"
            enterKeyHint="go"
            role={pageId ? "combobox" : undefined}
            aria-expanded={pageId ? !!activeSuggestion : undefined}
            aria-autocomplete={pageId ? "list" : undefined}
            aria-controls={activeSuggestion ? suggestionsId : undefined}
            aria-activedescendant={activeSuggestion}
            value={value}
            onFocus={event => {
              event.currentTarget.select();
              onAddressFocus?.();
            }}
            onBlur={() => {
              composing.current = false;
              onAddressBlur?.();
            }}
            onChange={event => onChange(event.currentTarget.value)}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onKeyDown={event => {
              if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter" && event.repeat) {
                event.preventDefault();
                return;
              }
              onAddressKeyDown?.(event);
            }}
          />
          {host && <bdi aria-hidden dir="ltr">{host}</bdi>}
        </InputGroup>
        {!privateMode && onBookmark && (
          <IconButton type="button" aria-label={bookmark} title={bookmark}
            aria-pressed={!!bookmarked} disabled={!canBookmark} onClick={onBookmark}>
            <Star aria-hidden fill={bookmarked ? "currentColor" : "none"} />
          </IconButton>
        )}
        {onMore && (
          <IconButton ref={moreRef} data-more-trigger={pageId} type="button"
            aria-label="更多" title="更多" aria-haspopup="menu"
            aria-expanded={!!moreOpen} onClick={onMore}>
            <MoreHorizontal aria-hidden />
          </IconButton>
        )}
      </form>
    </ToolToolbar>
  );
}

export function BrowserFindBar({
  value, onChange, onFind, onClose, inputRef, index = 0, total = 0, density,
}: {
  value: string;
  onChange(value: string): void;
  onFind(forward: boolean): void;
  onClose(): void;
  inputRef?: Ref<HTMLInputElement>;
  index?: number;
  total?: number;
  density?: Density;
}) {
  return (
    <ToolToolbar density={density} className={styles.toolbar} role="search" aria-label="页内查找">
      <InputGroup className={styles.find}>
        <Search aria-hidden />
        <InputGroupInput ref={inputRef} aria-label="页内查找" placeholder="页内查找"
          value={value} autoComplete="off" spellCheck={false}
          onChange={event => onChange(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter" || event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              if (event.key === "Escape") onClose();
              else onFind(!event.shiftKey);
            }
          }}
        />
        <span role="status" className={styles.count}>{value && `${index}/${total}`}</span>
      </InputGroup>
      <IconButton type="button" aria-label="上一个" title="上一个" onClick={() => onFind(false)}>
        <ArrowLeft aria-hidden />
      </IconButton>
      <IconButton type="button" aria-label="下一个" title="下一个" onClick={() => onFind(true)}>
        <ArrowRight aria-hidden />
      </IconButton>
      <IconButton type="button" aria-label="关闭查找" title="关闭查找" onClick={onClose}>
        <X aria-hidden />
      </IconButton>
    </ToolToolbar>
  );
}
