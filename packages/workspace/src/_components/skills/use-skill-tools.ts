import { useQuery } from "@tanstack/react-query";
import { type SkillDependencies, type SkillTool } from "@best/contracts";
import { useWorkspaceApi } from "../../api";
import { fetchSkillTools } from "../../_lib/skill-api";

export function useSkillTools(userId: string) {
  const { api } = useWorkspaceApi();
  const query = useQuery({
    queryKey: ["skills", userId, "tools"],
    queryFn: ({ signal }) => fetchSkillTools(api, signal),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    networkMode: "always",
  });

  return {
    loading: query.isFetching,
    failed: !!query.error,
    // Never fall back to a previously available status after a failed refresh.
    items: query.isFetching || query.error ? [] : (query.data?.list ?? []),
    refresh: () => void query.refetch(),
  };
}

export type ToolCatalog = ReturnType<typeof useSkillTools>;
export type DependencyChoice = keyof SkillDependencies | "none";

export function changeDependency(
  { requires = [], optional = [] }: Partial<SkillDependencies>,
  tool: SkillTool | undefined,
  id: string,
  choice: DependencyChoice,
): SkillDependencies {
  if (choice !== "none" && (tool?.id !== id || tool.status !== "available"))
    return { requires, optional };
  const next = {
    requires: requires.filter((item) => item !== id),
    optional: optional.filter((item) => item !== id),
  };
  if (choice !== "none") next[choice].push(id);
  return next;
}
