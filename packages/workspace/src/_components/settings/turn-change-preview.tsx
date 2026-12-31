import { useRef, useState } from "react";
import { createTwoFilesPatch } from "diff";
import { Button } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { ManagementSelect } from "../management";
import { Patch, parseDiff } from "../tools/review";
import { TurnChangeSummary } from "../tools/turn-change-summary";
import styles from "./navigation-preview.module.css";

// The preview uses the same patch for its counts and its review dialog.
function example(path: string, before: string, after: string) {
  const patch = createTwoFilesPatch(path, path, before, after);
  const counts = parseDiff(patch);
  return { path, patch, additions: counts?.additions, deletions: counts?.deletions };
}

const samples = [
  [
    example("src/pages/SelfServiceBI/__tests__/categoryColor.test.tsx",
      `it("uses the first color for empty categories", () => {
  expect(colorFor(null)).toBe(first);
  expect(colorFor("")).toBe(first);
  expect(colorFor(" ")).toBe(first);
  expect(colorFor(undefined)).toBe(first);
  expect(colorFor("  ")).toBe(first);
});
`, `it("uses the fallback for empty categories", () => {
  expect(colorFor(null)).toBe(fallback);
  expect(colorFor("")).toBe(fallback);
  expect(colorFor(" ")).toBe(fallback);
  expect(colorFor(undefined)).toBe(fallback);
  expect(colorFor("  ")).toBe(fallback);
});
`),
    example("src/pages/SelfServiceBI/components/charts/BiPlot.tsx",
      `const first = palette[0];
function colorFor(category: string) {
  const index = categories.indexOf(category);
  return palette[index] ?? first;
}

const series = rows.map(row => ({
  ...row,
  color: colorFor(row.category)
}));
`, `const fallback = theme.muted;
const colorFor = (value?: string | null) => {
  const key = value?.trim();
  if (!key) return fallback;
  return palette[categories.indexOf(key)] ?? fallback;
};

const series = rows.map(item => ({
  ...item,
  color: colorFor(item.category),
}));
`),
  ],
  [example("src/components/toolbar.module.css",
    ".tools { gap: var(--ev-space-2); }\n", ".tools { gap: var(--ev-space-1); }\n")],
  ["chart", "toolbar", "report", "search", "editor"].map(name =>
    example(`src/pages/${name}/index.tsx`,
      'import { Button } from "./button";\n', 'import { Button } from "@best/ui/button";\n')),
];

export function TurnChangePreview({ conversation, undone, onUndo }: {
  conversation: number;
  undone: boolean;
  onUndo(): void;
}) {
  const [dialog, show] = useState<number | "undo">();
  const cancel = useRef<HTMLButtonElement>(null);
  const sample = samples[conversation - 1];
  if (!sample) return null;
  const close = () => show(undefined);
  return (
    <>
      <TurnChangeSummary id={"sample-" + conversation}
        files={sample.map((file, index) => ({ ...file, undone, onPreview: () => show(index) }))}
        onUndo={() => show("undo")} />
      {typeof dialog === "number" && (
        <Dialog title="查看变更" size="lg" onClose={close} dismissOnBackdrop>
          <div className={styles.patch}>
            <ManagementSelect aria-label="查看示例文件" value={dialog}
              onChange={event => show(Number(event.target.value))}>
              {sample.map(({ path }, index) => <option key={path} value={index}>{path}</option>)}
            </ManagementSelect>
            <Patch key={dialog} patch={sample[dialog].patch} split={false} />
          </div>
        </Dialog>
      )}
      {dialog === "undo" && (
        <Dialog title="撤销本轮变更？" size="sm" onClose={close} initialFocus={cancel}
          description="仅撤销当前会话的示例变更，不会修改本机文件。"
          footer={<>
            <Button ref={cancel} variant="outline" onClick={close}>取消</Button>
            <Button onClick={() => { close(); onUndo(); }}>撤销示例变更</Button>
          </>} />
      )}
    </>
  );
}
