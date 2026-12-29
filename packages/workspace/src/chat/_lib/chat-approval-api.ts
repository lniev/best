import { createApiClient, type FetchOptions } from "@best/api-client";
import {
  createGeneratedApi,
  ListMcpApprovalsSchema200Response,
} from "@best/api-client/generated";
import {
  mcpApprovalListSchema,
  mcpApprovalListV2Schema,
  mcpDecisionSchema,
  successResponseSchema,
  type McpDecision,
} from "@best/contracts";
import type { createWorkspaceApi } from "../../api";

function options(signal: AbortSignal): FetchOptions {
  signal.throwIfAborted();
  return {
    baseUrl: window.location.origin,
    signal,
    replay: false,
    cache: "no-store",
  };
}

// V2 uses P12's strict mapping in the workspace factory. Legacy pending reads
// also need a wire check: Orval alone would strip protocolVersion or output.
export function chatApprovalApi({
  api,
  auth,
}: ReturnType<typeof createWorkspaceApi>) {
  const client = createApiClient({ auth });
  const legacy = createGeneratedApi({
    apiFetch<T>(path: string, init?: FetchOptions) {
      const generated = init?.responseSchemas?.[200];
      if (generated !== ListMcpApprovalsSchema200Response)
        throw new Error("确认协议无效");
      const schema = successResponseSchema(mcpApprovalListSchema)
        .strict()
        .refine((value) => generated.safeParse(value).success);
      return client.apiFetch<T>(path, {
        ...init,
        responseType: undefined,
        responseSchemas: { 200: schema },
      });
    },
  });
  return {
    async list(signal: AbortSignal) {
      return mcpApprovalListSchema.parse(
        await legacy.listMcpApprovals(options(signal)),
      );
    },
    async listV2(signal: AbortSignal) {
      return mcpApprovalListV2Schema.parse(
        await api.listMcpApprovalsV2(options(signal)),
      );
    },
    decideV2(body: McpDecision, signal: AbortSignal) {
      return api.decideMcpApprovalV2(
        mcpDecisionSchema.parse(body),
        options(signal),
      );
    },
  };
}
