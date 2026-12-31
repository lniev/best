/// <reference types="vite/client" />
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { createTwoFilesPatch } from "diff";
import { Button } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { ManagementNotice } from "@best/workspace/management";
import type { LocalAgentBridge } from "@best/desktop-sdk";
import { Patch } from "../review/diff";
import { display, type FileTarget, type ReviewContext } from "../review/review";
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
  const cancel = useRef<HTMLButtonElement>(null);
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
      <ManagementNotice tone="warning" className={styles.banner}
        actions={
          <>
            <Button type="button" variant="outline" aria-expanded={compare} onClick={() => show(!compare)}>
              {compare ? "收起差异" : "查看磁盘变更"}
            </Button>
            {compare && (
              <Button type="button" variant="outline"
                disabled={tab.loading}
                title="保留当前文本，下次保存前将与最新磁盘内容比较"
                onClick={() => editors.resolve(tab, true)}>
                以新版本为基准
              </Button>
            )}
            <Button type="button" variant="outline" disabled={tab.loading} onClick={() => ask(true)}>
              载入磁盘版本
            </Button>
          </>
        }
      >
        磁盘文件已更改，草稿已保留。
      </ManagementNotice>
      {discard && (
        <Dialog title="放弃当前修改并使用磁盘版本？" size="sm"
          description={display(path)} showClose={false} initialFocus={cancel}
          onClose={() => ask(false)}
          footer={
            <>
              <Button type="button" variant="outline" ref={cancel} onClick={() => ask(false)}>取消</Button>
              <Button type="button" variant="destructive" disabled={tab.loading}
                onClick={() => editors.resolve(tab, false)}>
                放弃并载入
              </Button>
            </>
          }
        />
      )}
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
  const { request: { projectId, path }, buffer, loading, external, error } = tab;
  useEffect(() => {
    void editors.refresh(tab);
  }, [editors, tab, fileVersion]);
  return (
    <section className={styles.editor} aria-label="项目预览" data-density="compact">
      {buffer ? (
        <Suspense fallback={<ManagementNotice tone="progress">正在打开编辑器…</ManagementNotice>}>
          <Surface editors={editors} tab={tab} buffer={buffer} quote={quote} reveal={reveal}>
            {error && <ManagementNotice tone="danger" className={styles.banner}>{error}</ManagementNotice>}
            {external && <ExternalChange key={external.version} tab={tab} editors={editors} />}
          </Surface>
        </Suspense>
      ) : (
        <ManagementNotice tone={error ? "danger" : "progress"} className={styles.banner}
          actions={error && <>
            <Button variant="outline" disabled={loading} onClick={() => editors.close(projectId, path)}>预览</Button>
            <Button variant="outline" loading={loading} onClick={() => void editors.refresh(tab)}>重试</Button>
          </>}>
          {error ?? "正在读取文件…"}
        </ManagementNotice>
      )}
    </section>
  );
}
