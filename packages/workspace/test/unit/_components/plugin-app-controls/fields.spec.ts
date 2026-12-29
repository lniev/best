import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginAppFieldsSchema } from "@best/contracts";
import {
  blank,
  formArguments,
  InvalidField,
} from "../../../../src/_components/plugin-app-controls/fields";

const closed = (
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) => ({ type: "object", additionalProperties: false, properties, required });
const time = { type: "string", format: "date-time" };
const fields = pluginAppFieldsSchema.parse(
  closed(
    {
      from: time,
      until: time,
      group: closed({
        scope: { type: "string", enum: ["all", "team"] },
        future: { type: "boolean" },
      }),
      days: {
        type: "array",
        minItems: 1,
        maxItems: 2,
        items: { type: "integer", minimum: 1, maximum: 7 },
      },
      fraction: { type: "number", minimum: 0, maximum: 1 },
    },
    ["from", "until", "group", "days"],
  ),
);
const valid = {
  from: "2026-12-24T16:00:00Z",
  until: "2026-12-25T16:00:00Z",
  group: { scope: "all", future: "false" },
  days: ["1", "7"],
};

test("starts with no answers, no array expansion and no implied optional value", () => {
  assert.deepEqual(blank(fields), {
    from: "",
    until: "",
    group: { scope: "", future: "" },
    days: [],
  });
  const optional = pluginAppFieldsSchema.parse(closed({ nested: fields }, []));
  assert.deepEqual(formArguments(optional, blank(optional)), {});
});

test("uses exact UTC values, explicit false, enum members and numeric bounds", () => {
  const expected = {
    ...valid,
    group: { scope: "all", future: false },
    days: [1, 7],
  };
  assert.deepEqual(formArguments(fields, valid), expected);
  assert.deepEqual(formArguments(fields, { ...valid, fraction: "0.5" }), {
    ...expected,
    fraction: 0.5,
  });
  assert.deepEqual(formArguments(fields, { ...valid, fraction: "0" }), {
    ...expected,
    fraction: 0,
  });
});

test("rejects unadvertised keys, invented options, incomplete dates and bad array paths", () => {
  for (const invalid of [
    { ...valid, another: "value" },
    { ...valid, from: "2026-02-29T12:00:00Z" },
    { ...valid, until: "12:00" },
    { ...valid, group: { scope: "all" } },
    { ...valid, group: { ...valid.group, admin: "true" } },
    { ...valid, group: { ...valid.group, scope: "unknown" } },
    { ...valid, group: { ...valid.group, future: "" } },
    { ...valid, days: [] },
    { ...valid, fraction: "1e-400" },
    { ...valid, days: ["1", "3", "4"] },
    ...[
      "",
      " ",
      "01",
      "8",
      "0",
      "-0",
      "1.3",
      "1.000000000000000001",
      "NaN",
      "0x01",
      "Infinity",
      "1e999",
    ].map((v) => ({ ...valid, days: [v] })),
  ])
    assert.throws(() => formArguments(fields, invalid), InvalidField);
  assert.throws(() => formArguments(fields, { ...valid, days: ["2", "8"] }), {
    path: "days[2]",
  });
});

test("enforces the shared argument budget even when each nested item is valid", () => {
  const schema = pluginAppFieldsSchema.parse(
    closed({ dates: { type: "array", items: time } }),
  );
  assert.throws(
    () => formArguments(schema, { dates: Array(200).fill(valid.from) }),
    InvalidField,
  );
});
