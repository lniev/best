import { DirectoryAdd } from "./catalog";
import { Menu } from "@best/ui/menu";
import { Button } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { useRef, useState, type RefObject } from "react";
import { Import, Plus } from "lucide-react";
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
        <PackageDialog
          {...props}
          returnFocus={button}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function PackageDialog({
  userId,
  tools,
  refreshLists,
  onClose,
  returnFocus,
}: ImportProps & {
  onClose: () => void;
  returnFocus: RefObject<HTMLButtonElement | null>;
}) {
  const directory = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const references = useRef<HTMLInputElement>(null);
  const [manual, setManual] = useState<File[]>([]);
  const state = usePackageImport(userId, refreshLists);
  const { preview, reading, saving, done, error } = state;
  const directorySupported = "webkitdirectory" in HTMLInputElement.prototype;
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
    <Dialog
      title="导入技能包"
      size="lg"
      showClose={false}
      onClose={close}
      returnFocus={returnFocus}
      footer={
        <>
          <Button variant="outline" onClick={close}>
            {done ? "关闭" : saving ? "停止请求" : "取消"}
          </Button>
          {preview && (
            <Button disabled={saving || reading} onClick={state.confirm}>
              确认导入
            </Button>
          )}
        </>
      }
    >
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
            <Button
              variant="outline"
              disabled={saving || reading}
              onClick={() => pick(files.current)}
            >
              选择文件
            </Button>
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
                <Button
                  variant="outline"
                  disabled={saving || reading}
                  onClick={() => {
                    if (!directory.current) return;
                    directory.current.webkitdirectory = true;
                    pick(directory.current);
                  }}
                >
                  选择文件夹
                </Button>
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
                <Button
                  variant="outline"
                  disabled={saving || reading}
                  onClick={() => pick(references.current)}
                >
                  {preview?.draft.references?.length ? "重选引用" : "添加引用"}
                  （放入 references/）
                </Button>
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
    </Dialog>
  );
}
