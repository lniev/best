import {
  ArrowLeft,
  Expand,
  Shrink,
  ExternalLink,
  RefreshCw,
} from "lucide-react";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import type {
  ActivePlugin,
  createPluginView,
} from "../../_hooks/use-workspace-plugin-view";
import { canOpenExternal } from "../../_hooks/use-workspace-plugin-view";
import type { PluginHostStatus } from "../../_lib/plugin-host";
import styles from "./plugins.module.css";

const messages: Record<PluginHostStatus, string> = {
  loading: "正在核验应用并准备显示…",
  displayed: "看不到页面？可尝试独立打开。",
  unsupported: "当前环境无法内嵌此应用。",
  denied: "网站拒绝了内嵌显示。",
  timeout: "等待显示超时，请重试或独立打开。",
  blocked: "网址未通过安全检查，已阻止打开。",
  failed: "无法安全显示此应用，请稍后重试。",
  expired: "应用状态已变化或暂时无法核验，页面已关闭。请核对后重新打开。",
};

const packageMessages: Record<PluginHostStatus, string> = {
  loading: "正在核验静态包并启动隔离页面…",
  displayed: "静态包运行中",
  unsupported: "当前环境不支持隔离运行静态包。",
  denied: "未获准运行此静态包。",
  timeout: "静态包加载超时，页面已关闭。请重试。",
  blocked: "静态包未通过安全检查，页面已关闭。",
  failed: "无法加载静态包，请检查连接或稍后重试。",
  expired: messages.expired,
};

const taskMessages: Record<PluginHostStatus, string> = {
  ...packageMessages,
  loading: "正在核对当前权限和应用页面…",
  displayed: "应用已打开，执行操作需另行授权。",
  unsupported: "当前环境无法使用后台任务，请检查本机支持或返回原标签页。",
  denied: "本次打开未获允许。",
  timeout: "应用加载超时，请核对任务列表后再打开。",
  blocked: "当前应用或页面未通过核验。",
  failed: "暂时无法打开应用，请稍后重试。",
};

export function PluginPanel({
  active,
  renderCaption,
  covered,
  taskOpen,
  view,
  obscured,
  full,
  toggle,
  back,
  retry,
  hasChat,
  available,
  checking,
}: {
  active: ActivePlugin;
  covered?: boolean;
  taskOpen?: boolean;
  renderCaption?: (content: ReactNode) => ReactNode;
  view: ReturnType<typeof createPluginView>;
  obscured: boolean;
  full: boolean;
  toggle(): void;
  back(): void;
  retry(): void;
  hasChat: boolean;
  available: boolean;
  checking: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const returnButton = useRef<HTMLButtonElement>(null);
  const { item, status, external } = active;
  useLayoutEffect(() => {
    if (status === "loading" && viewport.current) {
      returnButton.current?.focus({ preventScroll: true });
      void view.mount(viewport.current);
    }
  }, [view, item, active.viewId, status]);
  const outside = "binding" in item && canOpenExternal(status);
  const FullIcon = full ? Shrink : Expand;
  const fullLabel = full ? "退出全屏" : "全屏";
  const actions = (
    <div className={styles.actions}>
      <button type="button" ref={returnButton} onClick={back}>
        <ArrowLeft />
        {hasChat ? "返回聊天" : "返回插件"}
      </button>
      <h2>
        <bdi>{item.name}</bdi>
      </h2>
      {available && !checking && status !== "loading" && (
        <button
          type="button"
          disabled={taskOpen}
          onClick={retry}
          title="重新加载"
          aria-label="重新加载应用"
        >
          <RefreshCw />
        </button>
      )}
      <button
        type="button"
        disabled={taskOpen}
        onClick={toggle}
        aria-label={fullLabel}
        title={fullLabel}
      >
        <FullIcon />
      </button>
    </div>
  );
  const details = (
    <>
      {"binding" in item ? (
        <bdi title={item.binding.url} className={styles.origin}>
          {item.binding.origin}
        </bdi>
      ) : (
        <bdi className={styles.origin}>
          {item.packageVersion} · {active.viewId}
        </bdi>
      )}
      <div className={styles.status}>
        <span role="status">
          {checking
            ? "正在核对原会话…"
            : ("binding" in item
                ? messages
                : active.intent
                  ? taskMessages
                  : packageMessages)[status]}
        </span>
        {outside && (
          <button
            type="button"
            data-plugin-external=""
            disabled={external === "pending"}
            onClick={() => void view.external()}
          >
            <ExternalLink />
            {external === "pending" ? "核验中…" : "独立打开"}
          </button>
        )}
      </div>
      {outside && (
        <p>独立打开后，Best 无法限制后续跳转、网站登录或关闭外部页面。</p>
      )}
      {external === "failed" && (
        <p role="alert">未能打开，请检查弹窗权限后再次点击。</p>
      )}
      {external === "sent" && <p role="status">已交给浏览器处理。</p>}
    </>
  );
  return (
    <main
      className={styles.panel}
      inert={covered}
      data-plugin-workspace=""
      data-full={full}
      aria-label="应用工作区"
    >
      <header
        data-plugin-toolbar=""
        data-caption={renderCaption ? "" : undefined}
        className={styles.tools}
      >
        {renderCaption ? renderCaption(actions) : actions}
        {renderCaption ? (
          <div className={styles.details}>{details}</div>
        ) : (
          details
        )}
      </header>
      {"source" in item &&
        item.enabled &&
        !item.removing &&
        item.sidebarView &&
        active.viewId === item.sidebarView &&
        (!active.intent || active.intent.kind === "sidebar") && (
          <div
            data-plugin-app-controls=""
            hidden={obscured || status !== "displayed"}
          />
        )}
      <div
        className={styles.viewport}
        ref={viewport}
        data-plugin-container=""
        data-plugin-task-viewport={active.intent ? "sidebar" : undefined}
        data-obscured={obscured}
        inert={obscured}
        style={{ visibility: obscured ? "hidden" : "visible" }}
      />
    </main>
  );
}

export function LeavePlugin({
  cancel,
  leave,
}: {
  cancel(): void;
  leave(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-label="离开应用"
      className={styles.drawer}
      onCancel={(event) => {
        event.preventDefault();
        cancel();
      }}
    >
      <h2>离开当前应用？</h2>
      <p>离开会关闭页面，未保存的编辑可能丢失。请先在应用中保存。</p>
      <div className={styles.actions}>
        <button type="button" onClick={cancel}>
          继续使用
        </button>
        <button type="button" onClick={leave}>
          放弃并离开
        </button>
      </div>
    </dialog>
  );
}
