/// <reference types="vite/client" />
import { Button } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { ManagementSelect } from "@best/workspace/management";
import { useId, useState } from "react";
import { Folder, FolderPlus } from "lucide-react";
import type { LocalProject, LocalSnapshot } from "@best/desktop-sdk";
import type { Action } from "./client";
import styles from "./panel.module.css";
import { recentProjects } from "./selection";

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
  projects,
  openFolder,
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
  projects: LocalProject[];
  openFolder(id: string): void;
  conversationId?: string;
  withBranches?: boolean;
  pending: boolean;
  busy: boolean;
  close(): void;
  removed(result: LocalSnapshot): void;
}) {
  const folders = recentProjects(projects.filter(item =>
    project.workspaceId ? item.workspaceId === project.workspaceId : item.id === project.id,
  ));
  const others = recentProjects(projects.filter(item => !item.projectless &&
    !folders.some(folder => folder.id === item.id)));
  const name = project.workspaceName ?? project.alias ?? project.name;
  const [alias, setAlias] = useState(name);
  const [attach, setAttach] = useState("");
  const chosen = others.find(item => item.id === attach);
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
            op: "renameWorkspace",
            projectId,
            name: alias.trim(),
          });
          if (next) close();
        }}
      >
        <Input
          aria-invalid={invalid || undefined}
          aria-describedby={nameHint}
          aria-label="项目名称"
          placeholder={folders[0]?.alias || folders[0]?.name}
          value={alias}
          disabled={disabled}
          maxLength={60}
          onChange={(event) => setAlias(event.target.value)}
        />
        <Button size="sm" type="submit"
          disabled={
            disabled || invalid || alias.trim() === name
          }
        >
          保存名称
        </Button>
        <Button variant="ghost" size="sm" type="button" onClick={close}>
          关闭
        </Button>
      </form>
      <p id={nameHint} role={invalid ? "alert" : undefined}>
        {invalid ? (
          "名称不能包含控制字符。"
        ) : (
          <>
            新会话默认在主目录启动。切换主目录不会移动已有会话。
          </>
        )}
      </p>
      <section className={styles.projectFolders} aria-label="项目文件夹">
        <header>
          <strong>文件夹</strong>
          <Button variant="ghost" size="sm" type="button" disabled={disabled}
            onClick={() => void send({ op: "addProjectFolder", projectId })}>
            <FolderPlus size={14} aria-hidden /> 添加文件夹
          </Button>
        </header>
        {folders.map((folder, index) => (
          <div key={folder.id} className={styles.folderRow}>
            <Folder size={14} aria-hidden />
            <Button variant="ghost" size="sm" type="button" title={folder.name}
              aria-current={folder.id === projectId || undefined}
              disabled={disabled || folder.id === projectId}
              onClick={() => openFolder(folder.id)}>
              <bdi>{folder.alias || folder.name}</bdi>
              {folder.id === projectId && folders.length > 1 && <small>当前</small>}
            </Button>
            {!folder.authorized && (
              <Button variant="ghost" size="xs" type="button" disabled={disabled}
                onClick={() => void send({ op: "grant", projectId: folder.id })}>授权</Button>
            )}
            {index === 0 ? <span>主目录</span> : (
              <Button variant="ghost" size="xs" type="button" disabled={disabled}
                onClick={() => void send({ op: "setPrimaryFolder", projectId: folder.id })}>
                设为主目录
              </Button>
            )}
            {folders.length > 1 && (
              <Button variant="ghost" size="xs" type="button" disabled={disabled}
                title="保留文件和会话，拆成独立项目"
                onClick={() => void send({ op: "detachProjectFolder", projectId: folder.id })}>
                拆分
              </Button>
            )}
          </div>
        ))}
        {others.length > 0 && (
          <div className={styles.attachFolder}>
            <ManagementSelect aria-label="从其他项目移入文件夹" value={chosen?.id ?? ""}
              disabled={disabled} onChange={event => setAttach(event.currentTarget.value)}>
              <option value="">从其他项目移入文件夹…</option>
              {others.map(folder => (
                <option key={folder.id} value={folder.id}>
                  {folder.workspaceName && folder.workspaceName !== (folder.alias || folder.name)
                    ? folder.workspaceName + " / " : ""}
                  {folder.alias || folder.name}
                </option>
              ))}
            </ManagementSelect>
            <Button variant="outline" size="sm" type="button" disabled={!chosen || disabled} title="该文件夹和已有会话将一起移入当前项目"
              onClick={async () => {
                if (!chosen) return;
                const next = await send({ op: "addProjectFolder", projectId, folderId: chosen.id });
                if (next) setAttach("");
              }}>移入</Button>
          </div>
        )}
      </section>
      <div>
        {project.authorized && (
          <Button variant="ghost" size="sm" disabled={disabled} onClick={() => setRevoke(true)}>
            {folders.length > 1 ? "撤销当前文件夹授权" : "撤销授权"}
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
          {folders.length > 1 ? "移除当前文件夹及会话" : "移除项目"}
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
