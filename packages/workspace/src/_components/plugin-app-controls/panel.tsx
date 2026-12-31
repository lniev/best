import { useLayoutEffect, useRef } from "react";
import { Button } from "@best/ui/button";
import { FeedbackState } from "../feedback";
import type { AppTool } from "../../plugin-app-host";
import type { ControlActions, Screen } from "./controller";
import { AppForm } from "./form";
import styles from "./controls.module.css";

function Origin({ tool }: { tool: AppTool }) {
  return (
    <div className={styles.origin}>
      <div>
        <bdi>{tool.service}</bdi>
        <span>{tool.hasCredential ? "已配置凭据" : "未配置凭据"}</span>
      </div>
      <bdi dir="ltr">{tool.origin}</bdi>
      <p>
        工具　<bdi>{tool.name}</bdi>
        {tool.link.ref !== tool.name && (
          <>
            {" "}
            · 工具标识 <bdi>{tool.link.ref}</bdi>
          </>
        )}
      </p>
    </div>
  );
}
const titles = {
  loading: "正在核对绑定…",
  options: "选择已绑定的工具",
  pending: "正在核验本次操作…",
  input: "填写查询参数",
  approval: "允许本次查询？",
  result: "本次查询结果",
};
export function AppReadPanel({
  screen,
  actions,
  initial,
}: {
  screen: Screen;
  actions: ControlActions;
  initial: boolean;
}) {
  const focus = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (initial) return;
    const target = focus.current;
    target?.focus({ preventScroll: true });
    target?.closest("section")?.scrollTo(0, 0);
  }, [initial]);
  const cancel = () => actions.cancel(screen);
  if (screen.kind === "closed")
    return (
      <FeedbackState className={styles.ended} tabIndex={-1}
        ref={el => { focus.current = el; }} compact tone={screen.uncertain ? "warning" : "info"}
        title="查询已结束。"
        description={<>{screen.uncertain && "请求可能已经发出，不会自动重试。"}如需再次查询，请重新加载应用并选择工具。</>}
      />
    );
  if (screen.kind === "idle")
    return (
      <div className={styles.idle}>
        <Button variant="outline"
          type="button"
          ref={(el) => {
            focus.current = el;
          }}
          onClick={(e) => void actions.query(screen, e.nativeEvent)}
        >
          查询工具
        </Button>
        <span role="status">{screen.notice ?? "查询结果仅在此处短暂显示"}</span>
      </div>
    );
  return (
    <section
      className={styles.panel}
      aria-label="Everon 只读查询"
      onMouseDownCapture={(event) => {
        // A second click can land on the next step's confirmation button.
        // Keep the heading focused until the user deliberately navigates.
        if (event.detail > 1 && event.target instanceof Element && event.target.closest("button"))
          event.preventDefault();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing && e.keyCode !== 229) {
          e.stopPropagation();
          e.preventDefault();
          cancel();
        }
      }}
    >
      <header>
        <h3
          tabIndex={-1}
          ref={(el) => {
            focus.current = el;
          }}
        >
          {titles[screen.kind]}
        </h3>
        <span>Everon · 只读</span>
      </header>
      {(screen.kind === "loading" || screen.kind === "pending") && (
        <FeedbackState tone="loading" compact
          title={screen.kind === "pending" && screen.action === "allow"
            ? "正在等待结果。停止等待无法撤回已经发出的调用。"
            : "请稍候。"}
          actions={<Button type="button" variant="outline" onClick={cancel}>停止等待</Button>}
        />
      )}
      {screen.kind === "options" && (
        <>
          {screen.tools.length === 0 ? (
            <FeedbackState tone="empty" compact title="还没有可用的绑定。" description="请在扩展中心的插件详情中绑定已启用的只读工具。" />
          ) : (
            <p>选择后填写参数，允许前不会调用工具。</p>
          )}
          {screen.tools.map((tool, index) => (
            <div className={styles.choice} key={index}>
              <Origin tool={tool} />
              <Button variant="outline"
                type="button"
                aria-label={
                  "选择 " +
                  tool.name +
                  " · " +
                  tool.service +
                  " · " +
                  tool.origin +
                  " · " +
                  tool.link.ref
                }
                onClick={(e) =>
                  void actions.select(screen, tool, e.nativeEvent)
                }
              >
                选择
              </Button>
            </div>
          ))}
          <div className={styles.actions}>
            <Button variant="outline" type="button" onClick={cancel}>
              取消
            </Button>
          </div>
        </>
      )}
      {"tool" in screen && <Origin tool={screen.tool} />}
      {screen.kind === "input" && (
        <AppForm
          fields={screen.fields}
          cancel={cancel}
          prepare={(args, event) => void actions.prepare(screen, args, event)}
        />
      )}
      {screen.kind === "approval" && (
        <>
          <p>
            以下参数将发送给上面的服务。只允许这一次，结果不会发给应用页面、聊天或模型。
          </p>
          <pre tabIndex={0} dir="ltr" aria-label="本次参数">
            {JSON.stringify(screen.args, null, 2)}
          </pre>
          <div className={styles.actions}>
            <Button variant="outline"
              type="button"
              onClick={(e) =>
                void actions.decide(screen, "deny", e.nativeEvent)
              }
            >
              拒绝
            </Button>
            <Button
              type="button"
              onClick={(e) =>
                void actions.decide(screen, "allow", e.nativeEvent)
              }
            >
              允许本次查询
            </Button>
          </div>
        </>
      )}
      {screen.kind === "result" && (
        <>
          <p>结果仅在这里短暂显示，关闭或授权失效后清除。</p>
          <pre tabIndex={0} dir="ltr" aria-label="只读结果">
            {JSON.stringify(screen.output, null, 2)}
          </pre>
          <div className={styles.actions}>
            <Button variant="outline" type="button" onClick={cancel}>
              关闭结果
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
