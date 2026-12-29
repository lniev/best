# @best/contracts

从包根导入共享类型和 Zod 4 校验规则。当前由 `server` 通过 `workspace:*` 引用，HTTP 状态、错误文案和会话处理仍由服务端负责。

在仓库根目录执行 `pnpm install --frozen-lockfile` 时，包的 `prepare` 会生成 `dist/index.js` 和 `dist/index.d.ts`。修改契约后，先运行 `pnpm --filter @best/contracts run build` 再单独运行消费方。仅检查类型时使用 `pnpm --filter @best/contracts run typecheck`。

```ts
import {
  errorResponseSchema,
  loginResponseSchema,
  loginSchema,
  successResponseSchema,
  type ApiResponse,
  type LoginResponse,
} from '@best/contracts';

const loginResultSchema =
  successResponseSchema(loginResponseSchema).or(errorResponseSchema);

function parseLoginResult(body: unknown): ApiResponse<LoginResponse> {
  return loginResultSchema.parse(body);
}

// 使用解析后的用户名，保留密码原文。
const credentials = loginSchema.parse({
  username: ' Alice ',
  password: 'example',
});
```

`LoginResponse` 只描述登录或续期成功时的 `data`。用 `result.code === 0` 区分成功与失败，空数据的成功响应也可以是 `data: null`。失败时 `code` 属于 `ErrorCode`，可选的 `errors` 是 `FieldError[]`。

`pageDataSchema(itemSchema)` 校验分页数据，对应 `PageData<T>`，其中 `T` 是解析后的单项类型。`createUserSchema` 和 `CreateUserDto` 沿用现有验证夹具的用户字段规则。
