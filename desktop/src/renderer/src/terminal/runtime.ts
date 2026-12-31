import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type IDisposable } from "@xterm/xterm";
import type { TerminalOwner } from "@best/contracts";
import type { LocalAgentBridge, TerminalEvent } from "@best/desktop-sdk";
import type { TerminalPhase } from "@best/workspace/tools/terminal";
import { createTerminalImeGuard } from "./ime";

export type TerminalView = {
  phase: TerminalPhase;
  terminalId?: string;
  exitCode?: number;
  error?: string;
};

export type TerminalStartOptions = {
  owner?: TerminalOwner;
  title?: string;
};

// Adapted from Orca src/renderer/src/components/terminal-pane/input/terminal-user-input-signal.ts
// (MIT, desktop/third-party/orca-LICENSE.txt). onData includes terminal-generated replies.
export function receiveUserInput(terminal: Terminal, send: (text: string) => void) {
  const internal = terminal as unknown as {
    _core?: { coreService?: { onUserInput?(listener: () => void): IDisposable } };
  };
  let user = false;
  const provenance = internal._core?.coreService?.onUserInput?.(() => {
    user = true;
  });
  if (!provenance) throw new Error("终端无法验证输入来源，请更新桌面应用");
  const input = terminal.onData((text) => {
    const typed = user;
    user = false;
    if (typed && text) send(text);
  });
  return () => {
    input.dispose();
    provenance.dispose();
  };
}

function keyboard(
  terminal: Terminal,
  send: (text: string) => void,
  warn: (text: string) => void,
) {
  const field = terminal.textarea!;
  const scope = new AbortController();
  let ticket = 0;
  const capture = (event: Event) => {
    ticket = 0;
    if (!event.isTrusted || event.target !== field || document.activeElement !== field) {
      event.stopImmediatePropagation();
      return;
    }
    if (event instanceof ClipboardEvent) {
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text) || text.length > 16372) {
        event.preventDefault();
        event.stopImmediatePropagation();
        warn("粘贴已拦截。请使用不含控制字符的单行命令。");
        return;
      }
    }
    ticket = performance.now() + (event.type === "compositionend" ? 55 : 30);
  };
  for (const event of ["keydown", "keypress", "paste", "compositionend", "input"]) {
    // xterm installs its own capture listener on the field during open().
    // Capture on its ancestor first, including the very first keystroke.
    terminal.element!.addEventListener(event, capture, { capture: true, signal: scope.signal });
  }
  const ime = createTerminalImeGuard({ platform: navigator.platform });
  const composition = (event: Event) => {
    if (event.type === "compositionstart") ime.start();
    else if (event.type === "compositionupdate")
      ime.update((event as CompositionEvent).data ?? "");
    else if (event.type === "compositionend") ime.end();
    else if (event.type === "input")
      ime.input((event as InputEvent).inputType);
    else if (event.type === "blur") ime.reset();
  };
  for (const event of ["compositionstart", "compositionupdate", "compositionend", "input", "blur"]) {
    field.addEventListener(event, composition, { signal: scope.signal });
  }
  terminal.attachCustomKeyEventHandler((event) => !ime.ownsKeyEvent(event));
  const release = receiveUserInput(terminal, (data) => {
    if (performance.now() > ticket || !document.hasFocus() || document.activeElement !== field)
      return;
    ticket = 0;
    if (new TextEncoder().encode(data).length <= 16384) send(data);
    else warn("输入过长，请分段输入。");
  });
  return () => {
    scope.abort();
    release();
  };
}

export function mountTerminal(
  host: HTMLElement,
  projectId: string,
  bridge: LocalAgentBridge,
  update: (view: TerminalView) => void,
  sessionId?: string,
  startOptions?: TerminalStartOptions,
) {
  let options = startOptions ?? {};
  let view: TerminalView = { phase: "idle" };
  let active = false;
  let disposed = false;
  let attempted = false;
  let terminal: Terminal | undefined;
  let addon: FitAddon | undefined;
  let reported: { cols: number; rows: number } | undefined;
  let frame = 0;
  let releaseKeys: (() => void) | undefined;
  // Output can arrive before the start reply supplies the main-issued ID.
  // A noisy sibling must not consume another terminal's startup buffer.
  const early = new Map<string, TerminalEvent[]>();

  function show(next: TerminalView) {
    if (disposed) return;
    view = next;
    update(next);
  }
  const warn = (message: string) => show({ ...view, error: message });
  function message(error: unknown, fallback: string) {
    const text = error instanceof Error ? error.message.replace(/^Error: /, "") : "";
    return /^\p{Script=Han}[^\\/\p{Cc}\p{Cf}]{1,180}$/u.test(text) ? text : fallback;
  }
  function report(error: unknown) {
    warn(message(error, "终端连接中断，请重试"));
  }

  // Coalesce observer callbacks and never resize a hidden terminal down to
  // zero columns. Adapted from Orca terminal-fit/pane-fit-resize-observer.ts.
  function fit() {
    frame = 0;
    if (!active || disposed || !terminal || !host.clientWidth || !host.clientHeight) return;
    const grid = addon?.proposeDimensions();
    if (!grid || !Number.isFinite(grid.cols) || !Number.isFinite(grid.rows)) return;
    const cols = Math.min(600, grid.cols);
    const rows = Math.min(300, grid.rows);
    if (cols !== terminal.cols || rows !== terminal.rows) terminal.resize(cols, rows);
    const { terminalId } = view;
    if (
      terminalId &&
      view.phase === "running" &&
      (cols !== reported?.cols || rows !== reported?.rows)
    ) {
      reported = { cols, rows };
      void bridge
        .terminal({ op: "resize", terminalId, projectId, cols, rows })
        .catch((error) => {
          if (terminalId === view.terminalId) {
            reported = undefined;
            report(error);
          }
        });
    }
  }
  function measure() {
    if (!frame) frame = requestAnimationFrame(fit);
  }
  const observer = new ResizeObserver(measure);
  observer.observe(host);
  function theme() {
    // xterm needs resolved RGB values, not CSS variables containing light-dark().
    const colors = getComputedStyle(host);
    const background = colors.backgroundColor || undefined;
    const foreground = colors.color || undefined;
    return {
      background,
      foreground,
      cursor: foreground,
      cursorAccent: background,
      selectionBackground: getComputedStyle(host, "::selection").backgroundColor || undefined,
    };
  }
  const surface = host.closest("[data-light]");
  const appearance = new MutationObserver(() => {
    if (terminal) terminal.options.theme = theme();
  });
  if (surface) appearance.observe(surface, { attributeFilter: ["data-light"] });

  function receive(event: TerminalEvent) {
    if (disposed || event.projectId !== projectId) return;
    if (view.phase === "starting") {
      let pending = early.get(event.terminalId);
      if (!pending) {
        // The host admits eight concurrent terminals, including the bottom slot.
        if (early.size >= 8) early.delete(early.keys().next().value!);
        pending = [];
        early.set(event.terminalId, pending);
      }
      if (pending.length < 32 || event.kind === "exit") pending.push(event);
      return;
    }
    if (event.terminalId !== view.terminalId || !terminal) return;
    if (event.kind === "data") terminal.write(event.data);
    else {
      terminal.options.disableStdin = true;
      show({ phase: "exited", exitCode: event.exitCode });
    }
  }
  const unsubscribe = bridge.onTerminal(receive);

  function write(data: string) {
    const { terminalId } = view;
    if (!active || disposed || !terminalId || view.phase !== "running") return;
    if (view.error) show({ ...view, error: undefined });
    // Keep the bridge invocation synchronous with the trusted input event.
    void bridge.terminal({ op: "input", projectId, terminalId, data }).catch((error) => {
      if (terminalId === view.terminalId) report(error);
    });
  }

  function disposeScreen() {
    releaseKeys?.();
    releaseKeys = undefined;
    terminal?.dispose();
    terminal = undefined;
    addon = undefined;
  }

  async function start() {
    if (!active || disposed || view.terminalId || view.phase === "starting") return;
    attempted = true;
    early.clear();
    disposeScreen();
    show({ phase: "starting" });
    try {
      const type = getComputedStyle(host);
      terminal = new Terminal({
        theme: theme(),
        minimumContrastRatio: 4.5,
        scrollback: 3000,
        fontFamily: type.fontFamily,
        fontSize: Number.parseFloat(type.fontSize),
        fontWeight: 400,
        fontWeightBold: 600,
        // xterm applies this ratio to measured cell height, not font size.
        lineHeight: 1.35,
        cursorBlink: true,
        allowProposedApi: false,
        allowTransparency: false,
        disableStdin: true,
      });
      addon = new FitAddon();
      terminal.loadAddon(addon);
      terminal.open(host);
      terminal.textarea?.setAttribute("aria-label", "项目终端输入");
      // Terminal output must not open links, change titles or read/write the clipboard.
      for (const code of [0, 1, 2, 7, 8, 52, 1337])
        terminal.parser.registerOscHandler(code, () => true);
      releaseKeys = keyboard(terminal, write, warn);
      fit();
      const { cols, rows } = terminal;
      const { terminalId } = await bridge.terminal({
        op: "start",
        projectId,
        ...(sessionId !== undefined && { sessionId }),
        ...(options.owner && { owner: options.owner }),
        ...(options.title && { title: options.title }),
        cols,
        rows,
      });
      if (disposed) return;
      reported = { cols, rows };
      terminal.options.disableStdin = false;
      show({ phase: "running", terminalId });
      for (const event of early.get(terminalId) ?? []) receive(event);
      if (active && view.terminalId === terminalId) terminal.focus();
      measure();
    } catch (error) {
      disposeScreen();
      show({ phase: "idle", error: message(error, "无法启动项目终端") });
    } finally {
      early.clear();
    }
  }
  async function stop() {
    const { terminalId } = view;
    if (!active || !terminalId || view.phase !== "running") return;
    show({ phase: "stopping", terminalId });
    try {
      await bridge.terminal({ op: "stop", projectId, terminalId });
      if (terminalId === view.terminalId) show({ phase: "exited" });
    } catch (error) {
      if (terminalId === view.terminalId) {
        show({ phase: "running", terminalId });
        report(error);
      }
    }
  }
  return {
    start,
    stop,
    configure(next: TerminalStartOptions) {
      options = next;
    },
    visible(value: boolean) {
      active = value;
      if (!active) {
        terminal?.blur();
        return;
      }
      measure();
      if (sessionId === undefined) return;
      if (!attempted) {
        // StrictMode tears down the first mount before this microtask runs.
        // Stay in the user's activation task for the preload gesture check.
        queueMicrotask(() => {
          if (!attempted) void start();
        });
      } else if (view.phase === "running") {
        // Returning via the mode tabs should leave arrow keys on that tablist.
        const tab = host.closest("[data-terminal-frame]")?.querySelector('[role="tab"]:focus');
        if (!tab) terminal?.focus();
      }
    },
    dispose() {
      disposed = true;
      early.clear();
      observer.disconnect();
      appearance.disconnect();
      cancelAnimationFrame(frame);
      unsubscribe();
      disposeScreen();
    },
  };
}
