import { useId, useLayoutEffect, useRef } from "react";
import { Import } from "lucide-react";
import { useSkillImport } from "./use-skill-import";
import styles from "./skills.module.css";

const labels = {
  importing: "导入中…",
  done: "已导入",
  unmarked: "已导入，浏览器未能记录进度，请勿重复导入",
  conflict: "标识已存在，未覆盖",
  failed: "未能确认结果，请核对后重试",
};

type ImportProps = {
  userId: string;
  disabled: boolean;
  refreshLists: () => void;
};

export function SkillImport({ userId, disabled, refreshLists }: ImportProps) {
  const state = useSkillImport(userId, refreshLists);
  const { local, busy, open, results, remaining } = state;
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useLayoutEffect(() => {
    if (!open || !dialog.current) return;
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, [open]);

  if (!local.ok)
    return (
      <div className={styles.notice}>
        <span role="alert">{local.message}</span>
        <button onClick={state.retry}>重试</button>
      </div>
    );
  if (!local.skills.length && !local.invalid) return null;
  return (
    <div className={styles.notice}>
      {local.invalid > 0 && (
        <span role="alert">
          {local.invalid} 条本地技能格式异常，已保留并跳过。
        </span>
      )}
      {local.skills.length > 0 && (
        <button onClick={state.show} disabled={disabled} aria-haspopup="dialog">
          <Import size={14} aria-hidden />
          {results.size ? "查看导入结果" : `导入本地技能（${remaining}）`}
        </button>
      )}
      {open && (
        <dialog
          ref={dialog}
          className={styles.confirm}
          aria-labelledby={heading}
          onCancel={(event) => {
            event.preventDefault();
            state.close();
          }}
        >
          <h2 id={heading}>导入本地技能</h2>
          <p>
            确认后，将以下技能的名称、标识、描述、指令和启用状态上传到当前账号。自动匹配默认关闭。保留本地原件，跳过已有标识。
          </p>
          <ul className={styles.imports} aria-live="polite">
            {local.skills.map(({ id, input }) => {
              const status = results.get(id);
              return (
                <li key={id}>
                  <bdi>
                    {input.name} · {input.slug}
                  </bdi>
                  <span>{status ? labels[status] : "待导入"}</span>
                </li>
              );
            })}
          </ul>
          {state.error && (
            <p role="alert" className={styles.error}>
              {state.error}
            </p>
          )}
          <div>
            <button onClick={state.close}>
              {busy ? "停止导入" : results.size ? "关闭" : "取消"}
            </button>
            {(remaining > 0 || busy) && (
              <button
                className={styles.primary}
                disabled={busy}
                onClick={state.confirm}
              >
                {busy ? "导入中…" : `确认导入 ${remaining} 条`}
              </button>
            )}
          </div>
        </dialog>
      )}
    </div>
  );
}
