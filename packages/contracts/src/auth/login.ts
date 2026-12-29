import { z } from 'zod';

export const ACCESS_TOKEN_TTL_SECONDS = 900;

export const loginSchema = z.object({
  username: z
    .string()
    .trim()
    .toLowerCase()
    .min(1)
    .describe('用户名，去首尾空白并转为小写'),
  password: z.string().min(1).meta({ format: 'password', writeOnly: true }),
});

export const loginResponseSchema = z.object({
  accessToken: z.string().min(1),
  tokenType: z.literal('Bearer'),
  expiresIn: z.literal(ACCESS_TOKEN_TTL_SECONDS).describe('有效期（秒）'),
  user: z.object({
    id: z.int(),
    username: z.string().min(1),
  }),
});

export type LoginDto = z.infer<typeof loginSchema>;
export type LoginResponse = z.infer<typeof loginResponseSchema>;
