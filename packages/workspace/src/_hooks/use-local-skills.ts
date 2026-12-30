import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useExtensionSlots, useSession } from "../session";
import type { LocalSkillDetail, LocalSkillSummary } from "@best/contracts";
import { localSkillDetailSchema, localSkillListSchema } from "@best/contracts";

const READ_ERROR = "技能已变化或不可用，请刷新后重试";
const LIST_ERROR = "技能列表加载失败，请重试";
const CONFIGURE_ERROR = "技能更新失败，请刷新后重试";
const REFRESH_EVENT = "best:local-skills:refresh";

function notifyRefresh() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(REFRESH_EVENT));
}

type Snapshot = { skills: LocalSkillSummary[]; warnings: string[]; truncated: boolean };
type SessionValue = ReturnType<typeof useSession>["session"];

type State = {
  session: SessionValue | null;
  generation: number;
  snapshot: Snapshot | null;
  loading: boolean;
  error: string;
};

export function useLocalSkills() {
  const { auth, session } = useSession();
  const slots = useExtensionSlots();
  const bridge = slots?.localSkills;
  const local = !!slots?.requestLogin;
  const epochRef = useRef(0);
  const mountedRef = useRef(false);
  const [generation, setGeneration] = useState(0);
  const [state, setState] = useState<State>({
    session: null,
    generation: -1,
    snapshot: null,
    loading: false,
    error: "",
  });

  const isLiveSession = useCallback(
    (target: SessionValue) =>
      auth?.getSnapshot() === target && (local
        ? target.status === "anonymous" || target.status === "error"
        : target.status === "authenticated"),
    [auth, local],
  );
  const synced = state.session === session && state.generation === generation;
  const live = isLiveSession(session);
  const available = Boolean(bridge) && live;
  const current = synced && live;

  useLayoutEffect(() => {
    mountedRef.current = true;
    const epoch = ++epochRef.current;
    if (!available || !bridge)
      return () => {
        mountedRef.current = false;
      };
    let cancelled = false;
    const finish = (snapshot: Snapshot | null, error: string) => {
      if (
        cancelled ||
        !mountedRef.current ||
        epoch !== epochRef.current ||
        !isLiveSession(session)
      )
        return;
      setState({ session, generation, snapshot, loading: false, error });
    };
    queueMicrotask(() => {
      if (
        cancelled ||
        !mountedRef.current ||
        epoch !== epochRef.current ||
        !isLiveSession(session)
      )
        return;
      bridge.list().then(
        (raw) => {
          if (
            cancelled ||
            !mountedRef.current ||
            epoch !== epochRef.current ||
            !isLiveSession(session)
          )
            return;
          const parsed = localSkillListSchema.safeParse(raw);
          if (!parsed.success) {
            finish(null, LIST_ERROR);
            return;
          }
          const next = parsed.data;
          finish(
            { skills: next.skills, warnings: next.warnings, truncated: next.truncated },
            "",
          );
        },
        () => {
          finish(null, LIST_ERROR);
        },
      );
    });
    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, [available, bridge, generation, isLiveSession, session]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onRefresh = () => setGeneration((n) => n + 1);
    window.addEventListener(REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(REFRESH_EVENT, onRefresh);
  }, []);

  const reload = useCallback(() => {
    setGeneration((n) => n + 1);
    notifyRefresh();
  }, []);

  const read = useCallback(
    (row: LocalSkillSummary): Promise<LocalSkillDetail> => {
      const epoch = epochRef.current;
      const valid = () =>
        mountedRef.current && epoch === epochRef.current && isLiveSession(session);
      if (!bridge || !current || !valid()) return Promise.reject(new Error(READ_ERROR));
      return bridge.read(row.id, row.revision).then(
        (raw) => {
          if (!valid()) throw new Error(READ_ERROR);
          const parsed = localSkillDetailSchema.safeParse(raw);
          if (
            !parsed.success ||
            parsed.data.id !== row.id ||
            parsed.data.revision !== row.revision
          ) {
            throw new Error(READ_ERROR);
          }
          return parsed.data;
        },
        () => {
          throw new Error(READ_ERROR);
        },
      );
    },
    [bridge, current, isLiveSession, session],
  );

  const loadingValue = available && (!synced || state.loading);
  const canConfigure = Boolean(bridge?.configure) && live && !loadingValue;
  const configure = useCallback(
    (
      row: LocalSkillSummary,
      enabled: boolean,
      autoTrigger: boolean,
    ): Promise<void> => {
      const epoch = epochRef.current;
      const valid = () =>
        mountedRef.current && epoch === epochRef.current && isLiveSession(session);
      const target = bridge;
      const configureFn = target?.configure;
      if (!target || !configureFn || !current || !valid()) {
        return Promise.reject(new Error(CONFIGURE_ERROR));
      }
      let pending: Promise<unknown>;
      try {
        pending = configureFn.call(target, row.id, row.revision, enabled, autoTrigger);
      } catch {
        return Promise.reject(new Error(CONFIGURE_ERROR));
      }
      return pending.then(
        (raw) => {
          if (!valid()) throw new Error(CONFIGURE_ERROR);
          if (!localSkillListSchema.safeParse(raw).success) {
            throw new Error(CONFIGURE_ERROR);
          }
          notifyRefresh();
        },
        () => {
          throw new Error(CONFIGURE_ERROR);
        },
      );
    },
    [bridge, current, isLiveSession, session],
  );

  const shown =
    current && state.session === session && state.generation === generation
      ? state.snapshot
      : null;
  return {
    available,
    skills: shown?.skills ?? [],
    loading: loadingValue,
    error: current ? state.error : "",
    warnings: shown?.warnings ?? [],
    truncated: shown?.truncated ?? false,
    reload,
    read,
    canConfigure,
    configure,
  };
}
