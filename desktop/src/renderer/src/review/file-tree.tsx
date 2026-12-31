import { FileTreeView } from "@best/workspace/tools/review";
import { reviewError, type Open, type ReviewContext } from "./review";

export function FileTree({
  rootPath,
  context,
  revision,
  onOpen,
  onRefresh,
  refreshDisabled,
}: {
  rootPath?: string;
  context: Pick<ReviewContext, "project" | "active" | "fileVersion" | "review">;
  revision: number;
  onOpen: Open;
  onRefresh?(): void;
  refreshDisabled?: boolean;
}) {
  const { project, active, fileVersion, review } = context;
  return (
    <FileTreeView
      key={JSON.stringify([project.id, rootPath])}
      title={rootPath || project.alias || project.name}
      active={active && project.authorized}
      rootPath={rootPath}
      revision={JSON.stringify([fileVersion, revision])}
      onOpen={(path) => onOpen({ kind: "file", path })}
      onRefresh={onRefresh}
      refreshDisabled={refreshDisabled}
      load={async (path) => {
        try {
          const result = await review({
            op: "tree",
            projectId: project.id,
            path,
          });
          if (result.op !== "tree") throw new Error("读取结果类型不匹配。");
          return result;
        } catch (error) {
          throw new Error(reviewError(error));
        }
      }}
    />
  );
}
