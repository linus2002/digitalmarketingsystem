import { z, ZodError, type ZodTypeAny } from "zod";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string, details?: unknown) => new HttpError(400, msg, details);
export const forbidden = (msg = "You don't have permission to do that.") => new HttpError(403, msg);
export const notFound = (what = "That record") => new HttpError(404, `${what} wasn't found.`);
export const conflict = (msg: string) => new HttpError(409, msg);

export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  try {
    return schema.parse(data);
  } catch (err) {
    if (err instanceof ZodError) {
      const first = err.issues[0];
      const field = first?.path.join(".");
      throw badRequest(field ? `${field}: ${first.message}` : first?.message ?? "Invalid input", err.issues);
    }
    throw err;
  }
}

export function intParam(v: unknown, name = "id"): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw badRequest(`${name} must be a positive whole number`);
  return n;
}

/**
 * A schema for partial updates (PATCH): every field optional and, unlike zod's own .partial(), no defaults filled in.
 * zod 4 applies a field's default even inside .partial(), so a PATCH that leaves out "platforms" or "hashtags" would
 * reset them to their defaults. Here a field that's left out stays out, and the saved value is kept.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function patchOf<T extends z.ZodObject<any>>(schema: T): ReturnType<T["partial"]> {
  const shape: Record<string, ZodTypeAny> = {};
  for (const [k, v] of Object.entries(schema.shape as Record<string, ZodTypeAny>)) {
    let inner: ZodTypeAny = v;
    // Unwrap defaults (and optionals around them) to the field's own type, then make it optional.
    for (;;) {
      if (inner instanceof z.ZodDefault || inner instanceof z.ZodPrefault) inner = inner.unwrap() as ZodTypeAny;
      else if (inner instanceof z.ZodOptional) inner = inner.unwrap() as ZodTypeAny;
      else break;
    }
    shape[k] = inner.optional();
  }
  return z.object(shape) as unknown as ReturnType<T["partial"]>;
}
