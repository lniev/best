import { DirectoryAdd } from "./catalog";
import { Menu } from "@base-ui/react/menu";
import { Plus } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Import } from "lucide-react";
import { SkillResources } from "./skill-resources";
import { usePackageImport } from "./use-package-import";
import type { ToolCatalog } from "./use-skill-tools";
import styles from "./skills.module.css";

type ImportProps = {
  userId: string;
  tools: ToolCatalog;
  refreshLists: () => void;
};

export function PackageImport({
  disabled,
  onCreate,
  ...props
}: ImportProps & {
  disabled: boolean;
  onCreate: (button: HTMLButtonElement) => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <DirectoryAdd
        triggerRef={button}
        disabled={disabled}
        label="新建技能或导入技能包"
      >
        <Menu.Item
          onClick={() => {
            if (button.current) onCreate(button.current);
          }}
        >
          <Plus size={16} aria-hidden />
          新建技能
        </Menu.Item>
        <Menu.Item onClick={() => setOpen(true)}>
          <Import size={16} aria-hidden />
          导入技能包
        </Menu.Item>
      </DirectoryAdd>
      {open ? (
        <PackageDialog {...props} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

function PackageDialog({
  userId,
  tools,
  refreshLists,
  onClose,
}: ImportProps & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const directory = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const references = useRef<HTMLInputElement>(null);
  const [manual, setManual] = useState<File[]>([]);
  const heading = useId();
  const state = usePackageImport(userId, refreshLists);
  const { preview, reading, saving, done, error } = state;
  const directorySupported = "webkitdirectory" in HTMLInputElement.prototype;
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  function close() {
    state.cancel();
    if (saving) refreshLists();
    onClose();
  }

  function pick(input: HTMLInputElement | null) {
    if (!input) return;
    input.value = "";
    input.click();
  }

  return (
    <dialog
      ref={dialog}
      className={`${styles.confirm} ${styles.packageDialog}`}
      aria-labelledby={heading}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        close();
      }}
    >
      <h2 id={heading}>导入技能包</h2>
      {done ? (
        <p role="status">
          已导入当前账号，自动匹配已关闭。可在技能列表中查看。
        </p>
      ) : (
        <>
          <p>
            一起选择 SKILL.md 和可选的
            best.json，再添加引用。仅在本机预览，不安装或执行内容。只接受 UTF-8
            文本，不支持脚本、模板或压缩包。
          </p>
          <p>
            {directorySupported
              ? "也可选择与技能标识同名的文件夹，引用须放在 references/ 下。若系统不允许选择目录，请手动选择文件。"
              : "当前环境不支持目录选择，请手动选择文件。"}
            浏览器无法核实符号链接，请只选择来源可信且不含链接文件的内容。
          </p>
          <section className={styles.pickers} aria-label="选择技能文件">
            <input
              hidden
              multiple
              type="file"
              ref={files}
              onChange={(event) => {
                const selected = event.currentTarget.files;
                if (!selected?.length) return;
                setManual(selected.length <= 2 ? Array.from(selected) : []);
                void state.choose({ files: selected });
              }}
            />
            <button
              disabled={saving || reading}
              onClick={() => pick(files.current)}
            >
              选择文件
            </button>
            {directorySupported && (
              <>
                <input
                  hidden
                  multiple
                  type="file"
                  ref={directory}
                  onChange={(event) => {
                    const selected = event.currentTarget.files;
                    if (!selected?.length) return;
                    setManual([]);
                    void state.choose({ directory: selected });
                  }}
                />
                <button
                  disabled={saving || reading}
                  onClick={() => {
                    if (!directory.current) return;
                    directory.current.webkitdirectory = true;
                    pick(directory.current);
                  }}
                >
                  选择文件夹
                </button>
              </>
            )}
            {manual.length > 0 && (
              <>
                <input
                  hidden
                  multiple
                  type="file"
                  ref={references}
                  onChange={(event) => {
                    const selected = event.currentTarget.files;
                    if (selected?.length)
                      void state.choose({
                        files: manual,
                        references: selected,
                      });
                  }}
                />
                <button
                  disabled={saving || reading}
                  onClick={() => pick(references.current)}
                >
                  {preview?.draft.references?.length ? "重选引用" : "添加引用"}
                  （放入 references/）
                </button>
              </>
            )}
          </section>
          {reading && <p role="status">正在本机读取并检查文件…</p>}
          {preview && (
            <section className={styles.preview} aria-label="技能包预览">
              <h3>
                {preview.draft.name} · {preview.draft.slug}
              </h3>
              <p>
                SKILL.md{preview.manifest && " · best.json"}
                {preview.draft.sourceVersion &&
                  ` · 来源版本 ${preview.draft.sourceVersion}`}
              </p>
              <p>{preview.draft.description}</p>
              <pre>{preview.draft.instructions}</pre>
              <SkillResources
                draft={preview.draft}
                tools={tools}
                disabled={saving}
              />
              <p>
                确认后将上述技能内容、引用和工具声明上传到当前账号，启用技能并关闭自动匹配。使用时指令和按需读取的引用会发给会话模型。请先核对敏感信息。
              </p>
            </section>
          )}
          {saving && (
            <p role="status">正在导入，停止请求后仍需核对技能列表。</p>
          )}
          {error && (
            <p role="alert" className={styles.error}>
              {error}
            </p>
          )}
        </>
      )}
      <div>
        <button onClick={close}>
          {done ? "关闭" : saving ? "停止请求" : "取消"}
        </button>
        {preview && (
          <button
            className={styles.primary}
            disabled={saving || reading}
            onClick={state.confirm}
          >
            确认导入
          </button>
        )}
      </div>
    </dialog>
  );
}
