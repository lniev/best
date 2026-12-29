import type { BranchList } from "@best/desktop-sdk";

// Adapted from Orca 1.4.214 right-sidebar/source-control/branches/branch-picker-rows.ts
// (MIT, desktop/third-party/orca-LICENSE.txt). Keep occupied branches visible
// so the user can tell that a branch already has its own working directory.
const LOCAL_BRANCH_WINDOW = 50;
export function branchPickerRows(local: BranchList, query: string) {
  const name = query.trim();
  const normalized = name.toLowerCase();
  const current: BranchList["branches"] = [];
  const exact: BranchList["branches"] = [];
  const prefix: BranchList["branches"] = [];
  const rest: BranchList["branches"] = [];
  for (const row of local.branches) {
    const label = row.name.toLowerCase();
    if (row.name === local.current) current.push(row);
    else if (row.name === name) exact.push(row);
    else if (label.startsWith(normalized)) prefix.push(row);
    else if (label.includes(normalized)) rest.push(row);
  }
  return [...current, ...exact, ...prefix, ...rest].slice(
    0,
    LOCAL_BRANCH_WINDOW,
  );
}
