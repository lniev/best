import { SKILL_LIMITS } from "@best/contracts";
import { Search, X } from "lucide-react";
import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import type { useSkillPicker } from "../_hooks/use-skill-picker";
import styles from "./chat.module.css";

type Picker = ReturnType<typeof useSkillPicker>;

export function SkillPicker({
  picker,
  onKeyDown,
}: {
  picker: Picker;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  const { listId, search, slash, items, highlighted, busy, failed, query } =
    picker;
  const active = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    active.current?.scrollIntoView({ block: "nearest" });
  }, [highlighted]);

  if (!search) return null;
  return (
    <section className={styles.skillPicker} aria-label="选择本轮技能">
      <div className={styles.skillSearch}>
        <Search aria-hidden size={16} />
        {slash ? (
          <span>搜索技能 · ↑↓ 选择，回车确认，Esc 保留原文</span>
        ) : (
          <input
            autoFocus
            autoComplete="off"
            role="combobox"
            aria-label="搜索技能"
            placeholder="搜索技能名称、标识或描述"
            aria-controls={listId}
            aria-expanded
            aria-autocomplete="list"
            aria-activedescendant={highlighted && listId + highlighted.id}
            maxLength={SKILL_LIMITS.search}
            value={search.text}
            onChange={(event) => picker.open("button", event.target.value)}
            onKeyDown={onKeyDown}
          />
        )}
        <button
          type="button"
          className={styles.icon}
          aria-label="关闭技能选择"
          onClick={picker.close}
        >
          <X aria-hidden />
        </button>
      </div>
      <div className={styles.skillResults}>
        <div
          id={listId}
          role="listbox"
          aria-label="已启用技能"
          aria-busy={busy}
        >
          {!busy &&
            !failed &&
            items.map((item) => (
              <button
                key={item.id}
                id={listId + item.id}
                ref={item === highlighted ? active : undefined}
                type="button"
                role="option"
                title={`${item.name} /${item.slug}`}
                aria-selected={item === highlighted}
                tabIndex={-1}
                className={styles.skillOption}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => picker.choose(item)}
              >
                <span>
                  <bdi>{item.name}</bdi> <small>/{item.slug}</small>
                </span>
                {item.description && <span>{item.description}</span>}
              </button>
            ))}
        </div>
        {busy ? (
          <p role="status">正在加载技能…</p>
        ) : failed ? (
          <p role="alert">
            技能加载失败
            <button type="button" onClick={() => void query.refetch()}>
              重试
            </button>
          </p>
        ) : !items.length ? (
          <p role="status">
            {search.text.trim() ? "未找到匹配的已启用技能" : "暂无已启用的技能"}
          </p>
        ) : (
          query.hasNextPage && (
            <button
              type="button"
              className={styles.skillMore}
              disabled={query.isFetching}
              onClick={() => void query.fetchNextPage()}
            >
              {query.isFetchingNextPage
                ? "正在加载…"
                : query.isFetchNextPageError
                  ? "加载失败，点击重试"
                  : "加载更多技能"}
            </button>
          )
        )}
      </div>
    </section>
  );
}
