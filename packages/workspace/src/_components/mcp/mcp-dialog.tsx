import {
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Cable, KeyRound, Pencil } from "lucide-react";
import { Button } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { Input } from "@best/ui/input";
import { ManagementBadge, ManagementNotice, ManagementRow } from "../management";
import {
  mcpRemoteCreateSchema,
  type McpConnection,
  type McpTool,
} from "@best/contracts";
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
  blocked,
  cancelLabel = "取消",
}: {
  title: string;
  description: ReactNode;
  button: string;
  destructive: boolean;
  cancel: () => void;
  confirm: () => void;
  busy: boolean;
  blocked?: string;
  cancelLabel?: string;
}) {
  const cancelButton = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      size="sm"
      title={title}
      description={description}
      onClose={cancel}
      initialFocus={cancelButton}
      busy={busy}
      showClose={false}
      footer={
        <>
          <Button ref={cancelButton} type="button" variant="outline" disabled={busy} onClick={cancel}>
            {cancelLabel}
          </Button>
          <Button type="button" variant={destructive ? "destructive" : "default"}
            disabled={!!blocked} loading={busy} onClick={confirm}>
            {busy ? "处理中…" : button}
          </Button>
        </>
      }
    >
      {blocked && <ManagementNotice tone="danger">{blocked}</ManagementNotice>}
    </Dialog>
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
        <h3>远程服务</h3>
        <p>
          {connectionStatus[item.status]} · {item.hasCredential ? "已设置凭据" : "未设置凭据"} · 修订 {item.revision}
        </p>
        <div className={styles.actions}>
          <Button type="button" variant="outline"
            disabled={disabled}
            onClick={() => show({ mode: "edit", item })}
          >
            <Pencil size={15} aria-hidden />
            编辑服务
          </Button>
          <Button type="button" variant="outline"
            disabled={disabled}
            onClick={() => show({ mode: "credential", item })}
          >
            <KeyRound size={15} aria-hidden />
            管理凭据
          </Button>
        </div>
      </section>
      <section className={styles.section}>
        <h3>连接测试</h3>
        {item.enabled ? (
          <>
            <p>
              测试会向已保存的地址发送已设置的凭据并获取工具列表，不会调用工具。工具定义或来源变化后，需重新确认启用。
            </p>
            <Button type="button"
              variant={state.stopDiscovery ? "outline" : "default"}
              disabled={disabled && !state.stopDiscovery}
              onClick={state.stopDiscovery ?? (() => void discover())}
            >
              <Cable size={16} aria-hidden />
              {state.stopDiscovery ? "停止测试" : "测试连接并发现工具"}
            </Button>
          </>
        ) : (
          <p>启用服务后，重新测试连接即可发现工具。</p>
        )}
      </section>
      <section className={styles.section}>
        <h3>
          服务工具
          {!!tools?.length &&
            ` · ${tools.filter((tool) => tool.status === "available").length} / ${tools.length} 已启用`}
        </h3>
        {busy || stale ? null : item.status !== "available" ? (
          <p>{unavailableTools[item.status]}</p>
        ) : toolsError ? (
          <ManagementNotice tone="danger" actions={
            <Button type="button" variant="outline" size="sm" onClick={retry}>重试</Button>
          }>{toolsError}</ManagementNotice>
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
                  <li key={tool.id}>
                    <ManagementRow
                      title={name}
                      description={tool.description}
                      badges={
                        <ManagementBadge tone={enabled ? "success" : canChange ? "neutral" : "warning"}>
                          {tool.status === "disabled" && state.revisedTools.includes(tool.id)
                            ? "定义已变更，待重新确认"
                            : toolStatus[tool.status]}
                        </ManagementBadge>
                      }
                      actions={canChange && (
                        <Button
                          type="button"
                          variant="outline"
                          aria-haspopup={enabled ? undefined : "dialog"}
                          aria-label={`${action}工具：${name}`}
                          data-tool={tool.id}
                          onClick={() => {
                            if (enabled) selectedTool.current = tool.id;
                            void toggleTool(tool);
                          }}
                        >
                          {action}
                        </Button>
                      )}
                    />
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
        <Button type="button" variant="outline"
          disabled={disabled}
          onClick={() => show({ mode: "toggle", item })}
        >
          {item.enabled ? "停用" : "启用"}服务
        </Button>
        <Button type="button" variant="destructive"
          disabled={disabled}
          onClick={() => show({ mode: "remove", item })}
        >
          移除服务
        </Button>
      </div>
    </>
  );
}

function Settings({
  state,
  panel,
  cancel,
  markDirty,
  initialFocus,
}: {
  state: McpState;
  panel: McpPanel;
  cancel: () => void;
  markDirty: () => void;
  initialFocus: RefObject<HTMLInputElement | null>;
}) {
  const { mode, item } = panel;
  const { busy, stale, list } = state;
  const credentialOnly = mode === "credential";
  const [invalid, setInvalid] = useState<{ field: "label" | "endpoint" | "credential"; message: string }>();
  const errorId = useId();
  const endpointHint = useId();
  const credentialHint = useId();
  const name = useRef<HTMLInputElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const [clear, setClear] = useState(false);
  const token = useRef<HTMLInputElement>(null);
  useImperativeHandle(initialFocus, () => credentialOnly ? token.current! : name.current!, [credentialOnly]);
  const disabled = busy || stale || !list;

  function submit(form: HTMLFormElement) {
    if (disabled) return;
    const credential = token.current!.value;
    if (
      !mcpRemoteCreateSchema.shape.credential.safeParse(credential || undefined)
        .success ||
      (credentialOnly && !credential)
    ) {
      setInvalid({ field: "credential", message: "请输入服务专用令牌，无需填写 Bearer 前缀。" });
      token.current?.focus();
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
      if (result.error.issues[0]?.path[0] === "label") {
        setInvalid({ field: "label", message: "名称须以字母、汉字或数字开头，可含空格、点、下划线和短横线。" });
        name.current?.focus();
      } else {
        setInvalid({ field: "endpoint", message: "请填写 HTTPS 地址，不能包含用户名、密码、查询参数或片段。" });
        address.current?.focus();
      }
      return;
    }
    token.current!.value = "";
    void state.save(result.data);
  }
  return (
    <form
      className={styles.form}
      noValidate
      autoComplete="off"
      onInput={() => {
        markDirty();
        setInvalid(undefined);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        submit(event.currentTarget);
      }}
    >
      <div className={styles.section}>
        <h3>
          {credentialOnly ? (
            <bdi>{item && displayNames(list ?? [])(item)}</bdi>
          ) : (
            "HTTPS · Streamable HTTP"
          )}
        </h3>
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
          <label className={styles.field}>
            服务名称
            <Input
              ref={name}
              name="label"
              aria-invalid={invalid?.field === "label"}
              aria-describedby={invalid?.field === "label" ? errorId : undefined}
              required
              maxLength={64}
              defaultValue={item?.label}
              disabled={busy}
              placeholder="为服务起一个易识别的名称"
            />
          </label>
          <div className={styles.field}>
            <label htmlFor={endpointHint + "-field"}>服务地址</label>
            <Input
              id={endpointHint + "-field"}
              type="url"
              ref={address}
              aria-invalid={invalid?.field === "endpoint"}
              aria-describedby={invalid?.field === "endpoint" ? `${endpointHint} ${errorId}` : endpointHint}
              name="endpoint"
              required
              maxLength={2048}
              disabled={busy}
              placeholder="https://example.com/mcp"
              autoCapitalize="none"
              spellCheck={false}
            />
            <span className={styles.help} id={endpointHint}>
              使用小写公网域名和默认 443 端口。请勿在地址中填写密钥。
            </span>
          </div>
        </>
      )}
      <div className={styles.field}>
        <label htmlFor={credentialHint + "-field"}>Bearer 令牌{!credentialOnly && "（可选）"}</label>
        {/* Write-only token, intentionally excluded from FormData and React state. */}
        <input
          id={credentialHint + "-field"}
          className="ev-field"
          type="password"
          aria-invalid={invalid?.field === "credential"}
          aria-describedby={invalid?.field === "credential" ? `${credentialHint} ${errorId}` : credentialHint}
          ref={token}
          maxLength={4096}
          autoComplete="new-password"
          required={credentialOnly}
          disabled={busy}
          spellCheck={false}
          placeholder="只填写服务专用令牌"
        />
        <span className={styles.help} id={credentialHint}>
          请勿使用 Everon 登录凭据。令牌提交后不会回显。
        </span>
      </div>
      {invalid && <ManagementNotice tone="danger" id={errorId}>{invalid.message}</ManagementNotice>}
      <div className={styles.footer}>
        {credentialOnly && item?.hasCredential && (
          <Button
            variant="destructive"
            type="button"
            disabled={disabled}
            onClick={() => setClear(true)}
          >
            清除凭据
          </Button>
        )}
        <Button variant="outline" type="button" disabled={busy} onClick={cancel}>
          取消
        </Button>
        <Button type="submit" loading={busy} disabled={disabled}>
          {busy
            ? "保存中…"
            : credentialOnly
              ? "保存凭据"
              : item
                ? "替换服务"
                : "保存服务"}
        </Button>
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
}: {
  state: McpState;
  panel: McpPanel;
}) {
  const { busy, show, error, notice, listError, stale, retry, list } = state;
  const { mode, item } = panel;
  const initialFocus = useRef<HTMLInputElement>(null);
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
        blocked={stale ? "服务状态已变化，请关闭窗口并核对最新配置。" : undefined}
        cancel={() => show()}
        confirm={() => void state.confirm()}
      />
    );
  }
  return (
    <Dialog
      title={<bdi>{title}</bdi>}
      size="drawer"
      className={styles.drawer}
      closeLabel="关闭服务面板"
      onClose={close}
      busy={busy}
      initialFocus={initialFocus}
      dismissOnBackdrop
      onKeyDown={event => {
        // Repeated Escape must not bypass the unsaved input check.
        if (event.key !== "Escape" || event.defaultPrevented ||
            !(event.target instanceof Element) || event.target.closest("dialog") !== event.currentTarget)
          return;
        event.preventDefault();
        if (!event.nativeEvent.isComposing && event.keyCode !== 229 && !event.repeat) close();
      }}
    >
      {error && !(list && stale) && <ManagementNotice tone="danger">{error}</ManagementNotice>}
      {notice && <ManagementNotice tone="success">{notice}</ManagementNotice>}
      {listError ? (
        <ManagementNotice tone="danger" actions={
          <Button type="button" variant="outline" size="sm" onClick={retry}>重试</Button>
        }>{listError}</ManagementNotice>
      ) : !list || busy ? (
        <ManagementNotice tone="progress">{busy ? "正在处理…" : "正在刷新服务…"}</ManagementNotice>
      ) : (
        stale && (
          <ManagementNotice tone="warning">
            服务已更改或移除，未覆盖原配置。请关闭面板并核对最新列表。
          </ManagementNotice>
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
          initialFocus={initialFocus}
        />
      )}
      {discard && (
        <Confirmation
          title="放弃未保存的更改？"
          description="当前输入的内容将丢失。"
          button="放弃更改"
          cancelLabel="继续编辑"
          destructive
          busy={busy}
          cancel={() => setDiscard(false)}
          confirm={() => show()}
        />
      )}
    </Dialog>
  );
}
