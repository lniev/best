import type { LocalContext, LocalProject } from "@best/desktop-sdk";

export { attachmentIssue, readAttachment } from "@best/workspace/context";

export function linkedFolders(project?: LocalProject, projects?: readonly LocalProject[]) {
  if (!project?.workspaceId || !project.authorized || project.projectless) return [];
  return (projects ?? [])
    .filter(folder => folder.id !== project.id && !folder.projectless &&
      folder.authorized && folder.workspaceId === project.workspaceId)
    .sort((a, b) => (a.folderPosition ?? 0) - (b.folderPosition ?? 0));
}

export function sameReference(a: LocalContext, b: LocalContext) {
  if (a.kind === "file" && b.kind === "file")
    return a.path === b.path && a.folderId === b.folderId;
  return a.kind === "directory" && b.kind === "directory" && a.path === b.path;
}
