// Orca 1.4.214 · MIT · see desktop/third-party/orca-LICENSE.txt
// renderer/src/lib/workspace/tabs/order/reconcile-tab-order.ts
/** Keep surviving stored order and append missing IDs in input type order. */
export function reconcileTabOrder(
  storedOrder: string[] | undefined,
  terminalIds: string[],
  editorIds: string[],
  browserIds: string[] = [],
  simulatorIds: string[] = [],
  agentSessionIds: string[] = [],
): string[] {
  const validIds = new Set([
    ...terminalIds,
    ...editorIds,
    ...browserIds,
    ...simulatorIds,
    ...agentSessionIds,
  ]);
  // Deduplicate at the render boundary because persisted drop/move/hydration races can leave repeated React keys.
  const result: string[] = [];
  for (const id of storedOrder ?? []) {
    if (validIds.delete(id)) {
      result.push(id);
    }
  }
  for (const id of validIds) {
    result.push(id);
  }
  return result;
}
