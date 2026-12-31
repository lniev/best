/// <reference types="vite/client" />
import { useEffect, useRef, useState } from "react";
import { CircleAlert, ChevronRight, MousePointerSquareDashed, Send, X } from "lucide-react";
import type { SidebarBrowserState } from "@best/desktop-sdk";
import { Button, IconButton } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { Textarea } from "@best/ui/textarea";
import styles from "./browser-review.module.css";

export type ReviewDraft = {
  pageId: string;
  feedback: NonNullable<SidebarBrowserState["feedback"]>;
  prompt: string;
  expected: string;
  auto: boolean;
  includeImage: boolean;
};

export type ReviewProps = {
  onReview?: (draft: ReviewDraft) => Promise<boolean>;
  reviewImages?: boolean;
};

type Props = ReviewProps & {
  pageId: string;
  feedback: ReviewDraft["feedback"];
  onClose: () => void;
};

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** 内联修改要求面板：位于工具栏与网页之间，非弹层非 dialog。 */
export function BrowserReview({
  pageId,
  feedback,
  onClose,
  onReview,
  reviewImages,
}: Props) {
  const [prompt, setPrompt] = useState("");
  const [expected, setExpected] = useState("");
  const [auto, setAuto] = useState(false);
  const [includeImage, setIncludeImage] = useState(!!reviewImages);
  const [showStyles, setShowStyles] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const closeRef = useRef(onClose);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    area.current?.focus();
  }, []);

  const submit = () => {
    if (busyRef.current) return;
    if (!onReview) {
      setError("当前会话不可用，无法提交修改要求。");
      return;
    }
    if (!prompt.trim()) {
      setError("请填写修改要求。");
      area.current?.focus();
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError("");
    Promise.resolve(
      onReview({
        pageId,
        feedback,
        prompt: prompt.trim(),
        expected: expected.trim(),
        auto,
        includeImage: !!reviewImages && includeImage,
      }),
    ).then(
      (ok) => {
        if (!mounted.current) return;
        busyRef.current = false;
        setBusy(false);
        if (ok) closeRef.current();
        else setError("无法发送修改要求，请确认当前会话空闲后重试。");
      },
      (reason: unknown) => {
        if (!mounted.current) return;
        busyRef.current = false;
        setBusy(false);
        const message =
          reason instanceof Error && reason.message.trim()
            ? reason.message.trim()
            : "无法发送修改要求，请重试。";
        setError(message.slice(0, 300));
      },
    );
  };

  const requestClose = () => {
    if (busyRef.current) return;
    onClose();
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      requestClose();
      return;
    }
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      event.key === "Enter" &&
      !event.repeat
    ) {
      event.preventDefault();
      event.stopPropagation();
      submit();
    }
  };

  const image = feedback.image;
  const description = feedback.description.trim();
  const selector = feedback.selector.trim();
  const busyAttr = busy || undefined;

  return (
    <section
      className={styles.panel}
      role="region"
      aria-label="修改网页元素"
      aria-busy={busyAttr}
      data-browser-review=""
      data-density="compact"
      onKeyDown={onKeyDown}
    >
      <header className={styles.head}>
        <div className={styles.titles}>
          <strong>提出修改要求</strong>
          <span title={feedback.url}>{hostOf(feedback.url)}</span>
        </div>
        <IconButton
          type="button"
          aria-label="关闭修改面板"
          title="关闭（Esc）"
          disabled={busy}
          onClick={requestClose}
        >
          <X aria-hidden="true" />
        </IconButton>
      </header>

      <div className={styles.body}>
        <aside className={styles.preview} aria-label="选中的元素">
          <div className={styles.thumb} data-empty={!image || undefined}>
            {image ? (
              <img src={image} alt="选中的网页元素截图" draggable={false} />
            ) : (
              <MousePointerSquareDashed aria-hidden="true" />
            )}
          </div>
          <div className={styles.meta}>
            <code className={styles.selector} title={selector}>
              {selector || "未选择元素"}
            </code>
            {description ? (
              <p className={styles.description}>{description}</p>
            ) : (
              <p className={styles.muted}>已记录选中元素</p>
            )}
            <Button
              type="button"
              variant="ghost" size="sm" className={styles.fold}
              aria-expanded={showStyles}
              onClick={() => setShowStyles((value) => !value)}
            >
              <ChevronRight aria-hidden="true" data-open={showStyles || undefined} />
              元素概要
            </Button>
            {showStyles && (
              <div className={styles.styles}>
                <div>
                  <span>选择器</span>
                  <code>{selector || "—"}</code>
                </div>
                <div>
                  <span>描述与样式</span>
                  <pre>{description || "—"}</pre>
                </div>
              </div>
            )}
          </div>
        </aside>

        <div className={styles.form}>
          <label className={styles.field}>
            <span>修改要求</span>
            <Textarea
              ref={area}
              value={prompt}
              rows={3}
              maxLength={4000}
              placeholder="描述希望如何修改选中的元素，例如：按钮改为品牌色并调整圆角"
              onChange={(event) => {
                setPrompt(event.currentTarget.value);
                if (error) setError("");
              }}
            />
          </label>
          <label className={styles.field}>
            <span>
              预期文字 <em>可选</em>
            </span>
            <Input
              type="text"
              value={expected}
              maxLength={300}
              placeholder="例如：创建项目"
              onChange={(event) => setExpected(event.currentTarget.value)}
            />
          </label>
          <div className={styles.checks}>
            <label className={styles.check} data-disabled={!reviewImages || undefined}>
              <input
                type="checkbox"
                checked={!!reviewImages && includeImage}
                disabled={!reviewImages}
                onChange={(event) => setIncludeImage(event.currentTarget.checked)}
              />
              <span>附上截图</span>
            </label>
            <label className={styles.check}>
              <input
                type="checkbox"
                checked={auto}
                onChange={(event) => setAuto(event.currentTarget.checked)}
              />
              <span>自动验证</span>
            </label>
          </div>
          <p className={styles.note}>
            {reviewImages
              ? "附上截图仅在你勾选时发送所选元素的局部截图。"
              : "当前模型只接收文字与样式。"}
            {" 自动验证会按所选元素的文字进行匹配，并对比样式。"}
            {auto && " 自动验证会把前后局部截图保存到项目并显示在聊天。"}
          </p>
        </div>
      </div>
      {error && (
        <p className={styles.error} role="alert">
          <CircleAlert aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}
      <div className={styles.actions}>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={requestClose}
        >
          取消
        </Button>
        <Button
          type="button"
          loading={busy}
          aria-keyshortcuts="Meta+Enter Control+Enter"
          disabled={!prompt.trim()}
          onClick={submit}
        >
          {busy ? (
            "提交中…"
          ) : (
            <>
              <Send aria-hidden="true" />
              提交修改
              <kbd>⌘↵</kbd>
            </>
          )}
        </Button>
      </div>
    </section>
  );
}
