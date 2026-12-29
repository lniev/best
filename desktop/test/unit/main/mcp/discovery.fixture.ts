import { compileTool, publishTool } from '@best/mcp-client'

// The private C test peer has exactly this tools/list definition.
export function discovery(output = 'number', name = 'convert') {
  const tool = compileTool(
    {
      name,
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: { m: { type: 'number' } },
        required: ['m'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { cm: { type: output } },
        required: ['cm'],
        additionalProperties: false,
      },
    },
    name,
  )
  if (!tool) throw new Error('Invalid fixture')
  return tool
}

export const publication = publishTool(discovery())
