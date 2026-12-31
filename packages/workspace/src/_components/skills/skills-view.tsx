"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@best/ui/button";
import { ManagementSwitch } from "../management";
import { FeedbackState } from "../feedback";
import { PackageImport } from "./package-import";
import { useSkillTools, type ToolCatalog } from "./use-skill-tools";
import { LockKeyhole } from "lucide-react";
import { Dialog } from "@best/ui/dialog";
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
    directory,
    tools.refresh,
    mcpManagement,
  );
  const applications = usePluginDirectory(userId, directory, plugins);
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
      {open && <SkillDrawer state={state} tools={tools} />}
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
}: {
  state: ReturnType<typeof useSkills>;
  tools: ToolCatalog;
}) {
  const { selected, creating, failure, draft, busy } = state;
  const formId = useId();
  const heading = useRef<HTMLSpanElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const [openedForCreation] = useState(creating);
  const title = creating ? "新建技能" : (selected?.name ?? "技能详情");
  const editing = creating || !!selected;

  return (
    <Dialog
      size="drawer"
      busy={busy}
      title={
        <span
          tabIndex={-1}
          className={styles.heading}
          ref={heading}
          title={title}
        >
          {title}
        </span>
      }
      closeLabel="关闭技能编辑器"
      initialFocus={openedForCreation ? name : heading}
      onClose={state.cancel}
      dismissOnBackdrop
      headerActions={
        editing && (
          <>
            <span className={styles.enabled}>
              {draft.enabled ? "已启用" : "已停用"}
            </span>
            <ManagementSwitch
              label="启用技能"
              checked={draft.enabled}
              title={
                creating ? "保存时应用此设置" : "只更新启用状态，不会调用技能"
              }
              disabled={busy}
              onCheckedChange={() => state.toggle("enabled")}
            />
          </>
        )
      }
      footer={
        editing ? (
          <>
            <span role="status" className={styles.saveStatus}>
              <LockKeyhole size={13} aria-hidden />
              {state.saved ? "已保存 · " : state.dirty ? "未保存 · " : ""}
              当前账号
            </span>
            <Button
              type="button"
              variant="outline"
              onClick={state.cancel}
              disabled={busy}
            >
              {state.saved && !state.dirty ? "完成" : "取消"}
            </Button>
            <Button
              type="submit"
              form={formId}
              disabled={busy || (!creating && !state.dirty)}
            >
              {creating ? "保存技能" : "保存更改"}
            </Button>
          </>
        ) : null
      }
    >
      {failure?.action === "toggle" && (
        <p className={styles.error} role="alert">
          {failure.message}
          {state.stale && (
            <Button variant="link" onClick={state.reload}>
              重新加载
            </Button>
          )}
        </p>
      )}
      {creating || selected ? (
        <SkillEditor
          state={state}
          tools={tools}
          formId={formId}
          nameRef={name}
        />
      ) : state.detailError ? (
        <FeedbackState
          tone="error"
          title="暂时无法加载技能"
          description={state.detailError}
          actions={<Button type="button" variant="outline" onClick={state.reload}>重试</Button>}
        />
      ) : (
        <FeedbackState tone="loading" title="正在加载技能…" />
      )}
    </Dialog>
  );
}
