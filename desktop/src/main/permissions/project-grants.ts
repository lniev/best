import { z } from 'zod'
import { localTaskSchema } from '@best/contracts'

const hash = z.string().regex(/^[0-9a-f]{64}$/)

export const savedAgentPermissionSchema = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  agentId: localTaskSchema.shape.agentId,
  program: hash,
  directory: hash,
  scope: hash,
  label: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
})

export type SavedAgentPermission = z.infer<typeof savedAgentPermissionSchema>
