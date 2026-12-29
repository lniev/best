import { useState } from "react";
import { useSession } from "../../session";
import { useWorkspaceApi } from "../../api";
import { ExecutionImageGallery } from "./execution-image-gallery";

export function CloudExecutionImages({
  messageId,
  ids,
}: {
  messageId: string;
  ids: readonly string[];
}) {
  const { api, auth } = useWorkspaceApi();
  const { session } = useSession();
  const [ownerId] = useState(() => {
    const snapshot = auth.getSnapshot();
    return snapshot.status === "authenticated" ? snapshot.user.id : null;
  });
  const user = session.status === "authenticated" ? session.user : null;
  if (!user || user.id !== ownerId) return null;
  return (
    <ExecutionImageGallery
      ids={ids}
      owner={`${user.id}:${messageId}`}
      load={(imageId, variant, signal) => {
        const snapshot = auth.getSnapshot();
        if (snapshot.status !== "authenticated" || snapshot.user.id !== user.id) {
          return Promise.reject(new DOMException("Aborted", "AbortError"));
        }
        return api.getExecutionImage(messageId, imageId, variant, { signal });
      }}
    />
  );
}
