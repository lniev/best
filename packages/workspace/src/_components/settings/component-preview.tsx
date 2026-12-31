import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { Input } from "@best/ui/input";
import { Menu } from "@best/ui/menu";
import { Popover } from "@best/ui/popover";
import { Textarea } from "@best/ui/textarea";
import { Tooltip } from "@best/ui/tooltip";
import {
  Check, Download, Ellipsis, Pencil, Play, RotateCcw, SlidersHorizontal, Star, Trash2, X,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import styles from "./component-preview.module.css";

const initialName = "审批面板适配";
type Editor = "rename" | "delete";

export function ComponentPreview() {
  const [name, setName] = useState(initialName);
  const [draft, setDraft] = useState("");
  const [notes, setNotes] = useState("");
  const [starred, setStarred] = useState(false);
  const [hints, setHints] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [editor, setEditor] = useState<Editor>();
  const from = useRef<HTMLElement>(null);
  const menu = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const timer = useRef<number>(undefined);
  const id = useId();
  const invalid = !draft.trim();
  const renaming = editor === "rename";

  useEffect(() => () => window.clearTimeout(timer.current), []);

  function open(next: Editor, trigger: HTMLElement | null) {
    from.current = trigger;
    setDraft(name);
    setEditor(next);
  }

  function run() {
    if (busy) return;
    setBusy(true);
    setNotice("正在运行示例…");
    timer.current = window.setTimeout(() => {
      setBusy(false);
      setNotice("示例运行完成");
    }, 1200);
  }

  return (
    <div className={styles.sheet}>
      <header className={styles.heading}>
        <strong>{name || "示例已删除"}</strong>
        <div className={styles.tools}>
          <Tooltip label={starred ? "取消收藏" : "收藏示例"}>
            <IconButton aria-label="收藏示例" aria-pressed={starred}
              onClick={() => setStarred(!starred)}>
              <Star aria-hidden fill={starred ? "currentColor" : "none"} />
            </IconButton>
          </Tooltip>
          <Popover.Root>
            <Popover.Trigger render={<IconButton aria-label="显示选项" />}>
              <SlidersHorizontal aria-hidden />
            </Popover.Trigger>
            <Popover.Content className={styles.options} positioner={{ align: "end" }}>
              <div className={styles.heading}>
                <Popover.Title>显示选项</Popover.Title>
                <Popover.Close render={<IconButton size="xs" aria-label="关闭显示选项" />}>
                  <X aria-hidden />
                </Popover.Close>
              </div>
              <label className={styles.check}>
                <span>显示辅助说明</span>
                <input type="checkbox" checked={hints} onChange={event => setHints(event.target.checked)} />
              </label>
            </Popover.Content>
          </Popover.Root>
          <Menu.Root>
            <Menu.Trigger ref={menu} render={<IconButton aria-label="更多操作" />}>
              <Ellipsis aria-hidden />
            </Menu.Trigger>
            <Menu.Content aria-label="示例操作" positioner={{ align: "end" }}>
              <Menu.Item disabled={!name || busy} onClick={() => open("rename", menu.current)}>
                <Pencil aria-hidden />重命名
              </Menu.Item>
              <Menu.Item disabled><Download aria-hidden />导出文件</Menu.Item>
              <Menu.Separator />
              <Menu.Item tone="danger" disabled={!name || busy} onClick={() => open("delete", menu.current)}>
                <Trash2 aria-hidden />删除示例
              </Menu.Item>
            </Menu.Content>
          </Menu.Root>
        </div>
      </header>
      {name ? (
        <>
          <section className={styles.example}>
            <h2>按钮</h2>
            {hints && <p>运行时可查看加载状态。右上角可体验图标提示、浮层和菜单。</p>}
            <div className={styles.actions}>
              <Button onClick={run} loading={busy}><Play aria-hidden />运行示例</Button>
              <Button variant="secondary" disabled={busy} onClick={event => open("rename", event.currentTarget)}>
                重命名
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => {
                setName(initialName);
                setNotes("");
                setNotice("已恢复初始内容");
              }}>
                <RotateCcw aria-hidden />恢复内容
              </Button>
              <Button variant="ghost" disabled>暂不可用</Button>
              <Button variant="destructive" disabled={busy} onClick={event => open("delete", event.currentTarget)}>
                删除示例
              </Button>
            </div>
            <div className={styles.feedback} role="status">
              {notice && !busy && <Check aria-hidden />}{notice}
            </div>
          </section>
          <section className={styles.example}>
            <h2>输入控件</h2>
            {hints && <p>试试键盘聚焦、只读和多行输入。重命名时清空名称可查看错误提示。</p>}
            <div className={styles.fields}>
              <label>当前名称<Input value={name} readOnly /></label>
              <label>备注<Textarea value={notes} maxLength={320} placeholder="输入一段示例文字"
                onChange={event => setNotes(event.currentTarget.value)} /></label>
            </div>
          </section>
        </>
      ) : (
        <div className={styles.empty}>
          <p>示例已删除，原有会话不受影响。</p>
          <Button variant="link" onClick={() => {
            setName(initialName);
            setNotice("");
            menu.current?.focus({ preventScroll: true });
          }}>恢复示例</Button>
        </div>
      )}
      <Dialog
        open={!!editor}
        onClose={() => setEditor(undefined)}
        title={renaming ? "重命名示例" : "删除示例？"}
        description={renaming ? "名称只在这次预览中生效。" : "将移除本页的示例与备注，真实会话不受影响。"}
        initialFocus={renaming ? field : cancel}
        returnFocus={from}
        size="sm"
        footer={
          <>
            <Button ref={cancel} variant="outline" onClick={() => setEditor(undefined)}>取消</Button>
            {renaming ? (
              <Button type="submit" form={id} disabled={invalid}>保存</Button>
            ) : (
              <Button variant="destructive" onClick={() => {
                from.current = menu.current;
                setName("");
                setNotes("");
                setStarred(false);
                setEditor(undefined);
              }}>确认删除</Button>
            )}
          </>
        }
      >
        {renaming && (
          <form id={id} className={styles.fields} onSubmit={event => {
            event.preventDefault();
            if (invalid) return;
            setName(draft.trim());
            setNotice("已更新名称");
            setEditor(undefined);
          }}>
            <label>示例名称
              <Input ref={field} value={draft} maxLength={48} aria-invalid={invalid}
                aria-describedby={invalid ? id + "-error" : undefined}
                onChange={event => setDraft(event.currentTarget.value)} />
            </label>
            {invalid && <span role="alert" id={id + "-error"}>请输入示例名称</span>}
          </form>
        )}
      </Dialog>
    </div>
  );
}
