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

/**
 * zod's own wording rather than a message written for people. Covers every zod 4 built-in message (and the older zod 3
 * ones), whatever the case: "Too small: expected string to have >=1 characters", "Invalid URL", "Invalid IPv4 address",
 * "Invalid E.164 number", "Invalid string: must start with …", "Unrecognized key: …", and so on.
 */
const ZOD_DEFAULT =
  /^(too (small|big): expected |invalid (input|option)\b|invalid (string|number): must |invalid (key|value) in |invalid discriminator value|invalid [\w .+-]+$|unrecognized keys?\b|expected |required$|(string|number|array) must )/i;

/** What to ask for when a value isn't in the expected format (zod 4's `format` names). */
const FORMAT_WORDS: Record<string, string> = {
  email: "enter a valid email address",
  url: "enter a full web address (starting with https://)",
  datetime: "enter a valid date and time",
  date: "enter a valid date",
  time: "enter a valid time",
  duration: "enter a valid length of time",
  ipv4: "enter a valid IP address",
  ipv6: "enter a valid IP address",
  cidrv4: "enter a valid IP range",
  cidrv6: "enter a valid IP range",
  mac: "enter a valid MAC address",
  e164: "enter a valid phone number with its country code (like +44 20 7946 0000)",
  emoji: "enter an emoji",
  currency_code: "enter a valid currency code (like GBP or USD)",
  credit_card: "enter a valid card number",
  iban: "enter a valid IBAN",
};

/** The value at `path` in what was sent, or undefined when it isn't there. */
function valueAt(input: unknown, path: PropertyKey[]): unknown {
  let cur: unknown = input;
  for (const key of path) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[key];
  }
  return cur;
}

/**
 * The first problem in plain words. Messages written in a schema ("Use at least 12 characters") are shown as they are;
 * zod's built-in ones are reworded and name the field, e.g. "Name can't be empty." instead of
 * "name: Too small: expected string to have >=1 characters".
 * `input` (optional): what was sent, so a missing field can be told apart from one of the wrong type (zod 4 leaves the
 * value out of its issues).
 */
export function friendlyIssue(issue: z.core.$ZodIssue | undefined, input?: unknown): string {
  if (!issue) return "Something in the form isn't right. Check it and try again.";
  if (!ZOD_DEFAULT.test(issue.message)) return issue.message;
  const label = fieldLabel(issue.path) || "This";
  const i = issue as z.core.$ZodIssue & { origin?: string; minimum?: number | bigint; maximum?: number | bigint; format?: string; input?: unknown; keys?: string[]; inclusive?: boolean };
  switch (i.code) {
    case "too_small":
      if (i.origin === "string") return Number(i.minimum) <= 1 ? `${label} can't be empty.` : `${label} needs at least ${i.minimum} characters.`;
      if (i.origin === "array" || i.origin === "set") return Number(i.minimum) <= 1 ? `${label}: pick at least one.` : `${label}: pick at least ${i.minimum}.`;
      // inclusive false: the bound itself isn't allowed (e.g. .positive() is "more than 0").
      return i.inclusive === false ? `${label} must be more than ${i.minimum}.` : `${label} must be at least ${i.minimum}.`;
    case "too_big":
      if (i.origin === "string") return `${label} is too long (up to ${i.maximum} characters).`;
      if (i.origin === "array" || i.origin === "set") return `${label}: up to ${i.maximum} at a time.`;
      return i.inclusive === false ? `${label} must be less than ${i.maximum}.` : `${label} must be at most ${i.maximum}.`;
    case "invalid_type": {
      // zod 4 doesn't keep the value in the issue: look it up in what was sent, or read zod's "received undefined".
      const missing =
        "input" in i
          ? i.input == null
          : input !== undefined
            ? valueAt(input, issue.path) == null
            : /\breceived (undefined|null)\b/i.test(issue.message);
      return missing ? `${label} is missing.` : `${label} isn't in the right form.`;
    }
    case "invalid_format": {
      const words = i.format ? FORMAT_WORDS[i.format] : undefined;
      return words ? `${label}: ${words}.` : `${label} isn't in the right form.`;
    }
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
    if (err instanceof ZodError) throw zodToHttp(err, data);
    throw err;
  }
}

/**
 * A failed check as a 400: the message is the first problem in plain words, and `details` keeps every problem (with
 * its path and code, so pages can still put each next to its field) with its message in plain words too.
 */
export function zodToHttp(err: ZodError, input?: unknown): HttpError {
  const details = err.issues.map((issue) => ({ ...issue, message: friendlyIssue(issue, input) }));
  return badRequest(details[0]?.message ?? friendlyIssue(undefined), details);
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
