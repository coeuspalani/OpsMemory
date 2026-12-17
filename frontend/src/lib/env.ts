import { z } from 'zod';

const frontendEnvSchema = z.object({
  NEXT_PUBLIC_API_BASE_URL: z
    .string()
    .url()
    .default('http://localhost:4000'),
  NEXT_PUBLIC_APP_NAME: z.string().min(1).default('OpsMemory'),
});

export const frontendEnv = frontendEnvSchema.parse({
  NEXT_PUBLIC_API_BASE_URL:
    process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:4000',
  NEXT_PUBLIC_APP_NAME: process.env.NEXT_PUBLIC_APP_NAME || 'OpsMemory',
});
