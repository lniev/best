import { useEffect, useRef, useState } from "react";
import { FolderOpen, FolderPen, RotateCcw } from "lucide-react";
import { nativeBridge } from "../../chat/_components/resource-space/native";
import type { ResourceReply } from "@best/contracts";
import styles from "./settings.module.css";

type LocationReply = Extract<ResourceReply, { op: "location" }>;
type FolderState = { root: string; defaultRoot: string };
type Feedback = { kind: "progress" | "error" | "success"; text: string };

const isLocation = (r: ResourceReply): r is LocationReply =>
  r.op === "location";

function parseLocation(reply: LocationReply): FolderState | null {
  if (typeof reply.root !== "string" || typeof reply.defaultRoot !== "string")
    return null;
  const root = reply.root.trim();
  const defaultRoot = reply.defaultRoot.trim();
  return root && defaultRoot ? { root, defaultRoot } : null;
}

export function ResourceFolder({ userId }: { userId: string }) {
  const [bridge] = useState(() => nativeBridge());
  const [folder, setFolder] = useState<FolderState | null>(null);
  const [loading, setLoading] = useState(() => Boolean(nativeBridge()));
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const aliveRef = useRef(true);
  const busyRef = useRef(false);
  const folderRef = useRef<FolderState | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    busyRef.current = false;

    const uid = Number(userId);
    if (!bridge || !Number.isFinite(uid)) {
      return () => {
        aliveRef.current = false;
      };
    }

    let cancelled = false;
    void (async () => {
      try {
        const reply = await bridge.request(uid, { op: "location" });
        if (cancelled || !aliveRef.current) return;
        const next = isLocation(reply) ? parseLocation(reply) : null;
        if (!next) {
          setFeedback({
            kind: "error",
            text: "读取资料目录失败，请稍后重试。",
          });
          return;
        }
        setFolder(next);
        folderRef.current = next;
      } catch (err) {
        if (cancelled || !aliveRef.current) return;
        setFeedback({
          kind: "error",
          text:
            err instanceof Error && err.message
              ? err.message
              : "读取资料目录失败，请稍后重试。",
        });
      } finally {
        if (!cancelled && aliveRef.current) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      aliveRef.current = false;
    };
  }, [bridge, userId]);

  const run = (op: "chooseFolder" | "resetFolder" | "reveal") => {
    if (!bridge || busyRef.current) return;
    const uid = Number(userId);
    if (!Number.isFinite(uid)) {
      setFeedback({ kind: "error", text: "用户标识无效，无法操作资料目录。" });
      return;
    }
    const before = folderRef.current;
    busyRef.current = true;
    setBusy(true);
    setFeedback({
      kind: "progress",
      text:
        op === "chooseFolder"
          ? "正在切换资料目录并校验资料与索引…"
          : op === "resetFolder"
            ? "正在恢复默认资料目录并校验资料与索引…"
            : "正在打开资料目录…",
    });

    let request: Promise<ResourceReply>;
    try {
      request = bridge.request(uid, { op });
    } catch {
      busyRef.current = false;
      setBusy(false);
      setFeedback({ kind: "error", text: "操作失败，请稍后重试。" });
      return;
    }

    void request
      .then((reply) => {
        if (!aliveRef.current) return;
        if (op === "reveal") {
          setFeedback({ kind: "success", text: "已打开资料目录。" });
          return;
        }
        const next = isLocation(reply) ? parseLocation(reply) : null;
        if (!next) {
          setFeedback({
            kind: "error",
            text: "返回的资料目录信息无效，请稍后重试。",
          });
          return;
        }
        setFolder(next);
        folderRef.current = next;
        if (before && before.root === next.root) {
          setFeedback({ kind: "success", text: "资料目录未发生变化。" });
          return;
        }
        setFeedback({
          kind: "success",
          text:
            op === "resetFolder"
              ? "已恢复默认资料目录，资料与索引已校验。"
              : "资料目录已更新，资料与索引已校验。",
        });
      })
      .catch((err: unknown) => {
        if (aliveRef.current)
          setFeedback({
            kind: "error",
            text:
              err instanceof Error && err.message
                ? err.message
                : "操作失败，请稍后重试。",
          });
      })
      .finally(() => {
        busyRef.current = false;
        if (aliveRef.current) setBusy(false);
      });
  };

  const custom = !!folder && folder.root !== folder.defaultRoot;
  const disabled = busy || loading || !bridge;
  const pathText = folder?.root ?? "";

  return (
    <section
      className={styles.resourceFolder}
      aria-labelledby="resource-folder-title"
    >
      <div className={styles.resourceFolderHead}>
        <h2 id="resource-folder-title">资料目录</h2>
        <span
          className={`${styles.resourceFolderStatus} ${custom ? styles.resourceFolderStatusCustom : ""}`}
        >
          {loading ? "读取中" : custom ? "自定义" : "默认"}
        </span>
      </div>
      {!bridge ? (
        <p className={styles.resourceFolderNote}>资料目录暂不可用</p>
      ) : (
        <p
          className={`${styles.resourceFolderPath} ${pathText ? "" : styles.resourceFolderPathEmpty}`}
          title={pathText || undefined}
        >
          {pathText || (loading ? "正在读取…" : "尚未设置")}
        </p>
      )}
      <p className={styles.resourceFolderNote}>
        选择专用空文件夹。切换时会复制并校验资料和索引，原目录保留作备份。
      </p>
      <div className={styles.resourceFolderActions}>
        <button
          type="button"
          className={styles.resourceFolderBtn}
          onClick={() => run("chooseFolder")}
          disabled={disabled}
        >
          <span className={styles.resourceFolderBtnIcon} aria-hidden="true">
            <FolderPen size={15} />
          </span>
          更改目录
        </button>
        {custom && (
          <button
            type="button"
            className={styles.resourceFolderBtn}
            onClick={() => run("resetFolder")}
            disabled={disabled}
          >
            <span className={styles.resourceFolderBtnIcon} aria-hidden="true">
              <RotateCcw size={15} />
            </span>
            恢复默认
          </button>
        )}
        <button
          type="button"
          className={styles.resourceFolderBtn}
          onClick={() => run("reveal")}
          disabled={disabled || !pathText}
        >
          <span className={styles.resourceFolderBtnIcon} aria-hidden="true">
            <FolderOpen size={15} />
          </span>
          打开目录
        </button>
      </div>
      {feedback && (
        <p
          className={`${styles.resourceFolderMsg} ${feedback.kind === "error" ? styles.resourceFolderErr : feedback.kind === "success" ? styles.resourceFolderOk : ""}`}
          role={feedback.kind === "error" ? "alert" : "status"}
          aria-live={feedback.kind === "error" ? "assertive" : "polite"}
        >
          {feedback.text}
        </p>
      )}
    </section>
  );
}
