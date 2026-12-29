import { Text, type EditorState } from "@codemirror/state";
import type { FileTarget } from "../review/review";
import type {
  EditorDocument,
  EditorRead,
  LocalAgentBridge,
} from "@best/desktop-sdk";

// From Orca 1.4.214 editor/model-lifetime/buffer-text/disk-line-ending.ts.
// MIT, desktop/third-party/orca-LICENSE.txt.
function countOf(content: string, search: string): number {
  let count = 0;
  for (
    let at = content.indexOf(search);
    at !== -1;
    at = content.indexOf(search, at + search.length)
  ) {
    count++;
  }
  return count;
}

function baseline({ content, version }: EditorDocument) {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const breaks = countOf(content, "\n");
  const pairs = countOf(content, "\r\n");
  return {
    version,
    bom,
    mixed: pairs > 0 && pairs < breaks,
    eol: pairs > breaks / 2 ? "\r\n" : "\n",
    doc: Text.of(content.slice(bom.length).split(/\r?\n/)),
  };
}

export type Buffer = {
  source: ReturnType<typeof baseline>;
  state?: EditorState;
  scroll?: { top: number; left: number };
  lastReveal?: FileTarget;
};
export type FileTab = {
  readonly request: EditorRead;
  buffer?: Buffer;
  loading: boolean;
  saving: boolean;
  dirty: boolean;
  error?: string;
  external?: EditorDocument;
};

export function serialized(buffer: Buffer) {
  const doc = buffer.state?.doc ?? buffer.source.doc;
  return buffer.source.bom + doc.sliceString(0, doc.length, buffer.source.eol);
}

function message(error: unknown) {
  const reason =
    error instanceof Error ? error.message.replace(/^Error: /, "") : "";
  return /^[\p{Script=Han}]/u.test(reason) &&
    reason.length <= 256 &&
    !/[\p{Cc}\p{Cf}\\/]/u.test(reason)
    ? reason
    : "无法访问文件，请检查项目授权和文件状态。";
}

// One live record per project and path. Its identity also fences late reads
// and saves after the corresponding tab was discarded or the grant expired.
export function createEditors(
  bridge: Pick<LocalAgentBridge, "readDocument" | "saveDocument">,
  change: () => void,
) {
  let saved: ((projectId: string) => void) | undefined;
  const tabs = new Map<string, FileTab>();
  const key = (projectId: string, path: string) =>
    JSON.stringify([projectId, path]);
  const get = (projectId: string, path: string) =>
    tabs.get(key(projectId, path));
  const live = (tab: FileTab) =>
    get(tab.request.projectId, tab.request.path) === tab;
  function has(field: "dirty" | "saving", projectId: string, path?: string) {
    if (path !== undefined) return !!get(projectId, path)?.[field];
    for (const tab of tabs.values())
      if (tab.request.projectId === projectId && tab[field]) return true;
    return false;
  }

  async function refresh(tab: FileTab) {
    if (!live(tab) || tab.saving || tab.loading) return;
    tab.loading = true;
    change();
    try {
      const disk = await bridge.readDocument(tab.request);
      if (!live(tab)) return;
      tab.error = undefined;
      tab.external = undefined;
      if (tab.buffer?.source.version === disk.version) return;
      if (tab.dirty) tab.external = disk;
      else tab.buffer = { source: baseline(disk) };
    } catch (error) {
      tab.error = message(error);
    } finally {
      tab.loading = false;
      if (live(tab)) change();
    }
  }

  function open(projectId: string, path: string) {
    if (get(projectId, path)) return;
    const tab = {
      request: { projectId, path },
      dirty: false,
      saving: false,
      loading: false,
    };
    tabs.set(key(projectId, path), tab);
    void refresh(tab);
  }

  // Same rebaseline rule as Orca editor/save/queue/editor-save-rebaseline.ts:
  // a successful save clears only the edits that were included in that write.
  async function save(tab: FileTab) {
    const buffer = tab.buffer;
    const doc = buffer?.state?.doc;
    if (
      !buffer ||
      !doc ||
      !live(tab) ||
      tab.saving ||
      tab.loading ||
      !tab.dirty ||
      tab.external
    )
      return;
    const content = serialized(buffer);
    if (content.length > 524288) {
      tab.error = "文件过大，请将文本缩减到 524288 个字符以内。";
      change();
      return;
    }
    tab.saving = true;
    tab.error = undefined;
    change();
    try {
      const result = await bridge.saveDocument({
        ...tab.request,
        version: buffer.source.version,
        content,
      });
      if (!live(tab)) return;
      buffer.source = {
        ...buffer.source,
        doc,
        version: result.version,
        mixed: false,
      };
      tab.dirty = !buffer.state!.doc.eq(doc);
      saved?.(tab.request.projectId);
    } catch (error) {
      tab.error = message(error);
    } finally {
      tab.saving = false;
      if (live(tab)) {
        if (tab.error?.includes("已更改")) void refresh(tab);
        else change();
      }
    }
  }

  return {
    onSaved(callback: (projectId: string) => void) {
      saved = callback;
      return () => {
        saved = undefined;
      };
    },
    get,
    open,
    save,
    refresh,
    dirty: (projectId: string, path?: string) => has("dirty", projectId, path),
    saving: (projectId: string, path?: string) =>
      has("saving", projectId, path),
    consumeReveal(tab: FileTab, buffer: Buffer, target: FileTarget) {
      if (!live(tab) || tab.buffer !== buffer || buffer.lastReveal === target)
        return false;
      buffer.lastReveal = target;
      return true;
    },
    update(tab: FileTab, buffer: Buffer, state: EditorState) {
      if (!live(tab) || tab.buffer !== buffer) return;
      const previous = buffer.state;
      buffer.state = state;
      if (previous?.doc === state.doc) return;
      const dirty = !state.doc.eq(buffer.source.doc);
      if (dirty !== tab.dirty || tab.error) {
        tab.dirty = dirty;
        tab.error = undefined;
        change();
      }
    },
    resolve(tab: FileTab, keepDraft: boolean) {
      const buffer = tab.buffer;
      if (!live(tab) || !buffer || !tab.external || tab.saving || tab.loading)
        return;
      const source = baseline(tab.external);
      if (keepDraft) buffer.source = source;
      else tab.buffer = { source };
      tab.dirty = !!(
        keepDraft &&
        buffer.state &&
        !buffer.state.doc.eq(source.doc)
      );
      tab.external = undefined;
      tab.error = undefined;
      change();
    },
    close(projectId: string, path: string) {
      if (tabs.delete(key(projectId, path))) change();
    },
    prune(authorized: Set<string>) {
      let removed = false;
      for (const [id, tab] of tabs) {
        if (!authorized.has(tab.request.projectId)) {
          tabs.delete(id);
          removed = true;
        }
      }
      if (removed) change();
    },
  };
}

export type Editors = ReturnType<typeof createEditors>;
