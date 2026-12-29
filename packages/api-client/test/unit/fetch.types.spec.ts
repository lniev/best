import { pageDataSchema, successResponseSchema } from "@best/contracts";
import { z } from "zod";
import { createApiClient, type ApiClient, type PageData, type SuccessResponse } from "@best/api-client";

const { apiFetch, request, raw }: ApiClient = createApiClient();

type Item = { id: number };
const schema = successResponseSchema(pageDataSchema(z.object({ id: z.number() })));

// Compiled by tsc only. Equality in both directions also checks for an accidental any.
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
declare function expectType<T>(): <A>(value: A, ...check: Equal<A, T> extends true ? [] : [never]) => void;

function checkTypes(full: boolean) {
  const one = request<Item>("/api/item");
  const data = request<Item>("/api/item", { returnResponse: false });
  const all = request<Item>("/api/item", { returnResponse: true });
  const either = request<Item>("/api/item", { returnResponse: full });
  expectType<Promise<Item>>()(one);
  expectType<Promise<Item>>()(data);
  expectType<Promise<SuccessResponse<Item>>>()(all);
  expectType<Promise<Item | SuccessResponse<Item>>>()(either);

  const page = request("/api/items", { schema });
  const response = request("/api/items", { schema, returnResponse: true });
  const dynamic = request("/api/items", { schema, returnResponse: full });
  type Page = PageData<Item>;
  expectType<Promise<Page>>()(page);
  expectType<Promise<SuccessResponse<Page>>>()(response);
  expectType<Promise<Page | SuccessResponse<Page>>>()(dynamic);

  const empty = request("/api/item", { schema: successResponseSchema(z.null()) });
  const text = request("/api", { responseType: "text" });
  const blob = request("/file", { responseType: "blob" });
  const stream = request("/file", { responseType: "stream" });
  expectType<Promise<null>>()(empty);
  expectType<Promise<string>>()(text);
  expectType<Promise<Blob>>()(blob);
  expectType<Promise<ReadableStream<Uint8Array> | null>>()(stream);

  expectType<Promise<ArrayBuffer>>()(request("/file", { responseType: "arrayBuffer" }));
  expectType<Promise<undefined>>()(request("/file", { responseType: "void" }));
  expectType<Promise<Response>>()(raw("/file", { replay: false }));
  // @ts-expect-error A caller cannot force the auth adapter to replay a request.
  request("/api", { replay: true });
  // @ts-expect-error A manual schema describes the entire response.
  request("/api/items", { schema: z.string() });
  // @ts-expect-error Declared data and actual schema output disagree.
  request<string>("/api/items", { schema });
  // @ts-expect-error A file does not have a JSON success envelope.
  request("/file", { responseType: "blob", returnResponse: true });
  // @ts-expect-error Generated requests cannot switch the query result shape.
  apiFetch<Item>("/api/item", { returnResponse: true });
}

void checkTypes;
