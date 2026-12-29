import { createGeneratedApi } from "@best/api-client/generated";
import { apiFetch } from "../fetch";

// Only the stateless adapter is bound here. Each call resolves its own client.
export const generatedApi = createGeneratedApi({ apiFetch });
