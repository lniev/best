"use client";

import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { PackageImport } from "./package-import";
import { useSkillTools, type ToolCatalog } from "./use-skill-tools";
import { X } from "lucide-react";
import { useMcpDirectory } from "../mcp/mcp-directory";
import type { McpManagement } from "../mcp/mcp-management";
import type { PluginManagement } from "../plugins/plugin-management";
import { usePluginDirectory } from "../plugins/plugin-directory";
import { SkillConfirmation } from "./skill-confirmation";
import { SkillDirectory, type SkillDirectoryProps } from "./skill-directory";
import { SkillEditor } from "./skill-editor";
import { SkillImport } from "./skill-import";
import { useLocalSkills } from "../../_hooks/use-local-skills";
import { useSkills } from "./use-skills";
import styles from "./skills.module.css";

type SkillsViewProps = {
  userId: string;
  light: boolean;
  mobile: boolean;
  mcp?: SkillDirectoryProps["mcp"];
  mcpManagement?: McpManagement;
  plugins?: PluginManagement;
  pluginVisit?: number;
  pluginReturn?: { readonly current: "plugins" | "apps" };
  renderCaption?: SkillDirectoryProps["renderCaption"];
};

export function SkillsView(props: SkillsViewProps) {
  return <AccountSkills key={props.userId} {...props} />;
}

function AccountSkills({
  userId,
  light,
  mobile,
  mcp,
  mcpManagement,
  plugins,
  pluginVisit,
  pluginReturn,
  renderCaption,
}: SkillsViewProps) {
  const state = useSkills(userId);
  const localSkills = useLocalSkills();
  const tools = useSkillTools(userId);
  const { selectedId, creating, confirmation, failure, busy } = state;
  const open = creating || !!selectedId;
  const directory = useRef<HTMLElement>(null);
  const managed = useMcpDirectory(
    userId,
    mobile,
    directory,
    tools.refresh,
    mcpManagement,
  );
  const applications = usePluginDirectory(userId, mobile, directory, plugins);
  const trigger = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (open || confirmation || busy || !trigger.current) return;
    const frame = requestAnimationFrame(() => {
      const button = trigger.current;
      trigger.current = null;
      const target =
        button?.isConnected && !button.disabled ? button : directory.current;
      target?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, confirmation, busy]);

  useEffect(() => {
    if (!state.dirty && !busy) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [state.dirty, busy]);

  const localImport = (
    <SkillImport
      userId={userId}
      disabled={busy}
      refreshLists={state.refreshLists}
    />
  );
  return (
    <div
      className={styles.view}
      data-light={light}
      data-caption={renderCaption ? "" : undefined}
    >
      <SkillDirectory
        renderCaption={renderCaption}
        localSkills={localSkills.available ? localSkills : undefined}
        state={state.list}
        disabled={busy}
        onSearch={state.setSearch}
        scrollRef={directory}
        mcp={managed ?? mcp}
        plugins={applications}
        pluginVisit={pluginVisit}
        pluginReturn={pluginReturn}
        onSelect={(id, button) => {
          trigger.current = button;
          state.select(id);
        }}
        onAction={(skill, action, button) => {
          trigger.current = button;
          void state.directoryAction(skill, action);
        }}
        importSlot={
          <PackageImport
            userId={userId}
            disabled={busy}
            tools={tools}
            refreshLists={state.refreshLists}
            onCreate={(button) => {
              trigger.current = button;
              state.select(null);
            }}
          />
        }
        notice={
          <>
            {localImport}
            {!open && failure?.action === "toggle" && (
              <p role="alert" className={styles.error}>
                {failure.message}
              </p>
            )}
          </>
        }
      />
      {open && <SkillDrawer state={state} tools={tools} mobile={mobile} />}
      {confirmation && (
        <SkillConfirmation
          deleting={confirmation.kind === "delete"}
          busy={busy}
          name={
            confirmation.kind === "delete"
              ? `${confirmation.skill.name} · ${confirmation.skill.slug}`
              : undefined
          }
          error={failure?.action === "delete" ? failure.message : undefined}
          onCancel={state.dismiss}
          onConfirm={() => void state.confirm()}
        />
      )}
    </div>
  );
}

function SkillDrawer({
  state,
  tools,
  mobile,
}: {
  state: ReturnType<typeof useSkills>;
  tools: ToolCatalog;
  mobile: boolean;
}) {
  const { selected, creating, failure, draft, busy } = state;
  const drawer = useRef<HTMLDialogElement>(null);
  const focusName = useRef(creating);
  const heading = useId();
  const title = creating ? "新建技能" : (selected?.name ?? "技能详情");

  useLayoutEffect(() => {
    const element = drawer.current!;
    element.showModal();
    if (focusName.current)
      element.querySelector<HTMLInputElement>('input[name="name"]')?.focus();
    else element.querySelector<HTMLElement>("h1")?.focus();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={drawer}
      className={styles.drawer}
      data-mobile={mobile}
      aria-labelledby={heading}
      onCancel={(event) => {
        event.preventDefault();
        state.cancel();
      }}
      onClick={(event) => {
        if (
          event.target === event.currentTarget &&
          event.clientX < event.currentTarget.getBoundingClientRect().left
        )
          state.cancel();
      }}
    >
      <header className={styles.header}>
        <h1 id={heading} title={title} tabIndex={-1}>
          {title}
        </h1>
        {(creating || selected) && (
          <button
            role="switch"
            aria-label="启用技能"
            aria-checked={draft.enabled}
            className={styles.toggle}
            title={
              creating ? "保存时应用此设置" : "只更新启用状态，不会调用技能"
            }
            disabled={busy}
            onClick={() => state.toggle("enabled")}
          >
            {draft.enabled ? "已启用" : "已停用"}
            <span aria-hidden />
          </button>
        )}
        <button
          className={styles.icon}
          aria-label="关闭技能编辑器"
          title="关闭"
          disabled={busy}
          onClick={state.cancel}
        >
          <X aria-hidden />
        </button>
      </header>
      {failure?.action === "toggle" && (
        <p className={styles.error} role="alert">
          {failure.message}
          {state.stale && <button onClick={state.reload}>重新加载</button>}
        </p>
      )}
      {creating || selected ? (
        <div className={styles.scroll}>
          <SkillEditor state={state} tools={tools} />
        </div>
      ) : state.detailError ? (
        <section className={styles.empty}>
          <p role="alert">{state.detailError}</p>
          <button className={styles.primary} onClick={state.reload}>
            重试
          </button>
        </section>
      ) : (
        <section className={styles.empty} role="status">
          正在加载技能…
        </section>
      )}
    </dialog>
  );
}
