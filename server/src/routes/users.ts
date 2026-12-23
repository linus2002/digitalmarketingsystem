import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { one, q } from "../lib/db.js";
import { badRequest, HttpError, intParam, notFound, parse } from "../lib/http.js";
import { audit } from "../lib/audit.js";
import { bumpTokenVersion, requirePerm } from "../middleware/auth.js";
import { ROLE_LABELS, ROLES } from "../auth/permissions.js";
import { passwordRule } from "./auth.js";

export const usersRouter = Router();

const EMAIL_TAKEN = "Someone already has this email. Edit their account instead (it may be turned off).";

// A light list everyone signed in can use, for "assign to" pickers.
usersRouter.get("/directory", async (_req, res) => {
  res.json({ users: await q("SELECT id, name, role FROM users WHERE is_active ORDER BY name") });
});

usersRouter.get("/", requirePerm("users.manage"), async (_req, res) => {
  // open_leads: inquiries still assigned to them (shown before turning someone off, so nothing is left with nobody).
  const users = await q(
    `SELECT u.id, u.email, u.name, u.role, u.is_active, u.last_login_at, u.created_at,
            (SELECT count(*)::int FROM leads l WHERE l.assigned_to = u.id AND l.status NOT IN ('closed','opted_out')) AS open_leads
     FROM users u ORDER BY u.created_at`,
  );
  res.json({ users, roles: ROLES.map((r) => ({ value: r, label: ROLE_LABELS[r] })) });
});

usersRouter.post("/", requirePerm("users.manage"), async (req, res) => {
  // The role decides what someone can do. Non-administrators are what make the two-person approval and the
  // pharmaceutical sign-off mean something: an administrator can approve their own posts.
  const b = parse(
    z.object({ email: z.string().email(), name: z.string().min(1).max(100), password: passwordRule, role: z.enum(ROLES, { error: "Pick a role for them" }) }),
    req.body,
  );
  const user = await one(
    // They choose their own password at their first sign-in (the administrator knows this one).
    "INSERT INTO users (email, name, role, password_hash, must_change_password) VALUES ($1,$2,$3,$4,true) RETURNING id, email, name, role, is_active, created_at",
    [b.email.toLowerCase(), b.name, b.role, await bcrypt.hash(b.password, 12)],
  ).catch((err: unknown) => {
    // The email is already someone's (perhaps an account that's turned off): say so by the Email box, not "That already exists."
    const e = err as { code?: string; constraint?: string };
    if (e?.code === "23505" && (!e.constraint || /email/i.test(e.constraint))) throw new HttpError(409, EMAIL_TAKEN, { field: "email" });
    throw err;
  });
  await audit(req, "user.created", "user", user!.id, { role: b.role });
  res.status(201).json({ user });
});

usersRouter.patch("/:id", requirePerm("users.manage"), async (req, res) => {
  const id = intParam(req.params.id);
  const b = parse(
    z.object({ name: z.string().min(1).max(100).optional(), role: z.enum(ROLES).optional(), is_active: z.boolean().optional(), password: passwordRule.optional() }),
    req.body,
  );
  if (id === req.user!.id && (b.role && b.role !== "admin" || b.is_active === false)) throw badRequest("You can't remove your own admin access or turn off your own account.");
  // Your own password changes only with your current one (Your account), so a session left open can't be used to take
  // over the account here.
  if (id === req.user!.id && b.password) throw badRequest("Change your own password in Your account (it asks for your current one).");
  const existing = await one("SELECT id FROM users WHERE id=$1", [id]);
  if (!existing) throw notFound("User");
  await q(
    `UPDATE users SET name=COALESCE($2,name), role=COALESCE($3,role), is_active=COALESCE($4,is_active),
       password_hash=COALESCE($5,password_hash), failed_logins=CASE WHEN $5 IS NULL THEN failed_logins ELSE 0 END,
       locked_until=CASE WHEN $5 IS NULL THEN locked_until END,
       -- Someone else's password reset by an administrator: they choose their own at their next sign-in.
       must_change_password=CASE WHEN $5 IS NOT NULL AND $6 THEN true ELSE must_change_password END,
       updated_at=now() WHERE id=$1`,
    [id, b.name ?? null, b.role ?? null, b.is_active ?? null, b.password ? await bcrypt.hash(b.password, 12) : null, id !== req.user!.id],
  );
  // A password reset or turning the account off signs the person out everywhere (never your own: refused above).
  if (b.password || b.is_active === false) await bumpTokenVersion(id);
  await audit(req, "user.updated", "user", id, { role: b.role, is_active: b.is_active, passwordReset: !!b.password, nameChanged: b.name !== undefined });
  res.json({ ok: true });
});
