import { useMemo, useState, type ReactElement } from "react";
import { Button, IconButton } from "@best/ui/button";
import { BookOpen, X, ChevronDown } from "lucide-react";
import type { LocalSkillSummary, LocalTask } from "@best/contracts";
import { useLocalSkills } from "@best/workspace/context";
import { draftSkills, type DraftChoice } from "./draft-skills";
import styles from "./chat-skills.module.css";

function SkillBar({
  model,
  disabled,
  blocked,
  pick,
  skip,
  reset,
}: {
  model: ReturnType<typeof draftSkills>;
  disabled: boolean;
  blocked: boolean;
  pick: (row: LocalSkillSummary) => boolean;
  skip: () => void;
  reset: () => void;
}) {
  const { manual, automatic, suggestions, skipped } = model;
  if (!manual && !automatic && !skipped && suggestions.length === 0)
    return null;

  return (
    <div className={styles.bar}>
      <div className={styles.scroll}>
        {manual ? (
          <>
            <span
              className={styles.chip}
              title={manual.name + " · " + manual.sources.join("、")}
            >
              <BookOpen aria-hidden="true" size={14} />
              <bdi className={styles.name}>{manual.name}</bdi>
              <small className={styles.source}>
                {manual.sources.join("、")}
              </small>
            </span>
            {blocked && (
              <span role="alert" className={styles.warn}>
                {model.stale ? "已变化，请重选" : "正在核对"}
              </span>
            )}
          </>
        ) : skipped ? (
          <>
            <span className={styles.tag}>本轮不自动使用技能</span>
            <Button variant="outline"
              type="button"
              className={styles.restore}
              onClick={reset}
              disabled={disabled}
            >
              恢复
            </Button>
          </>
        ) : automatic ? (
          <Button variant="ghost"
            type="button"
            className={styles.chip}
            title={
              "点击改为手动选择 · " +
              automatic.name +
              " · " +
              automatic.slug +
              " · " +
              automatic.sources.join("、")
            }
            onClick={() => pick(automatic)}
            disabled={disabled}
          >
            <span className={styles.tag}>将自动使用</span>
            <bdi className={styles.name}>{automatic.name}</bdi>
            <small className={styles.source}>
              {automatic.sources.join("、")}
            </small>
          </Button>
        ) : null}
        {suggestions.length > 0 ? (
          <>
            <span className={styles.tag}>推荐技能</span>
            {suggestions.map((row) => (
              <Button variant="ghost"
                key={row.id}
                type="button"
                className={styles.chip}
                title={
                  row.slug + " · " + row.name + " · " + row.sources.join("、")
                }
                onClick={() => pick(row)}
                disabled={disabled}
              >
                <bdi className={styles.name}>{row.name}</bdi>
                <small className={styles.source}>
                  {row.sources.join("、")}
                </small>
              </Button>
            ))}
          </>
        ) : null}
      </div>
      {manual && (
        <IconButton
          type="button"
          className={styles.close}
          aria-label="移除技能"
          onClick={skip}
          disabled={disabled}
        >
          <X aria-hidden="true" size={14} />
        </IconButton>
      )}
      {!manual && !skipped && (
        <IconButton
          type="button"
          className={styles.close}
          title="本轮关闭推荐和自动匹配"
          aria-label="本轮关闭推荐和自动匹配"
          onClick={skip}
          disabled={disabled}
        >
          <X aria-hidden="true" size={14} />
        </IconButton>
      )}
    </div>
  );
}

export function useDraftSkills(
  owner: string | undefined,
  draft: string,
  disabled: boolean,
) {
  const catalog = useLocalSkills();
  const [choice, setChoice] = useState<DraftChoice>();
  if (choice && choice.owner !== owner) setChoice(undefined);
  const model = useMemo(
    () => draftSkills(owner, draft, catalog.skills, choice),
    [owner, draft, catalog.skills, choice],
  );
  const manual = model.manual;
  const blocked =
    !!manual &&
    (model.stale || !catalog.available || catalog.loading || !!catalog.error);
  function pick(row: LocalSkillSummary): boolean {
    if (disabled) return false;
    if (owner === undefined) return false;
    if (!catalog.available || catalog.loading || !!catalog.error) return false;

    const found = model.rows.find(
      (r) =>
        r.id === row.id && r.revision === row.revision && r.enabled !== false,
    );
    if (!found) return false;
    setChoice({ owner, manual: found });
    return true;
  }
  function skip() {
    if (owner && !disabled) setChoice({ owner, skip: true });
  }
  function reset() {
    setChoice((old) => (old === choice ? undefined : old));
  }
  return {
    fields: model.fields,
    manual,
    blocked,
    pick,
    reset,
    slash: catalog.available ? { rows: model.rows, pick } : undefined,
    bar: (
      <SkillBar
        model={model}
        disabled={disabled}
        blocked={blocked}
        pick={pick}
        skip={skip}
        reset={reset}
      />
    ),
  };
}

export function SkillUses({ task }: { task: LocalTask }): ReactElement | null {
  const uses = task.skillUses;
  if (!uses || uses.length === 0) return null;

  return (
    <div className={styles.history}>
      {uses.map((use, i) => (
        <details key={`${use.slug}-${i}`} className={styles.details}>
          <summary className={styles.summary}>
            <BookOpen size={12} aria-hidden="true" />
            <span className={styles.name}>已用技能 · {use.name}</span>
            <span className={styles.mode}>
              {use.mode === "manual" ? "手动" : "自动"}
            </span>
            <ChevronDown
              size={12}
              aria-hidden="true"
              className={styles.arrow}
            />
          </summary>
          <div className={styles.body}>
            <p className={styles.meta}>
              <bdi>{use.slug}</bdi>
              {use.sources.length > 0 && (
                <span>
                  {" "}
                  · <bdi>{use.sources.join("、")}</bdi>
                </span>
              )}
              <span title={use.revision}> · {use.revision.slice(0, 12)}</span>
            </p>
            {use.references.length > 0 && (
              <div className={styles.refs}>
                <span className={styles.refLabel}>已读取参考文件</span>
                <ul className={styles.refList}>
                  {use.references.map((ref, j) => (
                    <li key={j} className={styles.refItem}>
                      <bdi>{ref}</bdi>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </details>
      ))}
    </div>
  );
}
