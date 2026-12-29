import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Cable, KeyRound, Pencil, X } from "lucide-react";
import {
  mcpRemoteCreateSchema,
  type McpConnection,
  type McpTool,
} from "@best/contracts";
import { SkillConfirmation } from "../skills/skill-confirmation";
import drawer from "../skills/skills.module.css";
import {
  connectionStatus,
  displayNames,
  type McpState,
  type McpPanel,
} from "./use-mcp-management";
import styles from "./mcp.module.css";

function Confirmation({
  title,
  description,
  button,
  destructive,
  cancel,
  confirm,
  busy,
}: {
  title: string;
  description: ReactNode;
  button: string;
  destructive: boolean;
  cancel: () => void;
  confirm: () => void;
  busy: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const text = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className={drawer.confirm}
      aria-labelledby={heading}
      aria-describedby={text}
      onCancel={(event) => {
        event.preventDefault();
        cancel();
      }}
    >
      <h2 id={heading}>{title}</h2>
      <p id={text}>{description}</p>
      <div>
        <button type="button" disabled={busy} onClick={cancel}>
          取消
        </button>
        <button
          type="button"
          disabled={busy}
          className={destructive ? drawer.destructive : styles.accept}
          onClick={confirm}
        >
          {busy ? "处理中…" : button}
        </button>
      </div>
    </dialog>
  );
}

function toolName(tool: McpTool, tools: McpTool[]) {
  return tools.some((other) => other.id !== tool.id && other.name === tool.name)
    ? `${tool.name} · ${tool.id.slice(5, 13)}`
    : tool.name;
}

const toolStatus = {
  available: "已启用",
  disabled: "待启用",
  forbidden: "无权限",
  disconnected: "已断开",
  unavailable: "不可用",
};

const unavailableTools = {
  disabled: "服务已停用。启用服务并测试连接后可查看工具。",
  disconnected: "尚未连接。测试连接后可查看工具。",
  forbidden: "当前账号无权查看此服务的工具。",
  unavailable: "服务暂不可用，请检查服务状态后重新测试连接。",
};

function ConnectionDetails({
  state,
  item,
}: {
  state: McpState;
  item: McpConnection;
}) {
  const { tools, toolsError, show, stale, busy, toggleTool, discover, retry } =
    state;
  const disabled = busy || stale;
  const source = displayNames(state.list ?? [])(item);
  const review = state.reviewTool;
  const selectedTool = useRef<string | null>(null);
  const toolList = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    if (!tools || !selectedTool.current) return;
    const target = Array.from(
      toolList.current?.querySelectorAll("button") ?? [],
    ).find((button) => button.dataset.tool === selectedTool.current);
    selectedTool.current = null;
    target?.focus();
  }, [tools]);
  return (
    <>
      <section className={styles.section}>
        <h2>远程服务</h2>
        <p>
          {connectionStatus[item.status]} ·{" "}
          {item.hasCredential ? "已设置凭据" : "未设置凭据"} · 修订{" "}
          {item.revision}
        </p>
        <div className={styles.actions}>
          <button
            disabled={disabled}
            onClick={() => show({ mode: "edit", item })}
          >
            <Pencil size={15} aria-hidden />
            编辑服务
          </button>
          <button
            disabled={disabled}
            onClick={() => show({ mode: "credential", item })}
          >
            <KeyRound size={15} aria-hidden />
            管理凭据
          </button>
        </div>
      </section>
      <section className={styles.section}>
        <h2>连接测试</h2>
        {item.enabled ? (
          <>
            <p>
              测试会向已保存的地址发送已设置的凭据并获取工具列表，不会调用工具。工具定义或来源变化后，需重新确认启用。
            </p>
            <button
              className={drawer.primary}
              disabled={disabled && !state.stopDiscovery}
              onClick={state.stopDiscovery ?? (() => void discover())}
            >
              <Cable size={16} aria-hidden />
              {state.stopDiscovery ? "停止测试" : "测试连接并发现工具"}
            </button>
          </>
        ) : (
          <p>启用服务后，重新测试连接即可发现工具。</p>
        )}
      </section>
      <section className={styles.section}>
        <h2>
          服务工具
          {!!tools?.length &&
            ` · ${tools.filter((tool) => tool.status === "available").length} / ${tools.length} 已启用`}
        </h2>
        {busy || stale ? null : item.status !== "available" ? (
          <p>{unavailableTools[item.status]}</p>
        ) : toolsError ? (
          <div role="alert" className={drawer.error}>
            {toolsError} <button onClick={retry}>重试</button>
          </div>
        ) : !tools ? (
          <p role="status">正在加载工具…</p>
        ) : !tools.length ? (
          <p>
            未发现支持的工具。请确认服务提供符合安全要求的只读工具，再重新测试连接。
          </p>
        ) : (
          <>
            <p>
              来自远程服务「<bdi>{source}</bdi>
              」。启用后可在对话中选择，调用及结果返回模型时无需再次确认。
            </p>
            <ul ref={toolList}>
              {tools.map((tool) => {
                const enabled = tool.status === "available";
                const canChange = enabled || tool.status === "disabled";
                const name = toolName(tool, tools);
                const action = enabled ? "停用" : "启用";
                return (
                  <li key={tool.id} className={styles.tool}>
                    <div>
                      <bdi>{name}</bdi>
                      <span className={styles.status} data-enabled={enabled}>
                        {tool.status === "disabled" &&
                        state.revisedTools.includes(tool.id)
                          ? "定义已变更，待重新确认"
                          : toolStatus[tool.status]}
                      </span>
                      <p>{tool.description}</p>
                    </div>
                    {canChange && (
                      <button
                        type="button"
                        aria-haspopup={enabled ? undefined : "dialog"}
                        aria-label={`${action}工具：${name}`}
                        data-tool={tool.id}
                        className={styles.toolAction}
                        onClick={() => {
                          if (enabled) selectedTool.current = tool.id;
                          void toggleTool(tool);
                        }}
                      >
                        {action}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
            {review && (
              <Confirmation
                title="确认启用此工具？"
                description={
                  <>
                    <span className={styles.reviewLine}>
                      远程服务<bdi>{source}</bdi>
                    </span>
                    <span className={styles.reviewLine}>
                      工具名称<bdi>{toolName(review, tools)}</bdi>
                    </span>
                    <span className={styles.reviewLine}>
                      工具用途<bdi>{review.description}</bdi>
                    </span>
                    <span className={styles.caution}>
                      请确认你信任此服务，且工具仅用于读取或计算。无法核实用途时请取消。
                    </span>
                    启用后可在对话中选择，调用及结果返回模型时无需再次确认。
                  </>
                }
                button="确认启用"
                destructive={false}
                busy={busy}
                cancel={state.cancelTool}
                confirm={() => {
                  selectedTool.current = review.id;
                  void state.confirmTool();
                }}
              />
            )}
          </>
        )}
      </section>
      <div className={styles.actions}>
        <button
          disabled={disabled}
          onClick={() => show({ mode: "toggle", item })}
        >
          {item.enabled ? "停用" : "启用"}服务
        </button>
        <button
          className={styles.danger}
          disabled={disabled}
          onClick={() => show({ mode: "remove", item })}
        >
          移除服务
        </button>
      </div>
    </>
  );
}

function Settings({
  state,
  panel,
  cancel,
  markDirty,
}: {
  state: McpState;
  panel: McpPanel;
  cancel: () => void;
  markDirty: () => void;
}) {
  const { mode, item } = panel;
  const { busy, stale, list } = state;
  const credentialOnly = mode === "credential";
  const [invalid, setInvalid] = useState("");
  const [clear, setClear] = useState(false);
  const token = useRef<HTMLInputElement>(null);
  const disabled = busy || stale || !list;

  function submit(form: HTMLFormElement) {
    if (disabled) return;
    const credential = token.current!.value;
    if (
      !mcpRemoteCreateSchema.shape.credential.safeParse(credential || undefined)
        .success ||
      (credentialOnly && !credential)
    ) {
      setInvalid("请输入服务专用令牌，无需填写 Bearer 前缀。");
      return;
    }
    if (credentialOnly) {
      token.current!.value = "";
      void state.credential(credential);
      return;
    }
    const data = new FormData(form);
    const result = mcpRemoteCreateSchema.safeParse({
      label: String(data.get("label")).trim(),
      endpoint: String(data.get("endpoint")).trim(),
      ...(credential ? { credential } : {}),
    });
    if (!result.success) {
      setInvalid(
        result.error.issues[0]?.path[0] === "label"
          ? "名称须以字母、汉字或数字开头，可含空格、点、下划线和短横线。"
          : "请填写 HTTPS 地址，不能包含用户名、密码、查询参数或片段。",
      );
      return;
    }
    token.current!.value = "";
    void state.save(result.data);
  }
  return (
    <form
      autoComplete="off"
      onInput={() => {
        markDirty();
        setInvalid("");
      }}
      onSubmit={(event) => {
        event.preventDefault();
        submit(event.currentTarget);
      }}
    >
      <div className={styles.section}>
        <h2>
          {credentialOnly ? (
            <bdi>{item && displayNames(list ?? [])(item)}</bdi>
          ) : (
            "HTTPS · Streamable HTTP"
          )}
        </h2>
        <p>
          {credentialOnly
            ? `${item?.hasCredential ? "已设置凭据" : "未设置凭据"}。更换或清除凭据后需重新测试连接。`
            : item
              ? "地址和凭据仅可写入。请重新填写地址，保存会替换服务并清除原工具。凭据留空将清除旧凭据。"
              : "添加你信任的公网服务。保存后需手动测试连接。"}
        </p>
      </div>
      {!credentialOnly && (
        <>
          <label className={drawer.field}>
            服务名称
            <input
              name="label"
              required
              maxLength={64}
              defaultValue={item?.label}
              disabled={busy}
              placeholder="为服务起一个易识别的名称"
            />
          </label>
          <label className={drawer.field}>
            服务地址
            <input
              type="url"
              name="endpoint"
              required
              maxLength={2048}
              disabled={busy}
              placeholder="https://example.com/mcp"
              autoCapitalize="none"
              spellCheck={false}
            />
            <span className={styles.help}>
              使用小写公网域名和默认 443 端口。请勿在地址中填写密钥。
            </span>
          </label>
        </>
      )}
      <label className={drawer.field}>
        Bearer 令牌{!credentialOnly && "（可选）"}
        <input
          type="password"
          ref={token}
          maxLength={4096}
          autoComplete="new-password"
          required={credentialOnly}
          disabled={busy}
          spellCheck={false}
          placeholder="只填写服务专用令牌"
        />
        <span className={styles.help}>
          请勿使用 Best 登录凭据。令牌提交后不会回显。
        </span>
      </label>
      {invalid && (
        <p className={drawer.error} role="alert">
          {invalid}
        </p>
      )}
      <div className={drawer.footer}>
        {credentialOnly && item?.hasCredential && (
          <button
            className={styles.danger}
            type="button"
            disabled={disabled}
            onClick={() => setClear(true)}
          >
            清除凭据
          </button>
        )}
        <button type="button" disabled={busy} onClick={cancel}>
          取消
        </button>
        <button className={drawer.primary} disabled={disabled}>
          {busy
            ? "保存中…"
            : credentialOnly
              ? "保存凭据"
              : item
                ? "替换服务"
                : "保存服务"}
        </button>
      </div>
      {clear && (
        <Confirmation
          title="清除凭据？"
          description="将移除此服务已保存的令牌，并使原工具授权失效。"
          button="确认清除"
          destructive
          busy={busy}
          cancel={() => setClear(false)}
          confirm={() => {
            setClear(false);
            token.current!.value = "";
            void state.credential(null);
          }}
        />
      )}
    </form>
  );
}

export function McpDialog({
  state,
  panel,
  mobile,
}: {
  state: McpState;
  panel: McpPanel;
  mobile: boolean;
}) {
  const { busy, show, error, notice, listError, stale, retry, list } = state;
  const { mode, item } = panel;
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [dirty, setDirty] = useState(false);
  const [discard, setDiscard] = useState(false);
  const confirming = mode === "remove" || mode === "toggle";
  const displayName = displayNames(list ?? []);
  const title =
    mode === "create"
      ? "添加远程服务"
      : mode === "edit"
        ? "编辑服务"
        : mode === "credential"
          ? "管理凭据"
          : item && displayName(item);
  function close() {
    if (busy) return;
    if (dirty && mode !== "detail") setDiscard(true);
    else show();
  }
  useLayoutEffect(() => {
    if (confirming) return;
    const element = dialog.current!;
    element.showModal();
    element
      .querySelector<HTMLElement>(mode === "detail" ? "h1" : "input")
      ?.focus();
    return () => element.close();
  }, [mode, confirming]);

  useEffect(() => {
    if (!dirty && !busy) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, busy]);

  if (confirming && item) {
    const remove = mode === "remove";
    const action = remove ? "移除" : item.enabled ? "停用" : "启用";
    return (
      <Confirmation
        title={`${action}服务？`}
        description={`「${displayName(item)}」${remove ? "及其凭据和工具将从当前账号移除，此操作无法撤销。" : item.enabled ? "停用后无法再使用其工具。重新启用后需再次测试连接。" : "启用后仍需手动测试连接，并逐项启用工具。"}`}
        button={`确认${action}`}
        destructive={remove || item.enabled}
        busy={busy}
        cancel={() => show()}
        confirm={() => void state.confirm()}
      />
    );
  }
  return (
    <dialog
      ref={dialog}
      className={drawer.drawer}
      data-mobile={mobile}
      aria-labelledby={heading}
      onKeyDown={(event) => {
        // Repeated Escape can trigger a non-cancelable native dialog close.
        if (
          event.key === "Escape" &&
          !event.nativeEvent.isComposing &&
          event.target instanceof Element &&
          event.target.closest("dialog") === event.currentTarget
        ) {
          event.preventDefault();
          close();
        }
      }}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (
          event.target === event.currentTarget &&
          event.clientX < event.currentTarget.getBoundingClientRect().left
        )
          close();
      }}
    >
      <header className={drawer.header}>
        <h1 id={heading} title={title} tabIndex={-1}>
          {title}
        </h1>
        <button
          className={drawer.icon}
          aria-label="关闭服务面板"
          disabled={busy}
          onClick={close}
        >
          <X aria-hidden />
        </button>
      </header>
      <div className={drawer.scroll}>
        <div className={drawer.editor}>
          {error && !(list && stale) && (
            <p className={styles.feedback} role="alert">
              {error}
            </p>
          )}
          {notice && (
            <p className={styles.feedback} role="status">
              {notice}
            </p>
          )}
          {listError ? (
            <p className={styles.feedback} role="alert">
              {listError} <button onClick={retry}>重试</button>
            </p>
          ) : !list || busy ? (
            <p role="status" className={styles.feedback}>
              {busy ? "正在处理…" : "正在刷新服务…"}
            </p>
          ) : (
            stale && (
              <p className={styles.feedback} role="alert">
                服务已更改或移除，未覆盖原配置。请关闭面板并核对最新列表。
              </p>
            )
          )}
          {mode === "detail" && item ? (
            <ConnectionDetails state={state} item={item} />
          ) : (
            <Settings
              key={mode}
              state={state}
              panel={panel}
              cancel={close}
              markDirty={() => setDirty(true)}
            />
          )}
        </div>
      </div>
      {discard && (
        <SkillConfirmation
          deleting={false}
          busy={busy}
          onCancel={() => setDiscard(false)}
          onConfirm={() => show()}
        />
      )}
    </dialog>
  );
}
