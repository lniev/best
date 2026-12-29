import {
  createContext,
  useContext,
  useId,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";

// The workspace is keyed by login. Only saved conversation IDs are shared
// across composers, since every independent side chat starts at slot "new".
export const ProjectFilePreferences = createContext<
  [Set<string>, Dispatch<SetStateAction<Set<string>>>] | null
>(null);

export function useProjectFilePreference(id: string | null, slot: string) {
  const local = useState(() => new Set<string>());
  const [disabled, update] = useContext(ProjectFilePreferences) ?? local;
  const instance = useId();
  const key = id ?? instance + "/" + slot;
  const enabled = !disabled.has(key);
  return {
    enabled,
    toggle() {
      update((previous) => {
        const next = new Set(previous);
        if (enabled) next.add(key);
        else next.delete(key);
        return next;
      });
    },
    promote(conversationId: string) {
      update((previous) => {
        if (!previous.has(key)) return previous;
        const next = new Set(previous);
        next.delete(key);
        next.add(conversationId);
        return next;
      });
    },
  };
}
