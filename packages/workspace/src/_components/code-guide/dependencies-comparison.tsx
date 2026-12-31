import { Button } from "@best/ui/button";
import { useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowRight, ChevronDown, ChevronRight } from "lucide-react";
import type { ModuleView, Relation } from "./dependencies-model";
import styles from "./dependencies-comparison.module.css";

type FileChange = { index: number; added: number; removed: number; affected: number[] };

function counts(module: ModuleView) {
  let added = 0;
  let removed = 0;
  for (const r of module.relations) {
    if (r.status === "added") added += 1;
    else if (r.status === "removed") removed += 1;
  }
  return { added, removed };
}

export function fileChanges(modules: ModuleView[]): FileChange[] {
  const result: FileChange[] = [];
  for (const module of modules) {
    if (!module.baseline || module.partial) continue;
    const { added, removed } = counts(module);
    if (added === 0 && removed === 0) continue;
    const affected = [
      ...new Set(module.incoming.filter((index) => index !== module.index && modules[index])),
    ].sort((a, b) => a - b);
    result.push({ index: module.index, added, removed, affected });
  }
  return result;
}

export function comparisonIndex(modules: ModuleView[], preferred?: number): number {
  if (modules.length === 0) return -1;
  if (
    typeof preferred === "number" &&
    modules.some((module) => module.index === preferred)
  ) {
    return preferred;
  }
  const changed = fileChanges(modules)[0];
  if (changed) return changed.index;
  return modules[0].index;
}

type Props = {
  modules: ModuleView[];
  current: ModuleView;
  active: boolean;
  onOpen(index: number): void;
  renderRow(module: ModuleView, relation: Relation, key: string): ReactNode;
};

function Chips({ added, removed }: { added: number; removed: number }) {
  return (
    <span className={styles.delta}>
      {added > 0 && (
        <span className={styles.add}>+{added}</span>
      )}
      {removed > 0 && (
        <span className={styles.rem}>−{removed}</span>
      )}
    </span>
  );
}

function hasChanges(module: ModuleView) {
  const { added, removed } = counts(module);
  return added > 0 || removed > 0;
}

function rawKey(relation: Relation, index: number, prefix: string) {
  return `${prefix}-${index}-${relation.target}-${relation.line}-${relation.oldLine ?? ""}-${relation.status}-${relation.oldOnly ?? ""}`;
}

export default function Comparison({
  modules,
  current,
  active,
  onOpen,
  renderRow: row,
}: Props) {
  const renderRow = (relation: Relation, index: number, prefix: string) =>
    row(current, relation, rawKey(relation, index, prefix));
  const changes = useMemo(() => fileChanges(modules), [modules]);
  const [summaryOpen, setSummaryOpen] = useState(true);
  const [sameOpen, setSameOpen] = useState<boolean | null>(null);

  const totalAdded = changes.reduce((sum, item) => sum + item.added, 0);
  const totalRemoved = changes.reduce((sum, item) => sum + item.removed, 0);
  const affectedTotal = new Set(changes.flatMap((item) => item.affected)).size;
  const incomplete = modules.filter((m) => !m.baseline || m.partial).length;

  const before = current.relations
    .filter((r) => r.status === "removed" || (r.status === "unknown" && r.oldOnly))
    .sort((a, b) => (a.oldLine ?? 0) - (b.oldLine ?? 0));
  const after = current.relations
    .filter((r) => r.status === "added" || (r.status === "unknown" && !r.oldOnly))
    .sort((a, b) => a.line - b.line);
  const same = current.relations.filter((r) => r.status === "same");
  const comparable = Boolean(current.baseline) && !current.partial;
  const knownChanges =
    current.relations.some((r) => r.status === "added" || r.status === "removed") ||
    before.length > 0 ||
    after.length > 0;
  const sameExpanded = sameOpen ?? !knownChanges;
  const baselineLabel =
    current.baseline === "git" ? "Git 基线" : current.baseline === "turn" ? "本轮修改前" : "";

  return (
    <div className={styles.root}>
      <section className={styles.summary} aria-label="依赖变更概览">
        <Button
          type="button" variant="ghost"
          className={styles.summaryHead}
          aria-expanded={summaryOpen}
          disabled={!active}
          onClick={() => setSummaryOpen((open) => !open)}
        >
          {summaryOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
          <span className={styles.summaryTitle}>变更概览</span>
          <span className={styles.summaryText}>
            · {changes.length} 个文件变更 · {affectedTotal} 个可能受影响
          </span>
          {(totalAdded > 0 || totalRemoved > 0) && (
            <Chips added={totalAdded} removed={totalRemoved} />
          )}
        </Button>
        {summaryOpen && (
          <div className={styles.summaryBody}>
            {changes.length > 0 ? (
              <ul className={styles.changeList}>
                {changes.map((item) => {
                  const module = modules[item.index];
                  return (
                    <li key={item.index} className={styles.changeItem}>
                      <Button
                        type="button" variant="ghost"
                        className={styles.pathButton}
                        disabled={!active}
                        aria-current={item.index === current.index ? "true" : undefined}
                        onClick={() => onOpen(item.index)}
                      >
                        <span className={styles.path}>{module.path}</span>
                        <Chips added={item.added} removed={item.removed} />
                      </Button>
                      {item.affected.length > 0 && (
                        <div className={styles.affected}>
                          <span className={styles.affectedLabel}>可能受影响</span>
                          {item.affected.map((index) => (
                            <Button
                              key={index}
                              type="button" variant="link"
                              className={styles.affectedButton}
                              disabled={!active}
                              onClick={() => onOpen(index)}
                              title={modules[index].path}
                            >
                              {modules[index].path}
                            </Button>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className={styles.note}>未发现明确的依赖增删</p>
            )}
            {incomplete > 0 && (
              <p className={styles.note}>
                {incomplete} 个文件缺少基线或解析不完整
              </p>
            )}
          </div>
        )}
      </section>

      <section className={styles.detail} aria-label="依赖变化明细">
        <div className={styles.detailHead}>
          <span className={styles.path}>{current.path}</span>
          {baselineLabel && <span className={styles.baseline}>{baselineLabel}</span>}
        </div>

        {!comparable ? (
          <>
            <p className={styles.notice}>
              {!current.baseline
                ? "未找到旧版本，无法确认增减"
                : "仅识别出部分引用，无法确定完整变化。"}
            </p>
            <ul className={styles.rows}>
              {current.relations.map((r, i) => renderRow(r, i, "raw"))}
            </ul>
          </>
        ) : (
          <>
            {(before.length > 0 || after.length > 0) && (
              <div className={styles.compare}>
                <div className={styles.column}>
                  <h4 className={styles.colTitle}>改前 · 移除 {before.length}</h4>
                  {before.length > 0 ? (
                    <ul className={styles.rows}>
                      {before.map((r, i) => renderRow(r, i, "before"))}
                    </ul>
                  ) : (
                    <p className={styles.empty}>没有移除</p>
                  )}
                </div>
                <ArrowRight className={styles.arrow} size={14} aria-hidden />
                <ArrowDown className={`${styles.arrow} ${styles.arrowDown}`} size={14} aria-hidden />
                <div className={styles.column}>
                  <h4 className={styles.colTitle}>改后 · 新增 {after.length}</h4>
                  {after.length > 0 ? (
                    <ul className={styles.rows}>
                      {after.map((r, i) => renderRow(r, i, "after"))}
                    </ul>
                  ) : (
                    <p className={styles.empty}>没有新增</p>
                  )}
                </div>
              </div>
            )}
            {!hasChanges(current) && same.length === 0 && (
              <p className={styles.note}>没有可展示的依赖</p>
            )}
            {same.length > 0 && (
              <div className={styles.same}>
                <Button
                  type="button" variant="ghost"
                  className={styles.sameToggle}
                  aria-expanded={sameExpanded}
                  disabled={!active}
                  onClick={() => setSameOpen(!sameExpanded)}
                >
                  {sameExpanded ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
                  <span>未变化 {same.length}</span>
                </Button>
                {sameExpanded && (
                  <ul className={styles.rows}>
                    {same.map((r, i) => renderRow(r, i, "same"))}
                  </ul>
                )}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
