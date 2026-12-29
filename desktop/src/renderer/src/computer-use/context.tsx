import {
  createContext,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  ComputerUseBridge,
  ComputerUseCommand,
  ComputerUseState,
} from "@best/desktop-sdk";

type ComputerUseContextValue = {
  state?: ComputerUseState;
  supported: boolean;
  pending: boolean;
  issue?: string;
  run(command: ComputerUseCommand): void;
};

type Props = {
  bridge: ComputerUseBridge | undefined;
  userId: number;
  children: ReactNode;
};

const ISSUE = "电脑操作暂不可用，请重试。";
const noop = () => {};
const unavailable: ComputerUseContextValue = {
  supported: false,
  pending: false,
  run: noop,
};
const Context = createContext<ComputerUseContextValue>(unavailable);

export function createComputerStore(
  bridge: ComputerUseBridge | undefined,
  userId: number,
) {
  const supported = !!bridge;
  const listeners = new Set<() => void>();
  let current: ComputerUseContextValue = { supported, pending: false, run };
  let session = 0;
  let seq = 0;
  let unsubscribeBridge: (() => void) | undefined;
  let unsubscribeLifecycle: (() => void) | undefined;
  let subscribed = false;
  let paused = false;
  let fresh = false;
  let epoch = 0;

  const emit = (next: ComputerUseContextValue) => {
    current = next;
    listeners.forEach((fn) => fn());
  };
  const clear = (issue?: string) => {
    ++seq;
    emit({ supported, pending: false, issue, run });
  };
  const accept = (next: ComputerUseState, mine: number) => {
    if (mine !== session) return;
    if (!next || next.userId !== userId) return clear(ISSUE);
    const floor = fresh ? -1 : (current.state?.revision ?? -1);
    fresh = false;
    if (next.revision >= floor) {
      emit({ ...current, state: next, issue: undefined });
    }
  };
  const fail = (id: number, mineEpoch: number) => {
    if (id !== seq || mineEpoch !== epoch) return;
    emit({ ...current, pending: false, issue: ISSUE });
  };

  function run(command: ComputerUseCommand) {
    if (!bridge || !listeners.size || paused) return;
    const mine = session;
    const mineEpoch = epoch;
    const id = ++seq;
    const latest = () => mine === session && id === seq && mineEpoch === epoch;
    emit({ ...current, pending: true, issue: undefined });
    let result: Promise<ComputerUseState>;
    try {
      result = bridge.request(command);
    } catch {
      if (latest()) fail(id, mineEpoch);
      return;
    }
    Promise.resolve(result).then(
      (next) => {
        if (!latest()) return;
        emit({ ...current, pending: false, issue: undefined });
        if (!next || next.userId !== userId) return clear(ISSUE);
        accept(next, mine);
      },
      () => {
        if (latest()) fail(id, mineEpoch);
      },
    );
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (!subscribed) {
        subscribed = true;
        paused = false;
        let mine = session;
        if (bridge) {
          try {
            unsubscribeBridge = bridge.subscribe((next) => {
              if (mine !== session || paused) return;
              if (!next || next.userId !== userId) return clear(ISSUE);
              accept(next, mine);
            });
          } catch {
            if (mine === session) emit({ ...current, issue: ISSUE });
          }
          if (mine === session) {
            try {
              unsubscribeLifecycle = bridge.onLifecycle?.((event) => {
                if (mine !== session) return;
                if (event === "reset") {
                  paused = true;
                  fresh = false;
                  ++epoch;
                  clear();
                } else {
                  paused = false;
                  fresh = true;
                  ++epoch;
                  emit({
                    ...current,
                    state: undefined,
                    pending: false,
                    issue: undefined,
                  });
                  if (listeners.size) run({ op: "status" });
                }
              });
            } catch {
              /* lifecycle notifications are optional */
            }
            mine = session;
          }
          if (mine === session) run({ op: "status" });
        }
      }
      return () => {
        if (!listeners.delete(listener) || listeners.size) return;
        subscribed = false;
        paused = false;
        fresh = false;
        ++session;
        const stop = unsubscribeBridge;
        unsubscribeBridge = undefined;
        stop?.();
        const stopLifecycle = unsubscribeLifecycle;
        unsubscribeLifecycle = undefined;
        stopLifecycle?.();
        clear();
      };
    },
    snapshot: (): ComputerUseContextValue => current,
    run,
  };
}

export function ComputerUseProvider({ bridge, userId, children }: Props) {
  const store = useMemo(
    () => createComputerStore(bridge, userId),
    [bridge, userId],
  );
  const value = useSyncExternalStore(store.subscribe, store.snapshot);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useComputerUse() {
  return useContext(Context);
}
