/// <reference types="vite/client" />
import { Button } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { useId, useState } from "react";
import type { LocalProject, LocalSnapshot } from "@best/desktop-sdk";
import type { Action } from "./client";
import styles from "./panel.module.css";

type Controls = {
  disabled: boolean;
  send(action: Action): Promise<LocalSnapshot | undefined>;
};

type PluginGrant = NonNullable<LocalProject["pluginGrants"]>[number];
type PluginAction = PluginGrant["actions"][number];

const pluginActions: Record<PluginAction, string> = {
  "browser.open": "打开浏览器",
  "browser.read": "读取浏览器",
  "terminal.run": "运行终端命令",
  "services.list": "查看服务列表",
  "services.logs": "查看服务日志",
  "services.restart": "重启服务",
  "files.list": "查看文件列表",
  "files.read": "读取文件",
  "files.write": "写入文件",
};

function PluginGrants({
  grants,
  blocked,
  revoking,
  onRevoke,
}: {
  grants: PluginGrant[];
  blocked: boolean;
  revoking: boolean;
  onRevoke(installationId: string, action?: PluginAction): void;
}) {
  return (
    <details className={styles.grants}>
      <summary>插件权限</summary>
      <ul>
        {grants.map((grant) => (
          <li key={grant.installationId}>
            <bdi>{grant.name || grant.installationId}</bdi>
            <div>
              {grant.actions.map((action) => (
                <Button variant="outline" size="xs"
                  key={action}
                  type="button"
                  disabled={blocked || revoking}
                  aria-label={`撤销「${grant.name || grant.installationId}」的${pluginActions[action] ?? action}权限`}
                  title={`撤销${pluginActions[action] ?? action}权限`}
                  onClick={() => onRevoke(grant.installationId, action)}
                >
                  撤销{pluginActions[action]}
                </Button>
              ))}
              {grant.actions.length > 0 && (
                <Button variant="destructive" size="xs"
                  type="button"
                  disabled={blocked || revoking}
                  aria-label={`撤销「${grant.name || grant.installationId}」的全部插件权限`}
                  onClick={() => onRevoke(grant.installationId)}
                >
                  全部撤销
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ProjectSettings({
  project,
  conversationId,
  withBranches,
  disabled,
  pending,
  busy,
  send,
  close,
  removed,
}: Controls & {
  project: LocalProject;
  conversationId?: string;
  withBranches?: boolean;
  pending: boolean;
  busy: boolean;
  close(): void;
  removed(result: LocalSnapshot): void;
}) {
  const [alias, setAlias] = useState(project.alias ?? "");
  const [revoke, setRevoke] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const projectId = project.id;
  const nameHint = useId();
  const invalid = /[\p{Cc}\p{Cf}\p{Cs}]/u.test(alias);
  const grants = project.pluginGrants ?? [];
  const hasGrants = grants.some((grant) => grant.actions.length > 0);

  if (revoke && project.authorized)
    return (
      <section className={styles.issue} role="alert">
        <p>
          将停止「<bdi>{project.alias || project.name}</bdi>
          」的任务和终端并收回文件访问权限。项目、会话和修改记录仍保存在本机。重启后仍为只读，直到你再次授权。
        </p>
        <Button variant="ghost" disabled={disabled} onClick={() => setRevoke(false)}>
          取消
        </Button>
        <Button variant="destructive"
          disabled={disabled}
          onClick={async () => {
            const next = await send({ op: "revoke", projectId });
            if (
              next &&
              !next.projects.find((item) => item.id === projectId)?.authorized
            )
              close();
          }}
        >
          确认撤销
        </Button>
      </section>
    );

  return (
    <section className={styles.settings} aria-label="项目设置">
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (invalid || disabled) return;
          const next = await send({
            op: "rename",
            projectId,
            alias: alias.trim(),
          });
          if (next) close();
        }}
      >
        <Input
          aria-invalid={invalid || undefined}
          aria-describedby={nameHint}
          aria-label="项目别名"
          placeholder={project.name}
          value={alias}
          disabled={disabled}
          maxLength={60}
          onChange={(event) => setAlias(event.target.value)}
        />
        <Button size="sm" type="submit"
          disabled={
            disabled || invalid || alias.trim() === (project.alias ?? "")
          }
        >
          保存别名
        </Button>
        <Button variant="ghost" size="sm" type="button" onClick={close}>
          关闭
        </Button>
      </form>
      <p id={nameHint} role={invalid ? "alert" : undefined}>
        {invalid ? (
          "别名不能包含控制字符。"
        ) : (
          <>
            留空恢复原名「<bdi>{project.name}</bdi>
            」。移除仅删除本机记录，保留项目文件。
          </>
        )}
      </p>
      <div>
        {project.authorized && (
          <Button variant="ghost" size="sm" disabled={disabled} onClick={() => setRevoke(true)}>
            撤销授权
          </Button>
        )}
        {conversationId && (
          <Button variant="destructive" size="sm"
            disabled={disabled || pending || busy}
            onClick={async () => {
              const next = await send(
                withBranches
                  ? {
                      op: "removeConversation",
                      conversationId,
                      includeDescendants: true as const,
                    }
                  : { op: "removeConversation", conversationId },
              );
              if (
                next &&
                !next.tasks.some(
                  (task) => task.conversationId === conversationId,
                ) &&
                !next.branches?.some(
                  (branch) => branch.id === conversationId,
                )
              )
                removed(next);
            }}
          >
            {withBranches ? "删除会话及分支" : "删除当前会话"}
          </Button>
        )}
        <Button variant="destructive" size="sm"
          className={styles.remove}
          disabled={disabled || busy}
          onClick={async () => {
            const next = await send({ op: "remove", projectId });
            if (next && !next.projects.some((item) => item.id === projectId))
              removed(next);
          }}
        >
          移除项目
        </Button>
      </div>
      {hasGrants && (
        <PluginGrants
          grants={grants.filter((grant) => grant.actions.length > 0)}
          blocked={disabled}
          revoking={revoking}
          onRevoke={async (installationId, action) => {
            if (disabled || revoking) return;
            setRevoking(true);
            try {
              const base = { op: "clearPluginGrant" as const, projectId, installationId };
              await send(action ? { ...base, action } : base);
            } finally {
              setRevoking(false);
            }
          }}
        />
      )}
    </section>
  );
}
