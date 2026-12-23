import { Router } from "express";
import { ipv6Words } from "../lib/safeFetch.js";
import bcrypt from "bcryptjs";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { one, q } from "../lib/db.js";
import { hmac } from "../lib/crypto.js";
import { HttpError, parse } from "../lib/http.js";
import { audit } from "../lib/audit.js";
import { authenticate, bumpTokenVersion, readSessionToken, SESSION_COOKIE, sessionCookieOptions, signSession } from "../middleware/auth.js";
import { permissionsFor, ROLE_LABELS, type Role } from "../auth/permissions.js";

export const authRouter = Router();

const tooMany = { error: "Too many sign-in attempts. Wait 15 minutes and try again." };

/**
 * The address a limit counts by. An IPv6 address counts by its /64 network: one connection usually holds a whole /64,
 * so counting single addresses would let someone guess from a new address every time.
 */
export function addrKey(ip: string | undefined): string {
  if (!ip) return "-";
  const h = ip.toLowerCase();
  if (!h.includes(":") || /^::ffff:\d/.test(h)) return h.replace(/^::ffff:/, "");
  const w = ipv6Words(h);
  return w ? `${w.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64` : h;
}

// Per IP address. These counters live in this process's memory (they reset on restart and aren't shared
// between several app processes). Behind a reverse proxy set TRUST_PROXY=true, or every visitor shares the proxy's IP.
// Only failed sign-ins count: a whole office behind one address signing in each morning never reaches it.
const loginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: tooMany,
  keyGenerator: (req) => addrKey(req.ip),
  skipSuccessfulRequests: true,
});

// Per account and address: someone guessing at an account only slows themselves down, never the account's owner
// signing in from their own computer.
const accountLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 10,
  standardHeaders: false,
  legacyHeaders: false,
  message: tooMany,
  keyGenerator: (req) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 200) : "";
    return `acct:${email || "-"}|${addrKey(req.ip)}`;
  },
  // Successful sign-ins don't use up the account's allowance.
  skipSuccessfulRequests: true,
});

// A ceiling across all addresses, so one account can't be guessed at from many places at once. Addresses the person
// has signed in from before (login_known, last 90 days) don't count and aren't stopped by it, so guessing from
// elsewhere can't lock the owner out of the computer they always use.
const accountCeiling = rateLimit({
  windowMs: 15 * 60_000,
  limit: 100,
  standardHeaders: false,
  legacyHeaders: false,
  message: tooMany,
  keyGenerator: (req) => `ceil:${typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 200) : "-"}`,
  skipSuccessfulRequests: true,
  skip: async (req) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 200) : "";
    if (!email || !req.ip) return false;
    const known = await one(
      "SELECT 1 FROM login_known k JOIN users u ON u.id = k.user_id WHERE u.email=$1 AND k.ip_hash=$2 AND k.last_seen > now() - interval '90 days'",
      [email, hmac(req.ip)],
    ).catch(() => null);
    return !!known;
  },
});

/**
 * Wrong passwords lock an account for 15 minutes, but only from the address they came from: anyone who knows an
 * email address could otherwise lock its owner (an administrator, say) out on purpose. In this process's memory.
 */
const lockouts = new Map<string, { fails: number; until: number; at: number }>();
// By the email typed (not the account), so an address that has no account locks the same way and the lock gives
// nothing away about which emails exist.
const lockKey = (email: string, ip: string | undefined) => `${email}|${addrKey(ip)}`;
const lockedHere = (key: string) => (lockouts.get(key)?.until ?? 0) > Date.now();
function failedHere(key: string) {
  const now = Date.now();
  const cur = lockouts.get(key);
  const fails = (cur && cur.until <= now && cur.until > 0 ? 0 : (cur?.fails ?? 0)) + 1;
  lockouts.set(key, fails >= MAX_FAILS ? { fails: 0, until: now + LOCK_MINUTES * 60_000, at: now } : { fails, until: 0, at: now });
  // Keep the map small: forget locks that ended an hour ago and counts nobody added to for 15 minutes. Fresh counts
  // stay, so filling the map with made-up emails can't wipe someone's wrong-password count.
  if (lockouts.size > 5000)
    for (const [k, v] of lockouts) if ((v.until > 0 && v.until < now - 3_600_000) || (v.until === 0 && v.at < now - LOCK_MINUTES * 60_000)) lockouts.delete(k);
  // Still huge (a flood): the oldest go first, never one that's locked right now.
  if (lockouts.size > 50_000) for (const [k, v] of lockouts) if (lockouts.size > 40_000 && v.until <= now) lockouts.delete(k);
}

const DUMMY_HASH = bcrypt.hashSync("not-a-real-password-0", 12);
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;

authRouter.post("/login", loginLimiter, accountLimiter, accountCeiling, async (req, res) => {
  const body = parse(z.object({ email: z.string().email(), password: z.string().min(1).max(200) }), req.body);
  const email = body.email.toLowerCase();
  const user = await one("SELECT * FROM users WHERE email=$1", [email]);
  // One answer for unknown email, wrong password and turned-off account, so the form can't be used to find accounts.
  const generic = new HttpError(401, "That email and password don't match.");
  const key = lockKey(email, req.ip);
  const ok = await bcrypt.compare(body.password, user?.password_hash ?? DUMMY_HASH); // same timing either way
  // While locked, every try gets the same answer, right password or wrong, so guessing can't go on meanwhile.
  if (lockedHere(key)) throw new HttpError(429, "Too many wrong passwords from here. Try again in a few minutes.");
  if (!user) {
    failedHere(key);
    throw generic;
  }
  if (!ok) {
    failedHere(key);
    // Counted for the record (shown nowhere as a lock): the lock itself is per address, above.
    await q("UPDATE users SET failed_logins = failed_logins + 1 WHERE id=$1", [user.id]);
    await audit(req, "auth.login_failed", "user", user.id);
    throw generic;
  }
  if (!user.is_active) {
    await audit(req, "auth.login_failed", "user", user.id, { reason: "inactive" });
    throw generic;
  }
  lockouts.delete(key);
  // Remember this address as one they sign in from (only its keyed hash).
  if (req.ip)
    await q(
      `INSERT INTO login_known (user_id, ip_hash) VALUES ($1,$2) ON CONFLICT (user_id, ip_hash) DO UPDATE SET last_seen=now()`,
      [user.id, hmac(req.ip)],
    ).catch(() => undefined);
  await q("UPDATE users SET failed_logins=0, locked_until=NULL, last_login_at=now() WHERE id=$1", [user.id]);
  const session = { id: user.id, email: user.email, name: user.name, role: user.role as Role, mustChangePassword: !!user.must_change_password };
  res.cookie(SESSION_COOKIE, signSession(session, Number(user.token_version ?? 0)), sessionCookieOptions());
  req.user = session;
  await audit(req, "auth.login", "user", user.id);
  res.json({ user: { ...session, roleLabel: ROLE_LABELS[session.role], permissions: permissionsFor(session.role) } });
});

authRouter.post("/logout", async (req, res) => {
  // Signing out ends this session (this token, wherever it was copied), not the person's sessions on other devices.
  // A password change or an administrator turning the account off still ends them all (token_version).
  const payload = readSessionToken(req);
  // A tab signing out the person it was opened for must not end the session of someone who has since signed in
  // on this computer in another tab (the cookie is shared). The client counts this answer as "signed out".
  const expect = req.get("X-Expect-User");
  if (payload?.sub && expect && /^\d+$/.test(expect) && expect !== String(payload.sub)) {
    res.status(409).json({ error: "Someone else signed in on this computer in another tab. Their session was left alone.", code: "user-changed" });
    return;
  }
  if (payload?.sub) {
    const id = Number(payload.sub);
    if (typeof payload.jti === "string" && payload.jti) {
      const expires = typeof payload.exp === "number" ? new Date(payload.exp * 1000) : new Date(Date.now() + 24 * 3600_000);
      await q("INSERT INTO revoked_sessions (jti, user_id, expires_at) VALUES ($1,$2,$3) ON CONFLICT (jti) DO NOTHING", [payload.jti, id, expires]);
      // Tidy up: a revoked token past its own expiry can't be used anyway.
      await q("DELETE FROM revoked_sessions WHERE expires_at < now()").catch(() => undefined);
    } else {
      // A token from before sessions had their own id: the only way to end it is to end all of them.
      await q("UPDATE users SET token_version = token_version + 1 WHERE id=$1 AND token_version = $2", [id, Number(payload.tv ?? 0)]);
    }
  }
  res.clearCookie(SESSION_COOKIE, { ...sessionCookieOptions(), maxAge: undefined });
  res.json({ ok: true });
});

authRouter.get("/me", authenticate, (req, res) => {
  const u = req.user!;
  res.json({ user: { ...u, roleLabel: ROLE_LABELS[u.role], permissions: permissionsFor(u.role) } });
});

export const passwordRule = z
  .string()
  .min(12, "Use at least 12 characters")
  .max(200)
  .refine((v) => /[a-zA-Z]/.test(v) && /\d/.test(v), "Use letters and at least one number");

// Guessing the current password from a signed-in (perhaps borrowed) session: per person and address, like sign-in.
// Only a wrong current password counts as a try: a new password the rules turn down, or one that's the same as the
// current one, doesn't use up the allowance.
const changePasswordLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 10,
  standardHeaders: false,
  legacyHeaders: false,
  message: { error: "Too many tries. Wait 15 minutes and try again." },
  keyGenerator: (req) => `pw:${req.user?.id ?? "-"}|${addrKey(req.ip)}`,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => !res.locals.wrongCurrentPassword,
});

const changePasswordBody = z.object({ current: z.string(), next: passwordRule });
type ChangePasswordBody = z.infer<typeof changePasswordBody>;

authRouter.post(
  "/change-password",
  authenticate,
  // Checked before the limiter, so a new password that doesn't meet the rules isn't counted as a guess.
  (req, res, next) => {
    res.locals.changePassword = parse(changePasswordBody, req.body);
    next();
  },
  changePasswordLimiter,
  async (req, res) => {
  const body = res.locals.changePassword as ChangePasswordBody;
  // Wrong current passwords lock changing it from here for a while, the same way wrong sign-ins do.
  const key = `pw:${req.user!.id}|${addrKey(req.ip)}`;
  if (lockedHere(key)) throw new HttpError(429, "Too many wrong passwords from here. Try again in a few minutes.");
  const user = await one("SELECT password_hash FROM users WHERE id=$1", [req.user!.id]);
  if (!user || !(await bcrypt.compare(body.current, user.password_hash))) {
    res.locals.wrongCurrentPassword = true;
    failedHere(key);
    await audit(req, "auth.password_change_failed", "user", req.user!.id);
    throw new HttpError(400, "Your current password isn't right.");
  }
  lockouts.delete(key);
  if (body.next === body.current) throw new HttpError(400, "Choose a password you haven't been using.");
  await q("UPDATE users SET password_hash=$2, must_change_password=false, updated_at=now() WHERE id=$1", [req.user!.id, await bcrypt.hash(body.next, 12)]);
  // End every other session, then keep this one signed in with a fresh token.
  const tv = await bumpTokenVersion(req.user!.id);
  res.cookie(SESSION_COOKIE, signSession(req.user!, tv), sessionCookieOptions());
  await audit(req, "auth.password_changed", "user", req.user!.id);
  res.json({ ok: true });
  },
);
