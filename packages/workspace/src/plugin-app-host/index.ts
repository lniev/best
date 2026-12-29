import {
  PLUGIN_UPLOAD_JSON_BYTES,
  decidePluginAppReadSchema,
  describePluginAppReadSchema,
  pluginAppApprovalSchema,
  pluginAppInputSchema,
  pluginAppResultSchema,
  pluginParamsSchema,
  pluginResourcesSchema,
  preparePluginAppReadSchema,
  type DecidePluginAppRead,
  type PluginAppApproval,
  type PluginAppFields,
  type PluginReadDeclaration,
} from "@best/contracts";
import { z } from "zod";
import {
  toolSchema,
  match,
  accepts,
  verifyFiles,
  readJSON,
  discard,
} from "./validation";
import { check, controlStream } from "./stream";
import type {
  AppAction,
  AppHostOptions,
  AppPost,
  AppSources,
  AppTool,
  PluginAppHost,
} from "./types";
export type * from "./types";

const auth = "/api/auth/plugin-app/";
const root = "/api/agent/plugins/";
const id = pluginParamsSchema.shape.installationId;
type Operation = "input" | "prepare" | "decide";
type Phase = "new" | "busy" | "ready" | "input" | "approval" | "closed";

function failure() {
  return new Error("Application read unavailable");
}

export function createPluginAppHost(options: AppHostOptions): PluginAppHost {
  const validated = pluginResourcesSchema
    .omit({ files: true })
    .safeParse(options.target);
  check(validated.success);
  const target = Object.freeze(validated.data);
  const {
    installationId,
    version: expectedVersion,
    revisionId: expectedRevisionId,
    viewId,
  } = target;
  const at = { installationId, expectedVersion, expectedRevisionId };
  const login = options.login();
  check(
    login &&
      login.userId === target.userId &&
      id.safeParse(login.sessionId).success &&
      Number.isSafeInteger(login.expiresAt),
  );
  const identity = {
    userId: login.userId,
    sessionId: login.sessionId,
    expiresAt: login.expiresAt,
  };
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const stream = controlStream(close, (key) => {
    closeKey = key;
  });
  const gestures = new WeakSet<object>();
  let phase: Phase = "new";
  let displayed = false;
  let origin: string | undefined;
  let closeKey: string | undefined, step: string | undefined;
  let declaration: PluginReadDeclaration | undefined;
  let sources: AppSources | undefined, tool: AppTool | undefined;
  let form:
    { key: string; requestId: string; fields: PluginAppFields } | undefined;
  let approval:
    | { key: string; requestId: string; approvalId: string; callId: string }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polling: ReturnType<typeof setInterval> | undefined;
  let expires = identity.expiresAt;
  const loginDeadline = performance.now() + expires - Date.now();
  let deadline = loginDeadline;

  function sameLogin() {
    const current = options.login();
    return (
      current !== null &&
      current === login &&
      current.userId === identity.userId &&
      current.sessionId === identity.sessionId &&
      current.expiresAt === identity.expiresAt &&
      Date.now() < identity.expiresAt &&
      performance.now() < loginDeadline
    );
  }
  function live() {
    check(
      !signal.aborted &&
        phase !== "closed" &&
        !options.signal.aborted &&
        Date.now() < expires &&
        performance.now() < deadline &&
        sameLogin() &&
        options.current(target) === true &&
        (!displayed || options.displayed(target) === true) &&
        (!sources ||
          (!sources.signal.aborted &&
            sources.current() === true &&
            match(sources.at, at) &&
            sources.sidebarView === viewId &&
            (!tool ||
              sources.tools.some((candidate) => match(candidate, tool))))),
    );
    signal.throwIfAborted();
  }
  function arm(ms: number, until = identity.expiresAt) {
    live();
    const now = Date.now();
    expires = Math.min(identity.expiresAt, until, now + ms);
    check(expires > now);
    deadline = Math.min(loginDeadline, performance.now() + expires - now);
    clearTimeout(timer);
    timer = setTimeout(close, expires - now);
  }
  function detach() {
    sources?.signal.removeEventListener("abort", close);
    sources = undefined;
    tool = undefined;
    form = undefined;
    approval = undefined;
  }
  function init(
    path: string,
    body: unknown,
    headers: Record<string, string>,
    requestSignal: AbortSignal,
    keepalive = false,
  ): AppPost {
    return {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...headers },
      credentials: path.startsWith(auth) ? "include" : "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: requestSignal,
      keepalive,
    };
  }
  function close() {
    if (phase === "closed") return;
    phase = "closed";
    const key = closeKey;
    closeKey = step = undefined;
    declaration = undefined;
    clearInterval(polling);
    clearTimeout(timer);
    options.signal.removeEventListener("abort", close);
    detach();
    try {
      options.clear();
    } catch {
      /* Cancellation must survive a failed renderer. */
    }
    stream.stop();
    lifetime.abort();
    try {
      if (key && sameLogin()) {
        const path = auth + "control";
        const request = init(
          path,
          { kind: "close", closeKey: key },
          {},
          AbortSignal.timeout(3000),
          true,
        );
        void options
          .post(path, request)
          .then((res) => discard(res.body))
          .catch(() => {});
      }
    } catch {
      /* Never retry a terminal notification. */
    }
  }
  async function response(
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) {
    live();
    const res = await options.post(path, init(path, body, headers, signal));
    try {
      live();
      const media = res.headers.get("content-type") ?? "";
      // The platform pins the first-party origin before sending. Disallow
      // any subsequent origin or path change in the returned responses.
      if (res.url) {
        const url = new URL(res.url);
        origin ??= url.origin;
        check(url.origin === origin && url.href === origin + path);
      } else check(!origin);
      check(
        res.status === 200 &&
          !res.redirected &&
          !!res.body &&
          !res.bodyUsed &&
          !res.body.locked &&
          (path === auth + "channel"
            ? /^application\/x-ndjson(?:;\s*charset=utf-8)?$/i
            : /^application\/json(?:;\s*charset=utf-8)?$/i
          ).test(media) &&
          /(?:^|,)\s*no-store\s*(?:,|$)/i.test(
            res.headers.get("cache-control") ?? "",
          ) &&
          !res.headers.has("set-cookie"),
      );
      return res;
    } catch (error) {
      discard(res.body);
      throw error;
    }
  }
  async function json<T>(
    path: string,
    body: unknown,
    schema: z.ZodType<T>,
    headers: Record<string, string> = {},
    limit = 102400,
  ) {
    const res = await response(path, body, headers);
    const value = await readJSON(res, schema, limit, signal);
    live();
    return value;
  }

  // Arm each receiver before its sender. A ready frame can beat either JSON
  // response, but cannot be used until both have been independently verified.
  async function acknowledge(body: unknown) {
    const [ready] = await Promise.all([
      stream.next("ready"),
      json(auth + "control", body, z.null()),
    ]);
    live();
    return ready.step;
  }
  async function action<T>(
    kind: Operation,
    body: unknown,
    schema: z.ZodType<T>,
  ) {
    live();
    check(step);
    const prior = step;
    step = undefined;
    const request = crypto.randomUUID();
    const confirmUntil = performance.now() + 5000;
    const timeout = setTimeout(close, 5000);
    const intent = { kind, installationId, body };
    let answered = false;
    const control = stream.next("confirm").then((frame) => {
      live();
      check(frame.request === request && performance.now() < confirmUntil);
      clearTimeout(timeout);
      answered = true;
      return acknowledge({
        kind: "action",
        challenge: frame.challenge,
        request,
        intent,
      });
    });
    const business = json(
      root + "v2/" + installationId + "/read/app/" + kind,
      body,
      schema,
      { "X-Best-App-Step": prior, "X-Best-App-Request": request },
    ).then((value) => {
      check(answered);
      return value;
    });
    try {
      const [data, next] = await Promise.all([business, control]);
      live();
      step = next;
      return data;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function run(
    expected: Phase,
    work: () => Promise<void>,
    action?: AppAction,
    gesture?: object,
  ) {
    if (phase !== expected) throw failure();
    let cancel!: () => void;
    try {
      phase = "busy";
      live();
      if (action) {
        check(gesture && typeof gesture === "object" && !gestures.has(gesture));
        gestures.add(gesture);
        check(options.consume(action, gesture) === true);
      }
      live();
      const original =
        expected === "input" || expected === "approval"
          ? Math.min(expires, Date.now() + deadline - performance.now())
          : identity.expiresAt;
      arm(expected === "new" ? 15000 : 16000, original);
      const cancelled = new Promise<never>((_, reject) => {
        cancel = () => reject(failure());
        signal.addEventListener("abort", cancel, { once: true });
      });
      await Promise.race([work(), cancelled]);
      live();
    } catch {
      close();
      throw failure();
    } finally {
      if (cancel) signal.removeEventListener("abort", cancel);
    }
  }

  async function open() {
    return run("new", async () => {
      polling = setInterval(() => {
        try {
          live();
        } catch {
          close();
        }
      }, 1000);
      const body = { expectedVersion, revisionId: expectedRevisionId, viewId };
      const control = await response(auth + "channel", {
        installationId,
        ...body,
      });
      live();
      const first = stream.next("resource");
      stream.start(control.body!);
      const resource = await first;
      live();
      arm(30000);
      const [data, display] = await Promise.all([
        json(
          root + installationId + "/resources",
          body,
          pluginResourcesSchema,
          { "X-Best-App-Step": resource.step },
          PLUGIN_UPLOAD_JSON_BYTES + 2048,
        ),
        stream.next("display"),
      ]);
      const { files: _files, ...actual } = data;
      check(match(actual, target));
      const verified = await verifyFiles(data);
      live();
      declaration = verified;
      check((await options.display(data, signal)) === true);
      const { files: _shown, ...shown } = data;
      check(match(shown, target));
      displayed = true;
      live();
      const ready = await acknowledge({
        kind: "activate",
        challenge: display.challenge,
        target,
      });
      live();
      arm(60000);
      step = ready;
      phase = "ready";
    });
  }

  function input(snapshot: AppSources, chosen: AppTool, gesture: object) {
    return run(
      "ready",
      async () => {
        options.clear();
        live();
        detach();
        check(
          snapshot.tools.includes(chosen) &&
            match(snapshot.at, at) &&
            snapshot.sidebarView === viewId,
        );
        const selected = toolSchema.parse(chosen);
        check(
          declaration?.tools.some(
            (t) => t.id === selected.link.ref && t.name === selected.name,
          ),
        );
        check(
          !snapshot.signal.aborted &&
            typeof snapshot.signal.addEventListener === "function" &&
            typeof snapshot.signal.removeEventListener === "function",
        );
        sources = snapshot;
        snapshot.signal.addEventListener("abort", close, { once: true });
        tool = selected;
        live();
        const body = describePluginAppReadSchema.parse({
          expectedVersion,
          expectedRevisionId,
          viewId,
          link: selected.link,
        });
        const data = await action("input", body, pluginAppInputSchema);
        check(
          match(data.at, at) &&
            data.viewId === viewId &&
            match(data.link, selected.link),
        );
        arm(30000, Date.parse(data.expiresAt));
        form = {
          key: crypto.randomUUID(),
          requestId: data.requestId,
          fields: structuredClone(data.inputSchema),
        };
        live();
        options.present({
          kind: "input",
          key: form.key,
          fields: data.inputSchema,
          expiresAt: data.expiresAt,
        });
        live();
        phase = "input";
      },
      "input",
      gesture,
    );
  }

  function verifyApproval(value: PluginAppApproval, selected: AppTool) {
    const { link, ...connection } = selected;
    check(
      value.viewId === viewId &&
        value.toolId === link.toolId &&
        value.revision === link.revision &&
        match(value.source, {
          kind: "plugin",
          installationId,
          revisionId: expectedRevisionId,
          linkId: link.linkId,
          ref: link.ref,
        }) &&
        Object.entries(connection).every(
          ([key, expected]) => Reflect.get(value, key) === expected,
        ),
    );
  }

  async function prepare(
    key: string,
    args: Parameters<PluginAppHost["prepare"]>[1],
    gesture: object,
  ) {
    if (!form || key !== form.key) throw failure();
    return run(
      "input",
      async () => {
        check(form && tool);
        const body = preparePluginAppReadSchema.parse({
          requestId: form.requestId,
          args,
        });
        check(accepts(form.fields, body.args));
        form = undefined;
        options.clear();
        const value = await action("prepare", body, pluginAppApprovalSchema);
        live();
        check(
          value.requestId === body.requestId &&
            match(value.arguments, body.args),
        );
        verifyApproval(value, tool);
        arm(30000, Date.parse(value.expiresAt));
        const { requestId, callId, approvalId } = value;
        approval = { key: crypto.randomUUID(), requestId, callId, approvalId };
        live();
        options.present({
          kind: "approval",
          key: approval.key,
          tool: structuredClone(tool),
          args: value.arguments,
          expiresAt: value.expiresAt,
        });
        live();
        phase = "approval";
      },
      "prepare",
      gesture,
    );
  }

  async function decide(
    key: string,
    decision: DecidePluginAppRead["decision"],
    gesture: object,
  ) {
    if (
      !approval ||
      key !== approval.key ||
      !["allow", "deny"].includes(decision)
    )
      throw failure();
    return run(
      "approval",
      async () => {
        check(approval);
        const { key: _key, ...reviewed } = approval;
        const body = decidePluginAppReadSchema.parse({
          ...reviewed,
          phase: "invoke",
          decision,
        });
        approval = undefined;
        options.clear();
        const result = await action(
          "decide",
          body,
          pluginAppResultSchema.nullable(),
        );
        live();
        if (decision === "deny") {
          check(result === null);
          detach();
          arm(60000);
        } else {
          check(
            result &&
              result.callId === body.callId &&
              result.requestId === body.requestId,
          );
          arm(30000);
          tool = undefined;
          options.present({ kind: "result", output: result.output });
        }
        live();
        phase = "ready";
      },
      decision,
      gesture,
    );
  }

  options.signal.addEventListener("abort", close, { once: true });
  if (options.signal.aborted) close();
  return Object.freeze({ signal, open, input, prepare, decide, close });
}
