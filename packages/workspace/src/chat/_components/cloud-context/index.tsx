import { Button, IconButton } from "@best/ui/button";
import { AttachmentMenu } from "./attachment-menu";
import type { CloudAttachment } from "@best/contracts";
import {
  FolderOpen,
  Gauge,
  Layers,
  Library,
  Paperclip,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useMemo, useRef, useState, type RefObject } from "react";
import { FileLibrary } from "../file-library";
import { attachmentIssue } from "./attachments";
import { ContextChips } from "./chips";
import { directoryReference, fileReference, indexFolder } from "./folder";
import { useFileIntake } from "./intake";
import { usePicker, type Command, type Reference } from "./picker";
import styles from "./cloud.module.css";

export type { Command } from "./picker";

export const usageCommand = {
  name: "usage",
  label: "使用情况",
  description: "查看上下文用量与本轮消耗",
  icon: Gauge,
};

type Props = {
  items: CloudAttachment[];
  change(next: CloudAttachment[]): void;
  owner: string;
  disabled: boolean;
  field: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  edit(text: string): void;
  commands?: Command[];
  temporary?: boolean;
  conversationId?: string;
  openSkills?: () => void;
  openTools?: () => void;
};

type Folder = {
  owner: string;
  version: number;
  index: ReturnType<typeof indexFolder>;
};

function CloudTools({
  files,
  browse,
  disabled,
  folder,
  openSkills,
  openTools,
  openLibrary,
}: {
  files(): void;
  browse(): void;
  openLibrary(): void;
  disabled: boolean;
  folder: boolean;
} & Pick<Props, "openSkills" | "openTools">) {
  return (
    <AttachmentMenu label="添加附件或引用" disabled={disabled}
      title={openTools ? "添加附件、技能或工具" : openSkills ? "添加附件或技能" : "添加附件"}
    >
      {close => (
        <>
          <Button variant="ghost"
            type="button"
            onClick={() => {
              close();
              files();
            }}
          >
            <Paperclip aria-hidden />
            添加图片或文本文件
          </Button>
          <Button variant="ghost"
            type="button"
            aria-haspopup="dialog"
            onClick={() => {
              close(true);
              openLibrary();
            }}
          >
            <Library aria-hidden />
            从文件库添加
          </Button>
          <Button variant="ghost"
            type="button"
            onClick={() => {
              close();
              browse();
            }}
          >
            <FolderOpen aria-hidden />
            {folder ? "更换本地文件夹" : "选择本地文件夹"}
          </Button>
          <p>
            文件夹仅在本机索引。输入 @
            搜索，选中文件会附上内容，选中目录只附上相对路径。
          </p>
          {(openSkills || openTools) && (
            <div className={styles.pickers}>
              {openSkills && (
                <Button variant="ghost"
                  type="button"
                  onClick={() => {
                    close(true);
                    openSkills();
                  }}
                >
                  <Layers aria-hidden />
                  选择技能
                  <span aria-hidden>/skills</span>
                </Button>
              )}
              {openTools && (
                <Button variant="ghost"
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => {
                    close(true);
                    openTools?.();
                  }}
                >
                  <Wrench aria-hidden />
                  选择工具
                  <span aria-hidden>/mcp</span>
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </AttachmentMenu>
  );
}

function folderInput(input: HTMLInputElement | null) {
  input?.setAttribute("webkitdirectory", "");
}

export function useCloudContext({
  owner,
  field,
  items,
  change,
  disabled,
  draft,
  edit,
  commands = [],
  temporary,
  conversationId,
  openSkills,
  openTools,
}: Props) {
  const folder = useRef<HTMLInputElement>(null);
  const version = useRef(0);
  const [selected, select] = useState<Folder>();
  if (selected && owner !== selected.owner) select(undefined);
  const index = selected?.owner === owner ? selected.index : undefined;
  const [libraryOwner, setLibraryOwner] = useState<string>();
  if (libraryOwner !== undefined && (disabled || owner !== libraryOwner))
    setLibraryOwner(undefined);
  const library = !disabled && libraryOwner === owner;
  const restoreFocus = useCallback(() => {
    const input = field.current;
    requestAnimationFrame(() => {
      if (input !== field.current || !input?.isConnected) return;
      if (document.activeElement === document.body) input.focus();
    });
  }, [field]);
  const closeLibrary = useCallback(() => {
    setLibraryOwner(undefined);
    restoreFocus();
  }, [restoreFocus]);
  const intake = useFileIntake({
    owner,
    field,
    items,
    images: true,
    disabled,
    append: (added) => change([...items, ...added]),
  });
  const browse = useCallback(() => folder.current?.click(), []);
  const bridge = useMemo(
    () => ({
      async searchContext(_projectId: string, query: string) {
        return index?.search(query) ?? [];
      },
    }),
    [index],
  );
  const add = (entry: Reference) => {
    if (!index || intake.pending || disabled) return false;
    if (entry.kind === "directory") {
      const next = [...items, directoryReference(entry.path)];
      const issue = attachmentIssue(next, true);
      if (issue) {
        intake.warn(issue);
        return false;
      }
      change(next);
      intake.warn("");
      return true;
    }
    const file = index.files.get(entry.path);
    if (!file) return false;
    void intake.read([file], (attachment) =>
      fileReference(entry.path, attachment),
    );
    return true;
  };
  const picker = usePicker(
    {
      owner,
      field,
      bridge,
      draft,
      edit,
      commands,
      disabled,
      requestFolder: index ? undefined : browse,
    },
    String(selected?.version ?? "local"),
    add,
  );
  return {
    beforeInput: (
      <>
        <input
          type="file"
          key={owner}
          aria-label="索引本地文件夹"
          hidden
          multiple
          disabled={disabled}
          ref={(node) => {
            folder.current = node;
            folderInput(node);
          }}
          onChange={(event) => {
            const files = event.currentTarget.files;
            if (!files?.length || disabled) return;
            const next = indexFolder(files);
            event.currentTarget.value = "";
            if (!next.files.size) {
              intake.warn("此文件夹中没有可引用的普通文件。");
              return;
            }
            select({ owner, index: next, version: ++version.current });
            intake.warn("");
            // A native folder picker may leave the textarea focused. Reopen
            // the original @ query even if Chromium omitted a focus event.
            const target = event.currentTarget;
            const input = field.current;
            if (input === document.activeElement) input?.blur();
            requestAnimationFrame(() => {
              if (target === folder.current && input === field.current)
                input?.focus();
            });
          }}
        />
        {picker.menu}
        {index && (
          <div className={styles.index}>
            <FolderOpen aria-hidden />
            <bdi title={index.root}>{index.root}</bdi>
            <span>
              本机索引{index.truncated ? "（部分）" : ""} · 输入 @ 引用
            </span>
            <IconButton
              type="button"
              title="移除本地索引，保留已添加附件"
              aria-label="移除本地索引"
              onClick={() => select(undefined)}
            >
              <X aria-hidden />
            </IconButton>
          </div>
        )}
        {items.length > 0 && (
          <>
            <ContextChips
              key={owner}
              projectId={owner}
              items={items}
              disabled={disabled}
              remove={(i) => {
                change(items.filter((_, n) => i !== n));
                intake.warn("");
              }}
            />
            <p className={styles.note}>
              {temporary
                ? "附件仅用于本次临时聊天，不保存到文件库。"
                : "发送后会保存到文件库，后续可在本对话直接追问。"}
            </p>
          </>
        )}
        {intake.beforeInput}
        {library && (
          <FileLibrary
            key="library"
            existing={items}
            conversationId={temporary ? undefined : conversationId || undefined}
            onClose={closeLibrary}
            onAttach={(files) => {
              if (disabled || intake.pending) return;
              const next = [...items, ...files];
              const issue = attachmentIssue(next, true);
              if (issue) {
                intake.warn(issue);
                return;
              }
              change(next);
              intake.warn("");
            }}
          />
        )}
      </>
    ),
    tools: (
      <CloudTools
        key={owner}
        disabled={disabled || intake.pending}
        files={intake.pickFiles}
        browse={browse}
        openLibrary={() => setLibraryOwner(owner)}
        folder={!!index}
        openSkills={openSkills}
        openTools={openTools}
      />
    ),
    pending: intake.pending,
    dropProps: intake.dropProps,
    textareaProps: { ...picker.textareaProps, onPaste: intake.onPaste },
    onKeyDown: picker.onKeyDown,
    menuOpen: picker.menuOpen,
  };
}
