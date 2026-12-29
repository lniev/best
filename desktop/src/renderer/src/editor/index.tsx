/// <reference types="vite/client" />
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useState,
} from "react";
import { createTwoFilesPatch } from "diff";
import { FileCode2, RefreshCw, Save } from "lucide-react";
import type { LocalAgentBridge } from "@best/desktop-sdk";
import { Patch } from "../review/diff";
import { display, type FileTarget, type ReviewContext } from "../review/review";
import review from "../review/review.module.css";
import {
  createEditors,
  serialized,
  type Editors,
  type FileTab,
} from "./buffers";
import styles from "./editor.module.css";

export type { Editors } from "./buffers";

const Surface = lazy(() => import("./surface"));

export function useEditors(
  bridge: LocalAgentBridge,
  onSaved: (projectId: string) => void,
) {
  const [, update] = useReducer((revision: number) => revision + 1, 0);
  const editors = useMemo(() => createEditors(bridge, update), [bridge]);
  useLayoutEffect(() => editors.onSaved(onSaved), [editors, onSaved]);
  return editors;
}

function ExternalChange({ tab, editors }: { tab: FileTab; editors: Editors }) {
  const [compare, show] = useState(false);
  const [discard, ask] = useState(false);
  const {
    buffer,
    external,
    request: { path },
  } = tab;
  const patch = useMemo(() => {
    if (!compare || !buffer || !external) return;
    return createTwoFilesPatch(
      "a/" + path,
      "b/" + path,
      serialized({ source: buffer.source }),
      external.content,
      undefined,
      undefined,
      { context: 3, maxEditLength: 8192, timeout: 120 },
    );
  }, [compare, buffer, external, path]);
  return (
    <>
      <div role="alert" className={styles.banner}>
        {discard ? (
          <>
            <span>放弃当前修改并使用磁盘版本？</span>
            <button onClick={() => ask(false)}>取消</button>
            <button
              disabled={tab.loading}
              onClick={() => editors.resolve(tab, false)}
            >
              放弃并载入
            </button>
          </>
        ) : (
          <>
            <span>磁盘文件已更改，草稿已保留。</span>
            <button onClick={() => show(!compare)}>
              {compare ? "收起差异" : "查看磁盘变更"}
            </button>
            {compare && (
              <button
                disabled={tab.loading}
                title="保留当前文本，下次保存前将与最新磁盘内容比较"
                onClick={() => editors.resolve(tab, true)}
              >
                以新版本为基准
              </button>
            )}
            <button disabled={tab.loading} onClick={() => ask(true)}>
              载入磁盘版本
            </button>
          </>
        )}
      </div>
      {compare && (
        <div className={styles.compare}>
          {patch && patch.length <= 524288 && /^@@ /m.test(patch) ? (
            <Patch patch={patch} split={false} showCounts />
          ) : (
            <p>
              {patch && patch.length <= 524288
                ? "文件版本已更新，文本一致。"
                : "磁盘变更过大，无法展示完整差异。"}
            </p>
          )}
        </div>
      )}
    </>
  );
}

export function Editor({
  editors,
  tab,
  fileVersion,
  quote,
  reveal,
}: {
  editors: Editors;
  tab: FileTab;
  fileVersion: string;
  quote?: ReviewContext["quote"];
  reveal: FileTarget;
}) {
  const {
    request: { projectId, path },
    buffer,
    saving,
    loading,
    dirty,
    external,
    error,
  } = tab;
  useEffect(() => {
    void editors.refresh(tab);
  }, [editors, tab, fileVersion]);
  const blocked = saving || loading;
  return (
    <section className={review.preview} aria-label="项目预览">
      <header className={review.previewHeader}>
        <FileCode2 size={15} aria-hidden />
        <bdi title={display(path)}>{display(path)}</bdi>
        <span role="status">
          {saving
            ? "正在保存…"
            : dirty
              ? "未保存"
              : loading
                ? "读取中…"
                : buffer
                  ? "已同步"
                  : ""}
        </span>
        <button
          disabled={blocked || dirty}
          title={dirty ? "请先保存或关闭标签" : "返回只读预览"}
          onClick={() => editors.close(projectId, path)}
        >
          预览
        </button>
        <button
          disabled={blocked}
          title="检查磁盘变更"
          aria-label="检查磁盘变更"
          onClick={() => void editors.refresh(tab)}
        >
          <RefreshCw size={15} aria-hidden />
        </button>
        <button
          className={styles.save}
          title="保存文件 (⌘S / Ctrl+S)"
          aria-label="保存"
          disabled={blocked || !dirty || !!external}
          onClick={() => void editors.save(tab)}
        >
          <Save size={14} aria-hidden />
          保存
        </button>
      </header>
      {error && (
        <div className={styles.banner} role="alert">
          {error}
        </div>
      )}
      {external && (
        <ExternalChange key={external.version} tab={tab} editors={editors} />
      )}
      {buffer && (
        <Suspense
          fallback={
            <p className={review.note} role="status">
              正在打开编辑器…
            </p>
          }
        >
          <Surface
            editors={editors}
            tab={tab}
            buffer={buffer}
            quote={quote}
            reveal={reveal}
          />
        </Suspense>
      )}
    </section>
  );
}
