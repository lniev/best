import { useContext, useSyncExternalStore } from "react";
import { WorkspaceApiContext } from "../../api";

const noSubscription = () => () => {};

// Invalidate open details on an auth change, even before the chat reloads.
export function useCloudViewer(expectedId: string) {
  const api = useContext(WorkspaceApiContext);
  const readUser = () => api?.auth.getSnapshot().user?.id;
  const userId = useSyncExternalStore(
    api?.auth.subscribe ?? noSubscription,
    readUser,
    readUser,
  );
  return { api, current: !api || String(userId) === expectedId };
}
