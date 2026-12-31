import { Button, IconButton } from "@best/ui/button";
import { ManagementBadge, ManagementSelect } from "../management";
import { useId, useMemo } from "react";
import type { CodeGuide, CodeGuidePosition } from "@best/contracts";
import {
  ArrowDownLeft,
  ArrowUpRight,
  KeyRound,
  Link2,
  MessageSquarePlus,
  Table2,
  TriangleAlert,
} from "lucide-react";
import css from "./database.module.css";
import DatabaseDiagram from "./database-diagram";

type Entity = NonNullable<CodeGuide["analysis"]>["entities"][number];
type Field = Entity["fields"][number];
type Relation = { key: string; field: Field; from: string; to: string; index: number };
type Props = {
  guide: CodeGuide;
  position: CodeGuidePosition;
  active: boolean;
  onPosition(next: CodeGuidePosition): void;
  onSource(step: number, file: number, note: number, line?: number, before?: boolean): void;
  onQuote(text: string): void;
};
type Range = { path: string; start: number; end: number };

const clamp = (v: number, len: number) => Math.max(0, Math.min(v, Math.max(0, len - 1)));
const inRange = (line: number, start?: number, end?: number) =>
  start !== undefined && end !== undefined && line >= start && line <= end;

const SCHEMA_REQUEST =
  "请根据当前授权文件生成一份含表关系的代码导读，引用 Prisma 模型或 PostgreSQL 建表语句的路径和行号。只读源码，勿连接数据库或展示凭据、样例数据。";

function rangeOf(guide: CodeGuide, step: number, file: number): Range | undefined {
  const f = guide.steps[step]?.files[file];
  if (!f) return undefined;
  return {
    path: f.path,
    start: f.startLine,
    end: f.startLine + f.code.split("\n").length - 1,
  };
}

function askTable(guide: CodeGuide, entity: Entity, outgoing: Relation[], incoming: Relation[]): string {
  const title = guide.steps[entity.step - 1]?.title ?? `步骤 ${entity.step}`;
  const location = rangeOf(guide, entity.step - 1, entity.file - 1);
  const where = location
    ? `${location.path}:${entity.line}`
    : `第 ${entity.step} 段第 ${entity.file} 个文件:${entity.line}`;
  const key = (f: Field) => `${f.name}(${f.type})`;
  const pk = entity.fields.filter((f) => f.primary).map(key);
  const to = (field: string) => field || "?";
  const edge = (r: Relation) => `${r.from}.${key(r.field)} → ${r.to}.${to(r.field.ref?.field ?? "")}`;
  return [
    `请讲解数据表「${entity.name}」：主键、外键去向和设计原因。只依据当前授权文件，不要实际查询数据库，不要输出凭据或样例数据。`,
    `表名：${entity.name}`,
    `位置：${where}（导读步骤 ${entity.step}「${title}」）`,
    `主键：${pk.length ? pk.join("、") : "未标注"}`,
    `字段：${entity.fields.map(key).join("，") || "无"}`,
    `引用的表：${outgoing.length ? outgoing.map(edge).join("；") : "无"}`,
    `引用它的表：${incoming.length ? incoming.map(edge).join("；") : "无"}`,
  ]
    .join("\n")
    .slice(0, 3000);
}

export default function DatabasePanel({ guide, position, active, onPosition, onSource, onQuote }: Props) {
  const selectId = useId();
  const entities = useMemo(() => guide.analysis?.entities ?? [], [guide.analysis]);
  const dbIssues = guide.analysis?.dbIssues ?? [];
  const index = clamp(position.entity ?? 0, entities.length);
  const targets = useMemo(() => {
    const unique = new Map<string, number>();
    for (const [i, item] of entities.entries()) {
      if (unique.has(item.name)) unique.set(item.name, -1);
      else unique.set(item.name, i);
    }
    return unique;
  }, [entities]);
  const repeated = (name: string) => targets.get(name) === -1;
  const relations = useMemo(() => {
    const out: Relation[] = [];
    const inc: Relation[] = [];
    for (const [i, item] of entities.entries()) {
      for (const field of item.fields) {
        if (!field.ref) continue;
        const targetIndex = targets.get(field.ref.table) ?? -1;
        const relation: Relation = {
          key: `${i}:${field.name}`,
          field,
          from: item.name,
          to: field.ref.table,
          index: targetIndex,
        };
        if (i === index) out.push(relation);
        else if (targetIndex === index) inc.push({ ...relation, index: i });
      }
    }
    return { outgoing: out, incoming: inc };
  }, [entities, index, targets]);
  const { outgoing, incoming } = relations;

  if (entities.length === 0) {
    return (
      <div className={css.panel} data-active={active ? "true" : "false"}>
        <section className={css.empty} aria-label="暂无数据表关系">
          <Table2 size={18} className={css.emptyIcon} aria-hidden="true" />
          <p className={css.emptyText}>
            导读中还没有数据表。加入 Prisma 模型或 PostgreSQL 建表语句，就能查看表之间的关系。
          </p>
          {dbIssues.length > 0 ? (
            <ul className={css.issues} aria-label="数据表提示">
              {dbIssues.map((issue, i) => (
                <li key={i}>{issue}</li>
              ))}
            </ul>
          ) : null}
          <Button
            type="button" variant="outline"
            className={css.primaryBtn}
            disabled={!active}
            onClick={() => {
              if (!active) return;
              onQuote(SCHEMA_REQUEST);
            }}
          >
            <MessageSquarePlus size={13} aria-hidden="true" />
            <span>补充 Schema 到导读</span>
          </Button>
        </section>
      </div>
    );
  }

  const entity = entities[index]!;
  const advance = (target: number) => {
    if (!active || !entities[target]) return;
    onPosition({ ...position, entity: target });
  };
  const location = rangeOf(guide, entity.step - 1, entity.file - 1);
  const inCode = location ? inRange(entity.line, location.start, location.end) : false;
  const openSource = () => {
    if (!active || !location || !inCode) return;
    onSource(entity.step - 1, entity.file - 1, 0, entity.line, false);
  };

  return (
    <div className={css.panel} data-active={active ? "true" : "false"}>
      <DatabaseDiagram entities={entities} selected={index} active={active} onSelect={advance} />
      <header className={css.head}>
        <label className={css.sr} htmlFor={selectId}>
          数据表（{entities.length}）
        </label>
        <ManagementSelect
          id={selectId}
          className={css.select}
          value={index}
          disabled={!active}
          onChange={(event) => advance(Number(event.target.value))}
        >
          {entities.map((item, i) => (
            <option key={i} value={i}>
              {repeated(item.name) ? `${item.name}（重名 #${i + 1}）` : item.name}
            </option>
          ))}
        </ManagementSelect>
        <Button
          type="button" variant="outline"
          className={css.askBtn}
          disabled={!active}
          onClick={() => {
            if (!active) return;
            onQuote(askTable(guide, entity, outgoing, incoming));
          }}
        >
          <MessageSquarePlus size={12} aria-hidden="true" />
          <span>追问此表</span>
        </Button>
        <Button
          type="button" variant="ghost"
          className={css.sourceBtn}
          disabled={!active || !location || !inCode}
          title={
            !location
              ? "未找到对应片段"
              : inCode
                ? `${location.path}:${entity.line}`
                : `行 ${entity.line} 不在片段可见范围（${location.start}-${location.end}）内`
          }
          onClick={openSource}
        >
          <span className={css.sourcePath}>
            {location ? `${location.path}:${entity.line}${inCode ? "" : " · 片段之外"}` : "片段未收录"}
          </span>
        </Button>
        <ManagementBadge>步骤 {entity.step}</ManagementBadge>
        {!inCode ? (
          <p className={css.warn}>
            <TriangleAlert size={12} aria-hidden="true" />
            {location
              ? `行 ${entity.line} 不在该片段可见范围（${location.start}-${location.end}）内`
              : `未找到步骤 ${entity.step} 第 ${entity.file} 个文件片段`}
          </p>
        ) : null}
        {repeated(entity.name) ? (
          <p className={css.warn}>
            <TriangleAlert size={12} aria-hidden="true" />
            多张表使用了相同名称「{entity.name}」，重名表的关联跳转已禁用，请核对。
          </p>
        ) : null}
      </header>

      <div className={css.body}>
        {/* 字段优先，两组关系在字段之后；宽容器中字段与关系左右两栏 */}
        <div className={css.cols}>
          <section className={css.section} aria-label="字段列表">
            <h4 className={css.sectionTitle}>
              字段 <span className={css.count}>{entity.fields.length}</span>
            </h4>
            {entity.fields.length === 0 ? (
              <p className={css.muted}>未解析到字段</p>
            ) : (
              <table className={css.fields}>
                <thead>
                  <tr>
                    <th scope="col" className={css.colKey} aria-label="键" />
                    <th scope="col">字段</th>
                    <th scope="col">类型</th>
                    <th scope="col">引用</th>
                  </tr>
                </thead>
                <tbody>
                  {entity.fields.map((field, i) => {
                    const refIndex = field.ref ? (targets.get(field.ref.table) ?? -1) : -1;
                    return (
                      <tr key={`${i}:${field.name}`}>
                        <td className={css.colKey}>
                          {field.primary ? (
                            <span className={css.key} data-kind="pk" title="主键">
                              <KeyRound size={12} aria-hidden="true" />
                              <span className={css.sr}>主键</span>
                            </span>
                          ) : field.ref ? (
                            <span className={css.key} data-kind="fk" title="外键">
                              <Link2 size={12} aria-hidden="true" />
                              <span className={css.sr}>外键</span>
                            </span>
                          ) : null}
                        </td>
                        <td className={css.fieldName}>{field.name}</td>
                        <td className={css.fieldType}>{field.type}</td>
                        <td className={css.fieldRef}>
                          {field.ref ? (
                            <Button
                              type="button" variant="link"
                              className={css.refLink}
                              disabled={!active || refIndex < 0}
                              title={
                                refIndex >= 0
                                  ? `打开 ${field.ref.table}`
                                  : repeated(field.ref.table)
                                    ? `${field.ref.table} 重名，无法确定目标表`
                                    : `${field.ref.table} 未收录`
                              }
                              onClick={() => {
                                if (refIndex >= 0) advance(refIndex);
                              }}
                            >
                              <span className={css.arrow} aria-hidden="true">
                                →
                              </span>
                              <span>
                                {field.ref.table}.{field.ref.field}
                                {refIndex < 0 ? (repeated(field.ref.table) ? "（重名）" : "（未收录）") : ""}
                              </span>
                            </Button>
                          ) : (
                            <span className={css.dash} aria-hidden="true">
                              —
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>

          <div className={css.relCols}>
            <section className={css.section} aria-label="引用的表">
              <h4 className={css.sectionTitle}>
                <ArrowUpRight size={13} aria-hidden="true" />
                引用的表 <span className={css.count}>{outgoing.length}</span>
              </h4>
              {outgoing.length === 0 ? (
                <p className={css.muted}>导读中未找到本表引用的其他表</p>
              ) : (
                <ul className={css.relations}>
                  {outgoing.map((r) => (
                    <RelationCard
                      key={r.key}
                      kind="out"
                      relation={r}
                      repeated={repeated(r.to)}
                      active={active}
                      onOpen={() => advance(r.index)}
                    />
                  ))}
                </ul>
              )}
            </section>

            <section className={css.section} aria-label="引用它的表">
              <h4 className={css.sectionTitle}>
                <ArrowDownLeft size={13} aria-hidden="true" />
                引用它的表 <span className={css.count}>{incoming.length}</span>
              </h4>
              {incoming.length === 0 ? (
                <p className={css.muted}>导读中未找到引用本表的其他表</p>
              ) : (
                <ul className={css.relations}>
                  {incoming.map((r) => (
                    <RelationCard
                      key={r.key}
                      kind="in"
                      relation={r}
                      repeated={repeated(r.from)}
                      active={active}
                      onOpen={() => advance(r.index)}
                    />
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>

        {dbIssues.length > 0 ? (
          <section className={css.section} aria-label="数据表提示">
            <h4 className={css.sectionTitle}>
              <TriangleAlert size={13} aria-hidden="true" />
              提示
            </h4>
            <ul className={css.issues}>
              {dbIssues.map((issue, i) => (
                <li key={i}>{issue}</li>
              ))}
            </ul>
          </section>
        ) : null}
        {guide.steps[entity.step - 1]?.title ? (
          <p className={css.footNote}>
            位置：步骤 {entity.step}「{guide.steps[entity.step - 1]!.title}」第 {entity.file} 个文件
          </p>
        ) : null}
      </div>
    </div>
  );
}

function RelationCard({
  kind,
  relation,
  repeated,
  active,
  onOpen,
}: {
  kind: "in" | "out";
  relation: Relation;
  repeated: boolean;
  active: boolean;
  onOpen(): void;
}) {
  const { from, to, field, index: targetIndex } = relation;
  const fromField = field.name;
  const toField = field.ref?.field ?? "";
  const missing = targetIndex < 0;
  const label = kind === "out" ? to : from;
  const text = `${from}.${fromField} → ${to}.${toField || "?"}`;
  const missingReason = repeated ? `${label} 重名，无法确定目标表` : `${label} 未在本次导读中收录`;
  return (
    <li className={css.relation} data-kind={kind} data-missing={missing ? "true" : "false"}>
      <div className={css.endpoints}>
        <code className={css.end}>{`${from}.${fromField}`}</code>
        {missing ? (
          <span className={css.connector} aria-hidden="true">
            <span className={css.connectorHead}>→</span>
          </span>
        ) : (
          <IconButton
            type="button"
            className={css.connectorBtn}
            disabled={!active}
            aria-label={`沿关系打开 ${label}`}
            title={text}
            onClick={() => {
              if (active) onOpen();
            }}
          >
            <span className={css.connectorHead}>→</span>
          </IconButton>
        )}
        <code className={css.end}>{`${to}.${toField || "?"}`}</code>
      </div>
      <div className={css.relationFoot}>
        {missing ? (
          <span className={css.missing} title={missingReason}>
            <TriangleAlert size={12} aria-hidden="true" />
            {repeated ? "重名" : "未收录"}
          </span>
        ) : (
          <Button
            type="button" variant="link"
            className={css.openBtn}
            disabled={!active}
            aria-label={`打开 ${label}`}
            onClick={() => {
              if (active) onOpen();
            }}
          >
            <span className={css.arrow} aria-hidden="true">
              →
            </span>
            <span>打开 {label}</span>
          </Button>
        )}
      </div>
    </li>
  );
}
