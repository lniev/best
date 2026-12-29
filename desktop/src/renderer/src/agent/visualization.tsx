import { useLayoutEffect, useRef, useState } from "react";
import { visualizationOrigin } from "../../../shared/visualizations";
import styles from "./panel.module.css";

export function Preview({ taskId, index, name }: { taskId: string; index: number; name: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(280);
  useLayoutEffect(() => {
    // The sandbox has an opaque origin. Only accept bounded sizing messages
    // from this particular frame, never commands, URLs or DOM content.
    function receive(event: MessageEvent) {
      if (!frame.current || event.source !== frame.current.contentWindow || event.origin !== "null") return;
      if (event.data?.type !== "best-preview-height") return;
      const next = event.data.height;
      if (Number.isFinite(next)) setHeight(Math.min(800, Math.max(30, Math.ceil(next))));
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);
  return (
    <iframe
      ref={frame}
      title={"交互预览 · " + name}
      className={styles.visualization}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      loading="lazy"
      height={height}
      src={visualizationOrigin + "/" + taskId + "/" + index}
    />
  );
}
