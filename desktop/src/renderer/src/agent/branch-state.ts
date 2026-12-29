import { hasTaskAnswer } from "../../../shared/task-parts";
import type { LocalBranch, LocalSnapshot, LocalTask } from "@best/contracts";

export function isAnswered(task: LocalTask): boolean {
  if (
    task.agentId === "best-local" ||
    task.status !== "completed" ||
    task.compact
  )
    return false;
  return hasTaskAnswer(task);
}

export function branchHead(
  snapshot: Pick<LocalSnapshot, "tasks" | "branches">,
  conversationId?: string,
): LocalTask | undefined {
  if (!conversationId) return undefined;
  const task = snapshot.tasks.find((t) => t.conversationId === conversationId);
  if (task) return task;
  const b = snapshot.branches?.find((x) => x.id === conversationId);
  if (!b) return undefined;
  return {
    id: b.id,
    conversationId: b.id,
    projectId: b.projectId,
    prompt: b.title,
    agentId: b.agentId,
    modelId: "default",
    createdAt: b.createdAt,
    status: "completed",
    events: [],
    changes: [],
  };
}

export function listingTasks(
  snapshot: Pick<LocalSnapshot, "tasks" | "branches">,
): LocalTask[] {
  const taskIds = new Set(snapshot.tasks.map((t) => t.conversationId));
  return [
    ...snapshot.tasks,
    ...(snapshot.branches ?? [])
      .filter((b) => !taskIds.has(b.id))
      .map((b) => ({
        id: b.id,
        conversationId: b.id,
        projectId: b.projectId,
        prompt: b.title,
        agentId: b.agentId,
        modelId: "default",
        createdAt: b.createdAt,
        status: "completed" as const,
        events: [],
        changes: [],
      })),
  ];
}

export function inheritedTurns(
  snapshot: Pick<LocalSnapshot, "tasks" | "branches">,
  branch: LocalBranch,
): LocalTask[] {
  const result: LocalTask[] = [];
  const stopPoints = [...branch.ancestorTaskIds, branch.throughTaskId];
  for (const stopId of stopPoints) {
    const idx = snapshot.tasks.findIndex((t) => t.id === stopId);
    if (idx < 0) return [];
    const stop = snapshot.tasks[idx];
    if (!stop || stop.projectId !== branch.projectId || !isAnswered(stop))
      return [];
    const conversationId = stop.conversationId;
    const prefix = snapshot.tasks
      .slice(0, idx + 1)
      .filter(
        (t) =>
          t.conversationId === conversationId &&
          t.projectId === branch.projectId &&
          isAnswered(t),
      );
    result.push(...prefix);
  }
  return result;
}

export function latestForkPoint(
  snapshot: Pick<LocalSnapshot, "tasks">,
  conversationId?: string,
): LocalTask | undefined {
  if (!conversationId) return undefined;
  return snapshot.tasks.findLast(
    (t) => t.conversationId === conversationId && isAnswered(t),
  );
}
