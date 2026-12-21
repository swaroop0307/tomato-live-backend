import { z } from 'zod';
import { AppError } from './errors';

export function validateBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Invalid request body',
      z.flattenError(result.error),
    );
  }
  return result.data;
}
