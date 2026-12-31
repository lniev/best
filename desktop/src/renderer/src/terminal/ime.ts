// xterm turns keydowns during a composition into terminal input and cancels
// their browser default, so candidate keys (Space, digits, Enter, arrows...)
// never reach the input method. Keys owned by an active composition must
// bypass xterm and keep their native default; xterm then commits the text on
// compositionend. Adapted from Orca terminal-pane IME guards
// (desktop/third-party/orca-LICENSE.txt).
export type TerminalImeKeyEvent = {
  type: string;
  key: string;
  keyCode?: number;
  isComposing?: boolean;
  repeat?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
};

export type TerminalImeGuard = {
  start(): void;
  update(data: string): void;
  end(): void;
  input(inputType: string | undefined): void;
  reset(): void;
  ownsKeyEvent(event: TerminalImeKeyEvent): boolean;
};

// Sogou/fcitx candidate keys can arrive as plain events; keep them from xterm
// encoding and browser insertion during a short trailing window.
export const IME_CANDIDATE_GUARD_MS = 250;
// Suppressed keys produce no input event to unstick a missed compositionend.
export const IME_COMPOSITION_STALE_MS = 10_000;

const CANDIDATE_KEYS = new Set([" ", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);

function isCandidateKey(event: TerminalImeKeyEvent): boolean {
  return (
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    CANDIDATE_KEYS.has(event.key)
  );
}

export function createTerminalImeGuard(
  options: { platform?: string; now?: () => number } = {},
): TerminalImeGuard {
  const now = options.now ?? (() => performance.now());
  // A bare macOS/Linux/Android 229 keydown schedules xterm's textarea-diff
  // commit; Windows keeps it suppressed because it races the preedit.
  const passesStandalone229 = !/^Win/i.test(options.platform ?? "");
  let active = false;
  let lastCompositionAt = 0;
  let sawEmptyUpdate = false;
  let endedAt: number | null = null;
  const pendingReleases = new Map<string, number>();

  function pending(key: string, at: number): boolean {
    const until = pendingReleases.get(key);
    if (until === undefined) return false;
    if (at <= until) return true;
    pendingReleases.delete(key);
    return false;
  }

  function arm(key: string, at: number) {
    pendingReleases.set(key, at + IME_CANDIDATE_GUARD_MS);
  }

  function ownsKeyEvent(event: TerminalImeKeyEvent): boolean {
    const at = now();
    const composing = active && at - lastCompositionAt <= IME_COMPOSITION_STALE_MS;
    if (composing) {
      // The input method owns every key while a composition session is live.
      if (event.type === "keydown" && !event.repeat && isCandidateKey(event))
        arm(event.key, at);
      return true;
    }
    if (event.type !== "keydown" && event.type !== "keypress" && event.type !== "keyup")
      return false;
    if (event.isComposing === true) {
      // Idle 229 keydowns keep xterm's diff tracking for IMEs without a
      // compositionstart; all other composing events belong to the IME.
      return !(
        event.type === "keydown" &&
        event.keyCode === 229 &&
        passesStandalone229
      );
    }
    if (event.keyCode === 229) return event.type !== "keydown";
    if (event.type === "keyup") {
      if (isCandidateKey(event) && pending(event.key, at)) {
        pendingReleases.delete(event.key);
        return true;
      }
      return false;
    }
    if (event.type === "keypress")
      return isCandidateKey(event) && pending(event.key, at);
    if (!isCandidateKey(event)) {
      // A fresh non-candidate press proves ordinary typing resumed.
      if (event.repeat !== true) endedAt = null;
      return false;
    }
    if (event.repeat === true) return pending(event.key, at);
    pendingReleases.delete(event.key);
    if (endedAt !== null && at - endedAt <= IME_CANDIDATE_GUARD_MS) {
      arm(event.key, at);
      return true;
    }
    return false;
  }

  return {
    start() {
      active = true;
      lastCompositionAt = now();
      sawEmptyUpdate = false;
      endedAt = null;
      pendingReleases.clear();
    },
    update(data: string) {
      active = true;
      lastCompositionAt = now();
      // Empty Sogou/fcitx updates can leave candidates open; only end, a
      // non-composition input or blur deactivates the session.
      if (data === "") sawEmptyUpdate = true;
    },
    end() {
      const at = now();
      active = false;
      lastCompositionAt = at;
      // Only empty updates justify the trailing guard; a broader rule
      // swallows genuine typing.
      endedAt = sawEmptyUpdate ? at : null;
      sawEmptyUpdate = false;
    },
    input(inputType: string | undefined) {
      if (inputType === "insertCompositionText") return;
      active = false;
      endedAt = null;
      sawEmptyUpdate = false;
    },
    reset() {
      active = false;
      lastCompositionAt = 0;
      sawEmptyUpdate = false;
      endedAt = null;
      pendingReleases.clear();
    },
    ownsKeyEvent,
  };
}
