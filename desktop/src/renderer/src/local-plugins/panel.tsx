import { useState } from "react";
import { Button } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { FeedbackState } from "@best/workspace/feedback";
import type { LocalIssue, LocalWebState } from "../../../shared/local-plugins";
import { DocumentDiffView } from "../document-diff/view";
import {
  isReader,
  webAction,
  newOrder,
  progressing,
  type Action,
  type Catalog,
  type PanelState,
} from "./client";

const issues: Record<LocalIssue, string> = {
  native: "此版本未接入受信的本机服务，暂时无法管理本机应用或对比文档。",
  offline: "尚未确认当前登录，请登录后重新打开。",
  platform: "本机服务仅支持搭载 Apple 芯片的 Mac。",
  storage: "本机存储暂不可用，请检查是否在其他窗口使用。",
  issuer: "无法验证应用来源或签名。",
  picker: "安全文件选择器不可用。",
  launcher: "无法安全启动本机程序。",
  save: "缺少安全保存所需的原件保护或文件权限，当前只能查看。",
  blocked: "本机资源清理尚未确认，已暂停操作。",
  denied: "操作未获许可或未能完成，请核对当前状态。",
  busy: "此应用仍有任务或查看窗口正在使用。",
  stale: "本机连接或目录已变化，请重新打开。",
  cancelled: "已取消操作。",
};

const labels: Record<string, string> = {
  pending: "等待授权或选择文件",
  not_accepted: "未受理",
  running: "正在对比",
  cancelling: "正在取消",
  cancelled: "已取消",
  failed: "对比失败",
  interrupted: "已中断",
  succeeded: "对比完成",
  clearing: "正在清除",
  cleared: "结果已清除",
};

const serviceStatus: Record<LocalWebState, string> = {
  idle: "未运行",
  opening: "正在打开",
  open: "运行中",
  stopping: "正在停止",
  blocked: "清理未确认，已暂停操作",
};

function webIssue(issue: LocalIssue) {
  if (issue === "launcher") return "当前无法安全启动本机应用。";
  if (issue === "issuer") return "尚未验证本机应用的发行来源。";
  if (issue === "platform") return "本机应用需要搭载 Apple 芯片的 Mac。";
  return issues[issue] ?? "本机应用暂不可用。";
}

type Controls = { run: (action: Action) => void; disabled: boolean };
function AppRow({
  data,
  item,
  disabled,
  opening,
  run,
}: Controls & { data: Catalog; item: Catalog["items"][number]; opening: boolean }) {
  const { row, name, version, enabled, sidebar } = item;
  const service = item.kind === "local-web";
  const operation = webAction(data, item);
  const index = data.pins.indexOf(row);
  const active = data.tasks.some((task) => task.row === row && progressing(task.state));
  const move = (change: Parameters<typeof newOrder>[2]) =>
    run({ action: "pins", rows: newOrder(data.pins, row, change) });
  return (
    <li className={service ? "service" : undefined}>
      <header>
        <div>
          <h3>
            <bdi>{name}</bdi>
          </h3>
          <small>
            {service && "本机 Web 应用 · "}版本 <bdi>{version}</bdi> ·{" "}
            {enabled ? "已启用" : "已停用"}
            {index >= 0 ? " · 已固定" : ""}
          </small>
          {service && (
            <p role="status">
              {item.webState ? (serviceStatus[item.webState] ?? "状态不可用") : "状态不可用"}
              {enabled && item.webState === "idle" && data.webOpen !== null && (
                <span> · {data.webOpen ? webIssue(data.webOpen) : "打开权限未确认。"}</span>
              )}
            </p>
          )}
        </div>
        {operation && (
          <Button variant={operation === "openWeb" ? "default" : "outline"}
            disabled={disabled && !(opening && operation === "stopWeb")}
            onClick={(event) => {
              if (event.detail < 2) run({ action: operation, row });
            }}
          >
            {operation === "openWeb" ? "打开应用" : "停止服务"}
          </Button>
        )}
        {isReader(item) && enabled && data.compare === null && (
          <Button
            disabled={disabled || active}
            onClick={() => run({ action: "compare", row })}
          >
            对比文档
          </Button>
        )}
        {!enabled && (
          <Button
            disabled={disabled}
            onClick={() => run({ action: "enable", row })}
          >
            启用
          </Button>
        )}
      </header>
      <div className="buttons">
        {enabled && sidebar && (
          <>
            <Button variant="outline" size="sm" disabled={disabled} onClick={() => move(index < 0 ? "pin" : "unpin")}>
              {index < 0 ? "固定到顶部" : "取消固定"}
            </Button>
            {index >= 0 && data.pins.length > 1 && (
              <>
                <Button variant="ghost" size="sm" disabled={disabled || index === 0} onClick={() => move("up")}>
                  上移
                </Button>
                <Button variant="ghost" size="sm"
                  disabled={disabled || index === data.pins.length - 1}
                  onClick={() => move("down")}
                >
                  下移
                </Button>
              </>
            )}
          </>
        )}
        {enabled && (
          <>
            <Button variant="outline" size="sm" disabled={disabled} onClick={() => run({ action: "disable", row })}>
              停用
            </Button>
            <Button variant="ghost" size="sm" disabled={disabled} onClick={() => run({ action: "revoke", row })}>
              撤销授权
            </Button>
          </>
        )}
        <Button variant="destructive" size="sm"
          disabled={disabled}
          onClick={() => run({ action: "remove", row })}
        >
          移除
        </Button>
      </div>
    </li>
  );
}

function TaskRow({
  data,
  card,
  disabled,
  run,
}: Controls & { data: Catalog; card: Catalog["tasks"][number] }) {
  const { state, task, completed, total } = card;
  const item = data.items.find((i) => i.row === card.row);
  return (
    <li data-task-row="" data-state={state}>
      <header>
        <div>
          <h3>
            <bdi>{item?.name ?? "文档对比"}</bdi>
          </h3>
          <p role="status">
            {labels[state] ?? "状态不可用"}
            {total > 0 && (
              <span>
                {" "}
                · 已完成 {completed}/{total} 步
              </span>
            )}
          </p>
        </div>
        <div className="buttons">
          {state === "succeeded" && (
            <>
              <Button type="button"
                data-view-task={task}
                disabled={disabled}
                onClick={() => run({ action: "view", task })}
              >
                查看差异
              </Button>
              <Button type="button" variant="ghost" disabled={disabled} onClick={() => run({ action: "clear", task })}>
                清除结果
              </Button>
            </>
          )}
          {(state === "running" || state === "pending") && (
            <Button type="button" variant="outline" disabled={disabled} onClick={() => run({ action: "cancel", task })}>
              取消任务
            </Button>
          )}
        </div>
      </header>
      {state === "running" && (
        <progress aria-label="对比进度" max={total || 1} value={total ? completed : undefined} />
      )}
    </li>
  );
}

export function LocalPanel({
  kind,
  state,
  send,
  reconnect,
}: {
  kind: "directory" | "tasks";
  state: PanelState;
  send: (action: Action) => void;
  reconnect: () => void;
}) {
  const { data, issue, pending, viewing } = state;
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const directory = kind === "directory";
  const disabled = !!pending && pending !== "read";
  const hasReader = data?.items.some(isReader);
  const webOnly =
    data &&
    !hasReader &&
    (data.webInstall === null || data.items.some((i) => i.kind === "local-web"));
  const order = data
    ? [...data.pins, ...data.items.map((i) => i.row).filter((row) => !data.pins.includes(row))]
    : [];
  const visibleRows = term
    ? order.filter(row => data?.items.some(item => item.row === row && item.name.toLowerCase().includes(term)))
    : order;
  if (viewing && data)
    return (
      <div className="viewer">
        <DocumentDiffView
          host={viewing}
          saveUnavailable={data.save === null ? undefined : (issues[data.save] ?? issues.save)}
        />
      </div>
    );
  return (
    <section aria-label={directory ? "本机应用" : "本机任务"} className="local">
      <header>
        <h2>{directory ? "本机应用" : "本次登录的任务"}</h2>
        <div className="buttons">
          {data && directory && data.install === null && (
            <Button
              disabled={disabled}
              onClick={() => send({ action: "install" })}
            >
              {data.webInstall !== undefined || data.items.some((i) => i.kind === "local-web")
                ? "安装或升级文件服务"
                : "安装或升级"}
            </Button>
          )}
          {data && directory && data.webInstall === null && (
            <Button
              disabled={disabled}
              onClick={(event) => {
                if (event.detail < 2) send({ action: "installWeb" });
              }}
            >
              安装或升级本机应用
            </Button>
          )}
          {data && (
            <Button type="button" variant="outline" loading={pending === "read"} disabled={disabled} onClick={() => send({ action: "read" })}>
              刷新
            </Button>
          )}
        </div>
      </header>
      {issue && (
        <FeedbackState compact
          tone={issue === "cancelled" ? "info" : "error"}
          title={issues[issue]}
          actions={(state.disconnected || issue === "offline") && (
            <Button type="button" variant="outline" onClick={reconnect}>重新连接</Button>
          )}
        />
      )}
      {!data && !issue && <FeedbackState compact tone="loading"
        title={directory ? "正在读取本机目录…" : "正在读取本机任务…"} />}
      {disabled &&
        !(pending === "openWeb" && data?.items.some((i) => i.webState === "opening")) &&
        !(pending === "stopWeb" && data?.items.some((i) => i.webState === "stopping")) && (
          <FeedbackState compact tone="loading" title={pending === "openWeb"
              ? "正在请求打开应用…"
              : pending === "stopWeb"
                ? "正在停止服务…"
                : pending === "compare"
                  ? "请按原版、新版的顺序选择两份文档。"
                  : pending === "view"
                    ? "正在核对查看权限…"
                    : "正在处理，请留意本机确认窗口。"} />
        )}
      {data && (
        <>
          {directory && (
            <>
              {data.webInstall && <p>本机应用安装不可用。{webIssue(data.webInstall)}</p>}
              {!webOnly && data.install !== null && (
                <p>文件服务安装不可用。{issues[data.install] ?? issues.native}</p>
              )}
              {!webOnly &&
                (data.compare !== null ? (
                  <p>对比不可用。{issues[data.compare] ?? issues.native}</p>
                ) : (
                  <p>选择原版和新版两份 UTF-8 格式的 TXT 或 Markdown 文件，按纯文本逐行对比。</p>
                ))}
              {!data.items.length ? (
                <p className="notice">尚未安装本机应用。</p>
              ) : (
                <>
                  <Input
                    type="search"
                    placeholder="搜索本机应用"
                    aria-label="搜索本机应用"
                    value={query}
                    onChange={event => setQuery(event.currentTarget.value)}
                    onKeyDown={event => {
                      if (event.key === "Escape" && query && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                        event.preventDefault();
                        event.stopPropagation();
                        setQuery("");
                      }
                    }}
                  />
                  {!visibleRows.length && <p role="status">未找到匹配的本机应用。</p>}
                  <ul>
                    {visibleRows.map((row) => {
                      const item = data.items.find((i) => i.row === row);
                      return (
                        item && (
                          <AppRow
                            key={row}
                            data={data}
                            item={item}
                            opening={pending === "openWeb"}
                            disabled={
                              disabled || (item.kind === "local-web" && item.webState === "blocked")
                            }
                            run={send}
                          />
                        )
                      );
                    })}
                  </ul>
                  {data.items.some((i) => i.kind === "local-web" && i.webState === "open") && (
                    <p>
                      离开此页后，已打开的应用会继续运行。关闭应用窗口或选择“停止服务”即可结束。
                    </p>
                  )}
                  {hasReader && (
                    <p>
                      停用、撤销授权或移除应用会终止相关任务并清除结果，原件和已另存的文件会保留。
                    </p>
                  )}
                </>
              )}
            </>
          )}
          {(!!data.tasks.length || !directory) && (
            <>
              {directory && <h2>本机任务</h2>}
              <p>离开后已受理的任务会继续，结果仅在本次登录期间可用。</p>
              {data.tasks.length ? (
                <ul>
                  {[...data.tasks].reverse().map((card) => (
                    <TaskRow
                      key={card.task}
                      data={data}
                      card={card}
                      disabled={disabled}
                      run={send}
                    />
                  ))}
                </ul>
              ) : (
                <FeedbackState tone="empty" title="暂无本机任务" description="请从扩展中心的「本机」开始对比。" />
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
