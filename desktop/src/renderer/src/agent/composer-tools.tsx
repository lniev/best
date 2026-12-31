import { Button } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { AttachmentMenu } from "@best/workspace/context";
import { ManagementSelect } from "@best/workspace/management";
import { Popover } from "@best/ui/popover";
import type {
  AgentEffort,
  LocalAgentBridge,
  LocalProject,
  LocalTask,
} from "@best/desktop-sdk";
import { Clock3, FilePlus2, Paperclip, Layers, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { PermissionMenu, type SessionPermissions } from "./permission-menu";
import folders from "./context/folders.module.css";
import { linkedFolders } from "./context/attachments";
import { FileTree } from "../review/file-tree";
import review from "../review/review.module.css";
import styles from "./composer-tools.module.css";

export type RunSettings = {
  effort?: AgentEffort;
  fast?: boolean;
  permission: NonNullable<LocalTask["permission"]>;
};
type SharedTools = {
  project: LocalProject;
  options: Pick<RunSettings, "permission">;
  permissions: SessionPermissions;
  selectPermission(permission: RunSettings["permission"]): void;
  attach(): void;
  skills(): void;
  contextUsage: ReactNode;
  disabled: boolean;
  modelPicker: ReactNode;
};

type MainTools = SharedTools & {
  side?: false;
  projects?: readonly LocalProject[];
  delay: string;
  canDelay: boolean;
  schedule(value: string): void;
  review: LocalAgentBridge["review"];
  insert(path: string, folderId?: string): void;
};

type Props = MainTools | (SharedTools & {
  side: true;
  reading: boolean;
  agentAvailable: boolean;
});

function AddMenu({ props, close }: { props: Props; close(transferFocus?: boolean): void }) {
  const [page, select] = useState<"files" | "timer">();
  const [folderId, choose] = useState<string>();
  if (!props.side && page === "files" && !props.project.projectless) {
    const linked = linkedFolders(props.project, props.projects);
    const source = folderId ? linked.find(folder => folder.id === folderId) : props.project;
    return (
      <>
        <Popover.Title>引用项目文件</Popover.Title>
        {(linked.length > 0 || folderId) && (
          <label>
            文件夹
            <ManagementSelect
              value={source?.id ?? ""}
              onChange={event => choose(event.target.value === props.project.id ? undefined : event.target.value)}
            >
              {!source && <option value="" disabled>请重新选择</option>}
              <option value={props.project.id}>{props.project.name}（当前）</option>
              {linked.map(folder => <option value={folder.id} key={folder.id}>{folder.name}</option>)}
            </ManagementSelect>
          </label>
        )}
        <p>{!source?.authorized
          ? "文件夹已移出项目或授权失效，请重新选择。"
          : folderId
            ? "仅发送不超过 32768 字符的文本，工作目录保持不变。"
            : "小型文本会随任务发送，超过 32768 字符的文件只引用路径。"}</p>
        {source?.authorized && <div className={review.review + " " + folders.tree}>
          <FileTree
            key={source.id}
            context={{
              project: source,
              review: props.review,
              active: true,
              fileVersion: "",
            }}
            revision={0}
            onOpen={(target) => {
              close();
              props.insert(target.path, folderId);
            }}
          />
        </div>}
      </>
    );
  }
  if (!props.side && page === "timer") return <Timer {...props} close={close} />;
  return (
    <>
      <Button variant="ghost"
        type="button"
        onClick={() => {
          close();
          props.attach();
        }}
      >
        <Paperclip aria-hidden />
        添加图片或文本文件
      </Button>
      {!props.side && !props.project.projectless && <Button variant="ghost" type="button" onClick={() => select("files")}>
        <FilePlus2 aria-hidden />
        引用项目文件
      </Button>}
      <Button variant="ghost"
        type="button"
        disabled={props.side && !props.agentAvailable}
        onClick={() => {
          close(true);
          props.skills();
        }}
      >
        <Layers aria-hidden />
        选择技能
      </Button>
      {!props.side && <Button variant="ghost"
        type="button"
        disabled={!props.canDelay}
        onClick={() => select("timer")}
      >
        <Clock3 aria-hidden />
        延时执行
      </Button>}
    </>
  );
}

function Timer({ schedule, delay, close }: MainTools & { close(): void }) {
  const [value, change] = useState(delay || "15");
  const valid = /^[1-9]\d{0,3}$/.test(value) && Number(value) <= 1440;
  function apply(next: string) {
    schedule(next);
    close();
  }
  return (
    <>
      <Popover.Title>延时执行</Popover.Title>
      <div className={styles.options}>
        {[5, 15, 30, 60].map((n) => (
          <Button variant="ghost"
            type="button"
            key={n}
            aria-pressed={value === String(n)}
            onClick={() => change(String(n))}
          >
            {n} 分
          </Button>
        ))}
      </div>
      <label>
        <Input
          aria-label="延迟分钟数"
          inputMode="numeric"
          value={value}
          maxLength={4}
          onChange={(e) => change(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (valid && !e.repeat && !e.nativeEvent.isComposing && e.keyCode !== 229) apply(value);
            }
          }}
        />
        分钟后执行
      </label>
      <p>
        {valid ? "预约期间请保持应用运行。" : "请输入 1 至 1440 之间的整数。"}
      </p>
      <div className={styles.actions}>
        <Button variant="ghost" type="button" onClick={() => apply("")}>
          立即执行
        </Button>
        <Button
          type="button"
          disabled={!valid}
          onClick={() => apply(value)}
        >
          设置延时
        </Button>
      </div>
    </>
  );
}

export function ComposerTools(props: Props) {
  const { project, disabled, side = false } = props;
  return (
    <div className={styles.tools}>
      <AttachmentMenu
        label={side ? "添加到侧边聊天" : "添加到任务"}
        disabled={disabled || !project.authorized || (props.side === true && props.reading)}
      >
        {(close) => <AddMenu props={props} close={close} />}
      </AttachmentMenu>
      {project.projectless ? (
        <span title="无项目会话只读，不访问项目目录">{side ? "只读" : "无项目 · 只读"}</span>
      ) : <PermissionMenu
        side={side}
        {...props.permissions}
        value={props.options.permission}
        select={props.selectPermission}
        disabled={disabled || !project.authorized || (props.side === true && !props.agentAvailable)}
      />}
      {!props.side && props.delay && (
        <Button variant="ghost"
          type="button"
          className={styles.delay}
          onClick={() => props.schedule("")}
          title="取消延时"
          aria-label="取消延时"
        >
          <Clock3 aria-hidden />
          {props.delay} 分<X />
        </Button>
      )}
      {props.contextUsage}
      {props.modelPicker}
    </div>
  );
}
