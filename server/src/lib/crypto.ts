import crypto from "node:crypto";
import { env } from "../config/env.js";

// AES-256-GCM for personal data at rest.
// Format: v2.<key id>.<iv>.<tag>.<ciphertext> (base64url). The key id says which key encrypted it, so the key can be
// changed: put the new key in DATA_ENCRYPTION_KEY and the previous one(s) in DATA_ENCRYPTION_KEY_OLD, restart, then
// run "npm run rotate:key -w server" to re-encrypt everything with the new key. Older values (v1.<iv>.<tag>.<ct>,
// written before key ids) are read with the current key or any old one.
const key = Buffer.from(env.DATA_ENCRYPTION_KEY, "hex");
const keyId = (k: Buffer) => crypto.createHash("sha256").update(k).digest("hex").slice(0, 8);
const currentId = keyId(key);
const oldKeys = env.DATA_ENCRYPTION_KEY_OLD.map((h) => Buffer.from(h, "hex"));
const byId = new Map<string, Buffer>([[currentId, key], ...oldKeys.map((k) => [keyId(k), k] as [string, Buffer])]);

export function encrypt(plain: string | null | undefined): string | null {
  if (plain === null || plain === undefined || plain === "") return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v2", currentId, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

function open(k: Buffer, iv: string, tag: string, ct: string): string {
  const decipher = crypto.createDecipheriv("aes-256-gcm", k, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
}

export function decrypt(value: string | null | undefined): string | null {
  if (!value) return null;
  const parts = value.split(".");
  if (parts[0] === "v2" && parts.length === 5) {
    const k = byId.get(parts[1]);
    if (!k) throw new Error("Encrypted with a key that isn't configured (add it to DATA_ENCRYPTION_KEY_OLD)");
    return open(k, parts[2], parts[3], parts[4]);
  }
  const [ver, iv, tag, ct] = parts;
  if (ver !== "v1" || !iv || !tag || !ct) throw new Error("Unrecognised ciphertext");
  // Written before key ids: the current key first, then the old ones.
  let last: unknown;
  for (const k of [key, ...oldKeys]) {
    try {
      return open(k, iv, tag, ct);
    } catch (err) {
      last = err;
    }
  }
  throw last instanceof Error ? last : new Error("Unreadable");
}

/** Whether a stored value was encrypted with an older key (or before key ids), so the rotation re-encrypts it. */
/** Exactly the shapes encrypt() writes (so a plain text like "v1.2 release" is never mistaken for one). */
const SHAPE = /^(v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]*|v2\.[0-9a-f]{8}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]*)$/;
export const looksEncrypted = (value: string) => SHAPE.test(value);

export function needsReencrypt(value: string | null | undefined): boolean {
  if (!value || !looksEncrypted(value)) return false;
  const parts = value.split(".");
  return !(parts[0] === "v2" && parts[1] === currentId);
}

export function safeDecrypt(value: string | null | undefined): string | null {
  try {
    return decrypt(value);
  } catch {
    return "[unreadable: check DATA_ENCRYPTION_KEY]";
  }
}

// A separate sub-key for keyed hashes, derived from the data key with HKDF, so the AES key itself is
// never used for HMAC. Encryption above is unchanged, so existing ciphertext keeps decrypting.
// DATA_HMAC_KEY, when set, is the base instead: set it to the previous DATA_ENCRYPTION_KEY when changing keys, so
// keyed hashes (consent IP evidence, daily link visitors) keep matching across the change.
const hmacKey = Buffer.from(crypto.hkdfSync("sha256", env.DATA_HMAC_KEY ? Buffer.from(env.DATA_HMAC_KEY, "hex") : key, Buffer.alloc(0), Buffer.from("dm-hub/hmac/v1", "utf8"), 32));

/**
 * Keyed hash for values we must match on but never read back (e.g. IP addresses).
 * New hashes use the HKDF sub-key; hashes stored before this change were made with the raw key
 * and won't match new ones (they're only kept as consent evidence, never looked up).
 */
export function hmac(value: string): string {
  return crypto.createHmac("sha256", hmacKey).update(value).digest("hex");
}

/** The pre-HKDF hash, only for comparing against values stored before the sub-key existed. */
export function legacyHmac(value: string): string {
  return crypto.createHmac("sha256", key).update(value).digest("hex");
}

export function maskEmail(v: string | null): string | null {
  if (!v) return v;
  const [user, domain] = v.split("@");
  if (!domain) return "•••";
  return `${user.slice(0, 2)}•••@${domain}`;
}

export function maskPhone(v: string | null): string | null {
  if (!v) return v;
  const digits = v.replace(/\D/g, "");
  return digits.length <= 4 ? "•••" : `•••• ${digits.slice(-4)}`;
}

export function maskName(v: string | null): string | null {
  if (!v) return v;
  return v
    .split(/\s+/)
    .map((p) => (p ? `${p[0]}.` : p))
    .join(" ");
}
