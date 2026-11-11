import type { z } from "zod";

export class JsonValidationError extends Error {
  public constructor(context: string, cause: Error) {
    super(`Invalid JSON payload for ${context}: ${cause.message}`, { cause });
    this.name = "JsonValidationError";
  }
}

/** Parses a raw JSON string from an external store and narrows it with a zod schema. */
export function parseJson<TSchema extends z.ZodType>(raw: string, schema: TSchema, context: string): z.infer<TSchema> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    throw new JsonValidationError(context, error instanceof Error ? error : new Error(String(error)));
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new JsonValidationError(context, new Error(result.error.message));
  }
  return result.data;
}

/** Same as `parseJson` but returns `null` for an invalid payload instead of throwing. */
export function safeParseJson<TSchema extends z.ZodType>(raw: string, schema: TSchema): z.infer<TSchema> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = schema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
