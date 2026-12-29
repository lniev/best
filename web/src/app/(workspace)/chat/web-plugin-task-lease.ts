import { createApiClient } from "@best/api-client";
import { createGeneratedApi } from "@best/api-client/generated";
import type { AuthClient } from "@best/auth-client";
import {
  pluginCatalogSnapshotSchema,
  pluginTaskLeaseSchema,
  successResponseSchema,
  type PluginTaskLease,
} from "@best/contracts";
import type { PluginTaskHostOptions } from "@best/workspace/plugin-task-host";
import {
  TaskError,
  type PackageTarget,
  type TaskIdentity,
} from "@best/workspace/plugin-tasks";
import type { Login } from "./plugin-task-store/protection";

const receipt = successResponseSchema(pluginTaskLeaseSchema).strict();
const catalog = successResponseSchema(pluginCatalogSnapshotSchema);

// Keep the generated V1 operation but validate before any unknown fields
// (in particular V2's protocolVersion and readDeclaration) can be stripped.
export function writerCatalog(auth: AuthClient) {
  const client = createApiClient({ auth });
  const { listPluginCatalog } = createGeneratedApi({
    apiFetch: (path, options) =>
      client.apiFetch(path, { ...options, responseSchemas: { 200: catalog } }),
  });
  return (signal: AbortSignal) =>
    listPluginCatalog({
      signal,
      baseUrl: window.location.origin,
      replay: false,
      cache: "no-store",
      timeoutMs: 10000,
    });
}

// Bound once to the elected writer, never to a panel or a newly restored login.
export function webTaskLeaseAccess(
  login: Login,
  identity: TaskIdentity,
  allowed: (target: PackageTarget) => boolean,
): Pick<PluginTaskHostOptions, "hold" | "renew"> {
  function deadline(target: PackageTarget, signal: AbortSignal) {
    const until = login.taskLeaseExpiresAt?.() ?? 0;
    if (
      signal.aborted ||
      identity.signal.aborted ||
      login.signal.aborted ||
      identity.userId !== login.userId ||
      identity.loginScope !== login.loginScope ||
      target.userId !== login.userId ||
      !login.fetchPluginTaskLease ||
      !login.current() ||
      !allowed(target) ||
      !Number.isSafeInteger(until) ||
      until <= Date.now()
    )
      throw new TaskError("STALE_CONTEXT");
    return until;
  }

  return {
    async hold(target, signal) {
      return deadline(target, signal);
    },
    async renew(target, outer) {
      const signal = AbortSignal.any([outer, identity.signal, login.signal]);
      const until = deadline(target, signal);
      const { userId, installationId, version, revisionId } = target;
      // Use the ordinary envelope/error parser, never its rotating auth adapter.
      const api = createApiClient({
        async fetch(_, init) {
          if (!init?.signal || !login.fetchPluginTaskLease)
            throw new TaskError("NOT_READY");
          const response = await login.fetchPluginTaskLease(
            target,
            init.signal,
          );
          if (
            response.ok &&
            (response.status !== 200 ||
              response.redirected ||
              !/^application\/json(?:;|$)/i.test(
                response.headers.get("content-type") ?? "",
              ))
          )
            throw new TaskError("NOT_READY");
          return response;
        },
      });
      const data = await api.request<PluginTaskLease>(
        "/api/agent/plugins/" + installationId + "/task-lease",
        {
          method: "POST",
          signal,
          timeoutMs: 10000,
          replay: false,
          cache: "no-store",
          schema: receipt,
        },
      );
      // Reading and validating the body can outlive both headers and authority.
      if (
        deadline(target, signal) !== until ||
        data.userId !== userId ||
        data.installationId !== installationId ||
        data.version !== version ||
        data.revisionId !== revisionId
      )
        throw new TaskError("STALE_CONTEXT");
      return data;
    },
  };
}
