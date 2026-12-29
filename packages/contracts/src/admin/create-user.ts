import { z } from 'zod';

export const createUserSchema = z.object({
  username: z.string().min(1).describe('用户名'),
  nickname: z.string().nullish().describe('昵称'),
});

export type CreateUserDto = z.infer<typeof createUserSchema>;
