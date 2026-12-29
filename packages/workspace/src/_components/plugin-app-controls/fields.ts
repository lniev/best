import {
  preparePluginAppReadSchema,
  type PluginAppFields,
} from "@best/contracts";
import { accepts } from "../../plugin-app-host/validation";

export type Field = NonNullable<PluginAppFields["properties"]>[string];
// Optional children are absent until explicitly added. Do not expand
// minItems eagerly: a nested array may describe far more than 4 KiB.
export type Draft = string | { [name: string]: Draft } | Draft[];

export function blank(field: Field): Draft {
  if (field.type === "array") return [];
  if (field.type !== "object") return "";
  const required = new Set(field.required);
  return Object.fromEntries(
    Object.entries(field.properties ?? {})
      .filter(([key]) => required.has(key))
      .map(([key, child]) => [key, blank(child)]),
  );
}

export function fieldHint(field: Field) {
  switch (field.type) {
    case "object":
      return "对象";
    case "array":
      return (
        "列表，" +
        (field.minItems ?? 0) +
        " 至 " +
        (field.maxItems ?? 256) +
        " 项"
      );
    case "boolean":
      return "是或否";
    case "string":
      return field.format
        ? "UTC 时间，格式为 年-月-日T时:分:秒Z"
        : "从列表中选择";
    default:
      return [
        field.type === "integer" ? "整数" : "数字",
        field.minimum !== undefined ? "最小 " + field.minimum : "",
        field.maximum !== undefined ? "最大 " + field.maximum : "",
      ]
        .filter(Boolean)
        .join("，");
  }
}

export class InvalidField extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(message);
    this.path = path;
  }
}

function read(field: Field, draft: Draft, path: string): unknown {
  const invalid = () => {
    throw new InvalidField(
      path,
      "请检查" + (path || "参数") + "，需要填写" + fieldHint(field) + "。",
    );
  };
  if (field.type === "object") {
    if (!draft || typeof draft !== "object" || Array.isArray(draft))
      return invalid();
    const props = field.properties ?? {};
    if (Object.keys(draft).some((key) => !Object.hasOwn(props, key)))
      return invalid();
    return Object.fromEntries(
      Object.entries(props).flatMap(([key, child]) => {
        const childPath = path ? path + "." + key : key;
        if (Object.hasOwn(draft, key))
          return [[key, read(child, draft[key], childPath)]];
        if (field.required?.includes(key))
          throw new InvalidField(childPath, "请填写 " + childPath + "。");
        return [];
      }),
    );
  }
  if (field.type === "array") {
    if (
      !Array.isArray(draft) ||
      draft.length < (field.minItems ?? 0) ||
      draft.length > (field.maxItems ?? 256)
    )
      return invalid();
    return draft.map((child, index) =>
      read(field.items, child, path + "[" + (index + 1) + "]"),
    );
  }
  if (typeof draft !== "string" || !draft) return invalid();
  let value: unknown = draft;
  if (field.type === "boolean") {
    if (draft !== "true" && draft !== "false") return invalid();
    value = draft === "true";
  } else if (field.type !== "string") {
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(draft))
      return invalid();
    if (field.type === "integer" && !/^-?(?:0|[1-9]\d*)$/.test(draft))
      return invalid();
    const number = Number(draft);
    if (
      !Number.isFinite(number) ||
      (number === 0 && /[1-9]/.test(draft.split(/[Ee]/)[0])) ||
      Object.is(number, -0) ||
      (Number.isInteger(number) && !Number.isSafeInteger(number))
    )
      return invalid();
    value = number;
  }
  return accepts(field, value) ? value : invalid();
}

export function formArguments(fields: PluginAppFields, draft: Draft) {
  const parsed = preparePluginAppReadSchema.shape.args.safeParse(
    read(fields, draft, ""),
  );
  if (!parsed.success || !accepts(fields, parsed.data))
    throw new InvalidField("", "请检查参数内容和大小后重试。");
  return parsed.data;
}
