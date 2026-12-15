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

/** "scheduled_at" / "firstName" / ["items", 2, "caption"] → "Scheduled at" / "First name" / "Caption (item 3)". */
function fieldLabel(path: PropertyKey[]): string {
  const names = path.filter((p): p is string => typeof p === "string");
  const index = path.find((p): p is number => typeof p === "number");
  const last = names[names.length - 1] ?? "";
  const words = last.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
  if (!words) return "";
  const label = words[0].toUpperCase() + words.slice(1);
  return index !== undefined ? `${label} (item ${index + 1})` : label;
}

/** zod's own wording ("Too small: expected string to have >=1 characters") rather than a message written for people. */
const ZOD_DEFAULT = /^(Too small|Too big|Invalid( (input|option|email|string|url|uuid|UUID|ISO|date|key|element|value|discriminator|union|number)\b|$)|Unrecognized key|Expected |Required$|String must|Number must|Array must)/;

/**
 * The first problem in plain words. Messages written in a schema ("Use at least 12 characters") are shown as they are;
 * zod's built-in ones are reworded and name the field, e.g. "Name can't be empty." instead of
 * "name: Too small: expected string to have >=1 characters".
 */
export function friendlyIssue(issue: z.core.$ZodIssue | undefined): string {
  if (!issue) return "Something in the form isn't right. Check it and try again.";
  if (!ZOD_DEFAULT.test(issue.message)) return issue.message;
  const label = fieldLabel(issue.path) || "This";
  const i = issue as z.core.$ZodIssue & { origin?: string; minimum?: number | bigint; maximum?: number | bigint; format?: string; input?: unknown; keys?: string[] };
  switch (i.code) {
    case "too_small":
      if (i.origin === "string") return Number(i.minimum) <= 1 ? `${label} can't be empty.` : `${label} needs at least ${i.minimum} characters.`;
      if (i.origin === "array" || i.origin === "set") return Number(i.minimum) <= 1 ? `${label}: pick at least one.` : `${label}: pick at least ${i.minimum}.`;
      return `${label} must be at least ${i.minimum}.`;
    case "too_big":
      if (i.origin === "string") return `${label} is too long (up to ${i.maximum} characters).`;
      if (i.origin === "array" || i.origin === "set") return `${label}: up to ${i.maximum} at a time.`;
      return `${label} must be at most ${i.maximum}.`;
    case "invalid_type":
      return i.input === undefined || i.input === null ? `${label} is missing.` : `${label} isn't in the right form.`;
    case "invalid_format":
      if (i.format === "email") return `${label}: enter a valid email address.`;
      if (i.format === "url") return `${label}: enter a full web address (starting with https://).`;
      if (i.format === "datetime" || i.format === "date") return `${label}: enter a valid date.`;
      return `${label} isn't in the right form.`;
    case "invalid_value":
      return `${label}: pick one of the choices.`;
    case "unrecognized_keys":
      return "The form sent something this page doesn't use. Reload the page and try again.";
    default:
      return `${label} isn't right. Check it and try again.`;
  }
}

export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  try {
    return schema.parse(data);
  } catch (err) {
    if (err instanceof ZodError) {
      // The full list stays in `details` (pages map it to their fields); the message is the first problem in plain words.
      throw badRequest(friendlyIssue(err.issues[0]), err.issues);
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
