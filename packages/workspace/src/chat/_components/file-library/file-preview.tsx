import { lazy, Suspense, useId } from "react";
import { IconButton, Button } from "@best/ui/button";
import type { CloudAttachment } from "@best/contracts";
import { ArrowLeft, FileText, X } from "lucide-react";
import { sourceKind } from "../../../_components/tools/source-kind";
import { ImagePreview } from "../image-preview";
import { formatBytes, kindLabel, type FileSummary } from "./api";
import styles from "./file-library.module.css";

const SourceView = lazy(() => import("../../../_components/tools/source-view"));

type Props = {
  file: FileSummary;
  attachment?: CloudAttachment;
  loading: boolean;
  failed: boolean;
  closeOnly?: boolean;
  embedded?: boolean;
  disabled?: boolean;
  onBack(): void;
  onRetry(): void;
};

export function FilePreview({
  file, attachment, loading, failed, closeOnly = false, embedded = false,
  disabled = false, onBack, onRetry,
}: Props) {
  const headingId = useId();
  return (
    <section
      className={styles.pane}
      data-embedded={embedded || undefined}
      aria-labelledby={embedded ? undefined : headingId}
      aria-label={embedded ? file.name : undefined}
      onKeyDown={event => {
        if (embedded || disabled || event.key !== "Escape" || event.defaultPrevented ||
            event.nativeEvent.isComposing || event.keyCode === 229 || !(event.target instanceof Element) ||
            event.target.closest("dialog") !== event.currentTarget.closest("dialog")) return;
        event.preventDefault();
        event.stopPropagation();
        onBack();
      }}
    >
      {!embedded && (
        <header className={styles.paneHeader}>
          <IconButton
            type="button"
            onClick={onBack}
            aria-label={closeOnly ? "关闭预览" : "返回文件列表"}
            title={closeOnly ? "关闭预览" : "返回文件列表"}
            autoFocus
            disabled={disabled}
          >
            {closeOnly ? <X aria-hidden /> : <ArrowLeft aria-hidden />}
          </IconButton>
          <div className={styles.paneTitle}>
            <h3 id={headingId} title={file.name}><bdi>{file.name}</bdi></h3>
            <small>{kindLabel(file.kind)} · {formatBytes(file.sizeBytes)}</small>
          </div>
        </header>
      )}
      <div className={styles.paneBody}>
        {loading ? (
          <p className={styles.status} role="status">正在读取预览…</p>
        ) : failed || !attachment ? (
          <div className={styles.status} role="alert">
            <FileText aria-hidden />
            <p>文件已删除或暂时不可用。</p>
            <Button type="button" variant="outline" disabled={disabled} onClick={onRetry}>重试</Button>
          </div>
        ) : attachment.kind === "image" ? (
          <ImagePreview src={attachment.data} name={file.name} onRetry={onRetry} />
        ) : sourceKind(file.name) ? (
          <Suspense fallback={<pre className={styles.text}>{attachment.text}</pre>}>
            <SourceView key={file.id} name={file.name} text={attachment.text} />
          </Suspense>
        ) : (
          <pre className={styles.text}>{attachment.text}</pre>
        )}
      </div>
    </section>
  );
}
