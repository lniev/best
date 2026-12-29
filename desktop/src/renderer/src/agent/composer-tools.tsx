import { Popover } from "@base-ui/react/popover";
import type {
  AgentEffort,
  LocalAgentBridge,
  LocalProject,
  LocalTask,
} from "@best/desktop-sdk";
import { Clock3, FilePlus2, Paperclip, Layers, Plus, X } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { PermissionMenu, type SessionPermissions } from "./permission-menu";
import { FileTree } from "../review/file-tree";
import review from "../review/review.module.css";
import styles from "./composer-tools.module.css";

export type RunSettings = {
  effort?: AgentEffort;
  fast?: boolean;
  permission: NonNullable<LocalTask["permission"]>;
};
type Props = {
  project: LocalProject;
  options: RunSettings;
  permissions: SessionPermissions;
  selectPermission(permission: RunSettings["permission"]): void;
  attach(): void;
  skills(): void;
  contextUsage: ReactNode;
  disabled: boolean;
  modelPicker: ReactNode;
  delay: string;
  canDelay: boolean;
  schedule(value: string): void;
  review: LocalAgentBridge["review"];
  insert(path: string): void;
};

function Control({
  title,
  icon,
  disabled,
  children,
}: {
  title: string;
  icon: ReactNode;
  disabled?: boolean;
  children(close: () => void): ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  return (
    <div className={styles.control} ref={host}>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger
          type="button"
          className={styles.trigger}
          disabled={disabled}
          aria-label={title}
          title={title}
        >
          {icon}
        </Popover.Trigger>
        <Popover.Portal container={host}>
          <Popover.Positioner
            anchor={() =>
              host.current?.closest('[aria-label="编辑消息"]') ?? null
            }
            positionMethod="fixed"
            side="top"
            align="start"
            sideOffset={10}
            collisionPadding={12}
            className={styles.position}
          >
            <Popover.Popup className={styles.popup} aria-label={title}>
              {children(() => setOpen(false))}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}

function AddMenu({ props, close }: { props: Props; close(): void }) {
  const [page, select] = useState<"files" | "timer">();
  if (page === "files")
    return (
      <>
        <Popover.Title>引用项目文件</Popover.Title>
        <p>小型文本会随任务发送，超过 32768 字符的文件只引用路径。</p>
        <div className={review.review + " " + styles.files}>
          <FileTree
            context={{
              project: props.project,
              review: props.review,
              active: true,
              fileVersion: "",
            }}
            revision={0}
            onOpen={(target) => {
              close();
              props.insert(target.path);
            }}
          />
        </div>
      </>
    );
  if (page === "timer") return <Timer {...props} close={close} />;
  return (
    <>
      <button
        type="button"
        onClick={() => {
          close();
          props.attach();
        }}
      >
        <Paperclip />
        添加图片和文件
      </button>
      <button type="button" onClick={() => select("files")}>
        <FilePlus2 />
        引用项目文件
      </button>
      <button
        type="button"
        onClick={() => {
          close();
          props.skills();
        }}
      >
        <Layers />
        选择技能
      </button>
      <button
        type="button"
        disabled={!props.canDelay}
        onClick={() => select("timer")}
      >
        <Clock3 />
        延时执行
      </button>
    </>
  );
}

function Timer({ schedule, delay, close }: Props & { close(): void }) {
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
          <button
            type="button"
            key={n}
            aria-pressed={value === String(n)}
            onClick={() => change(String(n))}
          >
            {n} 分
          </button>
        ))}
      </div>
      <label>
        <input
          aria-label="延迟分钟数"
          inputMode="numeric"
          value={value}
          maxLength={4}
          onChange={(e) => change(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (valid && !e.nativeEvent.isComposing) apply(value);
            }
          }}
        />
        分钟后执行
      </label>
      <p>
        {valid ? "预约期间请保持应用运行。" : "请输入 1 至 1440 之间的整数。"}
      </p>
      <div className={styles.options}>
        <button type="button" onClick={() => apply("")}>
          立即执行
        </button>
        <button
          type="button"
          className={styles.confirm}
          disabled={!valid}
          onClick={() => apply(value)}
        >
          设置延时
        </button>
      </div>
    </>
  );
}

export function ComposerTools(props: Props) {
  const { project, disabled, delay } = props;
  return (
    <div className={styles.tools}>
      <Control
        title="添加到任务"
        icon={<Plus />}
        disabled={disabled || !project.authorized}
      >
        {(close) => <AddMenu props={props} close={close} />}
      </Control>
      <PermissionMenu
        {...props.permissions}
        value={props.options.permission}
        select={props.selectPermission}
        disabled={disabled || !project.authorized}
      />
      {delay && (
        <button
          type="button"
          className={styles.delay}
          onClick={() => props.schedule("")}
          title="取消延时"
          aria-label="取消延时"
        >
          <Clock3 />
          {delay} 分<X />
        </button>
      )}
      {props.contextUsage}
      {props.modelPicker}
    </div>
  );
}
