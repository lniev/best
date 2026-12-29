import type { CloudAttachment } from "@best/contracts";
import { ArrowLeft, FileText, X } from "lucide-react";
import styles from "./file-library.module.css";
import type { FileSummary } from "./api";

type Props = {
  file: FileSummary;
  attachment?: CloudAttachment;
  loading: boolean;
  failed: boolean;
  closeOnly?: boolean;
  onBack(): void;
  onRetry(): void;
};

export function FilePreview({
  file,
  attachment,
  loading,
  failed,
  closeOnly = false,
  onBack,
  onRetry,
}: Props) {
  const headingId = `file-preview-${file.id}`;
  return (
    <section className={styles.pane} aria-labelledby={headingId}>
      <header className={styles.paneHeader}>
        {!closeOnly && (
          <button
            type="button"
            className={styles.iconButton}
            onClick={onBack}
            aria-label="返回文件列表"
          >
            <ArrowLeft aria-hidden="true" />
          </button>
        )}
        <div className={styles.paneTitle}>
          <h3 id={headingId}>{file.name}</h3>
          <small>{file.kind === "image" ? "图片" : "文本"}</small>
        </div>
        {closeOnly && (
          <button
            type="button"
            className={styles.iconButton}
            onClick={onBack}
            aria-label="关闭预览"
          >
            <X aria-hidden="true" />
          </button>
        )}
      </header>
      <div className={styles.paneBody}>
        {loading ? (
          <div className={styles.status} role="status">
            <span className={styles.spinner} aria-hidden="true" />
            正在读取预览…
          </div>
        ) : failed || !attachment ? (
          <div className={styles.status} role="alert">
            <FileText aria-hidden="true" />
            <p>文件已删除或暂时不可用。</p>
            <button
              type="button"
              className={styles.secondary}
              onClick={onRetry}
            >
              重试
            </button>
          </div>
        ) : attachment.kind === "image" ? (
          <div className={styles.imageWrap}>
            <img src={attachment.data} alt={file.name} />
          </div>
        ) : (
          <pre className={styles.text}>{attachment.text}</pre>
        )}
      </div>
    </section>
  );
}
