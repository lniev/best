import { Button } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { PluginAppFields, PreparePluginAppRead } from "@best/contracts";
import {
  blank,
  fieldHint,
  formArguments,
  InvalidField,
  type Draft,
  type Field,
} from "./fields";
import styles from "./controls.module.css";

type InputProps = {
  field: Field;
  path: string;
  value: Draft;
  update(value: Draft): void;
  invalid?: string;
  errorId: string;
};

function Entry({ field, path, value, update, invalid, errorId }: InputProps) {
  if (field.type === "object") {
    if (typeof value !== "object" || Array.isArray(value)) return null;
    const entries = Object.entries(field.properties ?? {});
    return (
      <div className={styles.group}>
        {!entries.length && <p>此项无需填写参数。</p>}
        {entries.map(([key, child]) => {
          const name = path ? path + "." + key : key;
          const included = Object.hasOwn(value, key);
          return (
            <div className={styles.branch} key={key}>
              {!field.required?.includes(key) && (
                <label className={styles.optional}>
                  <input
                    type="checkbox"
                    checked={included}
                    onChange={(e) => {
                      const next = { ...value };
                      if (e.currentTarget.checked) next[key] = blank(child);
                      else delete next[key];
                      update(next);
                    }}
                  />
                  添加可选项 <bdi>{key}</bdi>
                </label>
              )}
              {included && (
                <Entry
                  field={child}
                  path={name}
                  value={value[key]}
                  invalid={invalid}
                  errorId={errorId}
                  update={(next) => update({ ...value, [key]: next })}
                />
              )}
            </div>
          );
        })}
      </div>
    );
  }
  if (field.type === "array") {
    if (!Array.isArray(value)) return null;
    const max = field.maxItems ?? 256;
    return (
      <fieldset className={styles.list}>
        <legend>
          <bdi>{path}</bdi> · {fieldHint(field)}
        </legend>
        {value.map((item, i) => (
          <div key={i} className={styles.item}>
            <Entry
              field={field.items}
              path={path + "[" + (i + 1) + "]"}
              value={item}
              invalid={invalid}
              errorId={errorId}
              update={(next) =>
                update(value.map((old, index) => (index === i ? next : old)))
              }
            />
            <Button variant="outline"
              type="button"
              onClick={() => update(value.filter((_, index) => index !== i))}
            >
              移除第 {i + 1} 项
            </Button>
          </div>
        ))}
        <Button variant="outline"
          type="button"
          aria-invalid={invalid === path}
          aria-describedby={invalid === path ? errorId : undefined}
          disabled={value.length >= max}
          onClick={() => update([...value, blank(field.items)])}
        >
          添加一项
        </Button>
      </fieldset>
    );
  }
  if (typeof value !== "string") return null;
  const choices =
    field.type === "boolean"
      ? ["true", "false"]
      : field.type === "string"
        ? field.enum
        : undefined;
  return (
    <label className={styles.field}>
      <span>
        <bdi>{path}</bdi> · {fieldHint(field)}
      </span>
      {choices ? (
        <select className="ev-field"
          autoComplete="off"
          required
          value={value}
          aria-invalid={invalid === path}
          aria-describedby={invalid === path ? errorId : undefined}
          onChange={(event) => update(event.currentTarget.value)}
        >
          <option value="">请选择</option>
          {choices.map((choice) => (
            <option key={choice} value={choice}>
              {field.type === "boolean"
                ? choice === "true"
                  ? "是"
                  : "否"
                : choice}
            </option>
          ))}
        </select>
      ) : (
        <Input
          type="text"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          autoCapitalize="off"
          inputMode={field.type === "string" ? "text" : "decimal"}
          required
          value={value}
          aria-invalid={invalid === path}
          aria-describedby={invalid === path ? errorId : undefined}
          placeholder={
            field.type === "string" ? "例如 2026-12-25T00:00:00Z" : undefined
          }
          onChange={(event) => update(event.currentTarget.value)}
        />
      )}
    </label>
  );
}

export function AppForm({
  fields,
  prepare,
  cancel,
}: {
  fields: PluginAppFields;
  prepare(args: PreparePluginAppRead["args"], event: MouseEvent): void;
  cancel(): void;
}) {
  const [value, setValue] = useState(() => blank(fields));
  const [error, setError] = useState<InvalidField>();
  const root = useRef<HTMLDivElement>(null);
  const errorId = useId();
  useLayoutEffect(() => {
    if (!error) return;
    const first =
      root.current?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
      root.current?.querySelector<HTMLElement>('[role="alert"]');
    first?.focus();
  }, [error]);
  return (
    <div ref={root}>
      <Entry
        field={fields}
        value={value}
        path=""
        invalid={error?.path}
        errorId={errorId}
        update={(next) => {
          setValue(next);
          setError(undefined);
        }}
      />
      {error && (
        <p id={errorId} className={styles.error} role="alert" tabIndex={-1}>
          {error.message}
        </p>
      )}
      <p>下一步只核对参数。你允许后才会调用工具。</p>
      <div className={styles.actions}>
        <Button variant="outline" type="button" onClick={cancel}>
          取消查询
        </Button>
        <Button
          type="button"
          onClick={(event) => {
            if (!event.nativeEvent.isTrusted) return;
            let args;
            try {
              args = formArguments(fields, value);
            } catch (problem) {
              setError(
                problem instanceof InvalidField
                  ? problem
                  : new InvalidField("", "请检查参数。"),
              );
              return;
            }
            prepare(args, event.nativeEvent);
          }}
        >
          核对参数
        </Button>
      </div>
    </div>
  );
}
