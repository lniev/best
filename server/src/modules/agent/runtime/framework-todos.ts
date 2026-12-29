import { isDeepStrictEqual } from 'node:util';
import { zodSchema } from 'ai';
import { todoListMiddleware, type Todo } from 'langchain';
import { z } from 'zod';
import { chatTodoListSchema } from '@best/contracts';
import type { ModelTool } from '../model/model.service.js';
import { MAX_INPUT_BYTES } from './turn-budget.js';

export const WRITE_TODOS = 'write_todos';
type NativeTodoMiddleware = ReturnType<typeof todoListMiddleware>;
export type FrameworkTodos = {
  middleware: NativeTodoMiddleware;
  tool: NonNullable<NativeTodoMiddleware['tools']>[0];
  declaration: ModelTool;
  verify(args: unknown): Todo[] | undefined;
};

// LangChain 1.6 supplies a Zod 3 tool. Only translate its declaration for
// Best's Zod 4 provider bridge. The original tool owns validation, Command
// creation and the LangGraph todos channel.
export function createFrameworkTodos(): FrameworkTodos {
  const middleware = todoListMiddleware({
    toolDescription:
      '更新当前会话的完整待办清单，覆盖旧清单。每项 content 为单行文字，最多 200 字，不含隐私、凭据、路径或工具原文。status 只能是 pending（待办）、in_progress（进行中）、completed（已完成）。最多 24 项，同时最多一项进行中，全部参数合计不超过 4 KiB。',
    systemPrompt:
      '当用户明确要求列出待办、修改进度，或工作确实复杂且涉及多个步骤时，使用 write_todos 跨轮跟踪任务。简单提问直接回答。每步最多调用一次，保留仍然有效的事项。仅根据实际结果或用户确认标记完成，不要把计划、意向或未验证的工作当作完成。更新后仍要用正文回复用户。',
  });
  if (
    middleware.tools?.length !== 1 ||
    middleware.tools[0].name !== WRITE_TODOS
  )
    throw new Error('Unexpected LangChain TODO middleware');
  const [tool] = middleware.tools;
  const schema = zodSchema(tool.schema).jsonSchema;
  if (
    'then' in schema ||
    schema.$schema !== 'http://json-schema.org/draft-07/schema#'
  )
    throw new Error('Unexpected LangChain TODO declaration');
  // ai types $schema as string whereas Zod narrows it to supported dialects.
  const inputSchema = z.fromJSONSchema(schema as z.core.JSONSchema.JSONSchema);
  if (!(inputSchema instanceof z.ZodObject))
    throw new Error('Unexpected LangChain TODO schema');
  const declaration: ModelTool = {
    name: tool.name,
    description: tool.description,
    inputSchema,
  };

  function verify(args: unknown): Todo[] | undefined {
    const parsed = tool.schema.safeParse(args);
    if (
      !parsed.success ||
      !isDeepStrictEqual(parsed.data, args) ||
      Buffer.byteLength(JSON.stringify(parsed.data)) > MAX_INPUT_BYTES ||
      !chatTodoListSchema.safeParse(parsed.data.todos).success ||
      parsed.data.todos.filter((item) => item.status === 'in_progress').length >
        1
    )
      return;
    return parsed.data.todos;
  }

  return { middleware, tool, declaration, verify };
}
