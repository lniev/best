import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type {
  PluginInput,
  PluginInstallation,
  PluginCatalogSnapshot,
} from "@best/contracts";
import { Button } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { Input } from "@best/ui/input";
import { SkillConfirmation } from "../skills/skill-confirmation";
import shared from "../skills/skills.module.css";
import type { PluginManagement } from "./plugin-management";
import { installationRef, pluginDraft, validatePlugin } from "./plugin-form";
import { PluginIcon } from "./plugin-icon";
import styles from "./plugins.module.css";

export type PluginPanel =
  | { mode: "create"; item?: undefined }
  | { mode: "edit" | "remove"; item: PluginInstallation };

type DialogProps = {
  panel: PluginPanel;
  management: PluginManagement;
  data: PluginCatalogSnapshot;
  close: () => void;
  saved: () => void;
};

const icons = [
  [null, "默认"],
  ["calendar", "日历"],
  ["globe", "网页"],
  ["grid", "网格"],
  ["book", "书本"],
] as const;

export function Confirmation({
  title,
  children,
  action,
  cancel,
  confirm,
  busy,
  error,
}: {
  title: string;
  children: ReactNode;
  action: string;
  cancel: () => void;
  confirm: () => void;
  busy: boolean;
  error?: string | null;
}) {
  const cancelButton = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      size="sm"
      showClose={false}
      title={title}
      description={children}
      initialFocus={cancelButton}
      busy={busy}
      onClose={cancel}
      footer={
        <>
          <Button
            ref={cancelButton}
            variant="outline"
            disabled={busy}
            onClick={cancel}
          >
            取消
          </Button>
          <Button
            variant="destructive"
            loading={busy}
            disabled={!!error}
            onClick={confirm}
          >
            {action}
          </Button>
        </>
      }
    >
      {error && (
        <p role="alert" className={shared.error}>
          {error}
        </p>
      )}
    </Dialog>
  );
}

export function PluginDialog(props: DialogProps) {
  const { management, data, panel, close } = props;
  const { item } = panel;
  // Keep the version captured at open, even across a background refresh.
  const stale =
    item &&
    !data.list.some(
      (row) =>
        row.installationId === item.installationId &&
        row.version === item.version,
    );
  const conflict = stale
    ? "应用已更改或移除，请先复制需要保留的内容，再关闭并重新查看。"
    : null;
  if (panel.mode === "remove")
    return (
      <Confirmation
        title="移除应用？"
        action="确认移除"
        cancel={close}
        busy={management.busy}
        error={conflict}
        confirm={async () => {
          if (await management.remove(installationRef(panel.item)))
            props.saved();
        }}
      >
        将从当前账号的所有设备移除「<bdi>{panel.item.name}</bdi>
        」和固定入口，关闭 Everon 内视图。外站数据不受影响。
        <bdi className={styles.url}>{panel.item.binding.url}</bdi>
        {management.error && (
          <span role="alert" className={shared.error}>
            {management.error}
          </span>
        )}
      </Confirmation>
    );
  return <Editor {...props} conflict={conflict} />;
}

function Editor({
  panel: { item },
  management,
  data,
  close,
  saved,
  conflict,
}: DialogProps & { conflict: string | null }) {
  const { busy, error } = management;
  const formId = useId();
  const name = useId();
  const url = useId();
  const group = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(() => pluginDraft(item));
  const [submitted, setSubmitted] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [rebind, setRebind] = useState<PluginInput>();
  const original = pluginDraft(item);
  const dirty =
    draft.name !== original.name ||
    draft.url !== original.url ||
    draft.icon !== original.icon;
  const { input, binding, errors } = validatePlugin(draft, data, item);
  const changed = !!item && !!binding && binding.url !== item.binding.url;

  useEffect(() => {
    if (!dirty && !busy) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, busy]);

  function cancel() {
    if (busy) return;
    if (dirty) setDiscard(true);
    else close();
  }
  async function save(value: PluginInput) {
    if (busy || conflict) return;
    const success = item
      ? await management.replace(installationRef(item), value)
      : await management.create(value);
    if (success) saved();
    else setRebind(undefined);
  }
  return (
    <>
      <Dialog
        size="drawer"
        title={item ? "编辑应用" : "添加应用"}
        closeLabel="关闭应用编辑器"
        initialFocus={nameRef}
        onClose={cancel}
        dismissOnBackdrop
        busy={busy}
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={cancel}
            >
              取消
            </Button>
            <Button
              type="submit"
              form={formId}
              loading={busy}
              disabled={!!conflict}
            >
              {busy ? "正在保存…" : changed ? "核对新网址" : "保存"}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          className={shared.editor}
          autoComplete="off"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || conflict || rebind) return;
            setSubmitted(true);
            if (!input) {
              document.getElementById(errors.name ? name : url)?.focus();
              return;
            }
            if (changed) setRebind(input);
            else void save(input);
          }}
        >
          <p className={styles.help}>
            名称和网址随账号同步。保存不会访问网站，打开后请在网站自行登录。
          </p>
          <div className={shared.field}>
            <label htmlFor={name}>应用名称</label>
            <Input
              ref={nameRef}
              id={name}
              placeholder="例如，团队日历"
              value={draft.name}
              disabled={busy}
              required
              aria-invalid={submitted && !!errors.name}
              aria-describedby={
                submitted && errors.name ? name + "-error" : undefined
              }
              onChange={(event) =>
                setDraft({ ...draft, name: event.target.value })
              }
            />
            {submitted && errors.name && (
              <p id={name + "-error"} role="alert" className={shared.error}>
                {errors.name}
              </p>
            )}
          </div>
          <div className={shared.field}>
            <label htmlFor={url}>HTTPS 网址</label>
            <Input
              id={url}
              inputMode="url"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="https://"
              dir="ltr"
              required
              value={draft.url}
              disabled={busy}
              aria-invalid={submitted && !!errors.url}
              aria-describedby={url + "-help"}
              onChange={(event) =>
                setDraft({ ...draft, url: event.target.value })
              }
            />
            <div id={url + "-help"} className={styles.help}>
              {submitted && errors.url && (
                <p role="alert" className={shared.error}>
                  {errors.url}
                </p>
              )}
              请使用公开、稳定的网址，路径中也不要包含令牌或私密信息。
              {binding && (
                <p className={styles.source}>
                  来源 <bdi>{binding.origin}</bdi>
                  <bdi className={styles.url}>{binding.path}</bdi>
                </p>
              )}
            </div>
          </div>
          <fieldset className={shared.field} disabled={busy}>
            <legend>图标（可选）</legend>
            <div className={styles.icons}>
              {icons.map(([icon, label]) => (
                <label key={label}>
                  <input
                    type="radio"
                    name={group}
                    checked={draft.icon === icon}
                    onChange={() => setDraft({ ...draft, icon })}
                  />
                  <PluginIcon icon={icon} />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
          <p className={styles.help}>
            {changed
              ? "更换网址将关闭当前视图、停用应用并取消固定。"
              : item
                ? "更改名称或图标后，需要重新打开应用。"
                : "添加后应用默认停用。请在「更多操作」中启用。"}
          </p>
          {(conflict || error) && (
            <p className={shared.error} role="alert">
              {conflict ?? error}
            </p>
          )}
        </form>
      </Dialog>
      {discard && (
        <SkillConfirmation
          deleting={false}
          busy={busy}
          onCancel={() => setDiscard(false)}
          onConfirm={close}
        />
      )}
      {rebind && item && (
        <Confirmation
          title="更换应用网址？"
          action="确认更换"
          busy={busy}
          error={conflict ?? errors.url}
          cancel={() => setRebind(undefined)}
          confirm={() => void save(rebind)}
        >
          原网址<bdi className={styles.url}>{item.binding.url}</bdi>
          新网址<bdi className={styles.url}>{rebind.url}</bdi>
          更换后将关闭 Everon 内视图、停用应用并取消固定。需要重新启用。
        </Confirmation>
      )}
    </>
  );
}
