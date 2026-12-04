import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { DUMMY_HASH, hashPassword, verifyPassword } from "../auth/password.js";
import { newResetCode, RESET_CODE_MINUTES, RESET_MAX_ATTEMPTS, resetCodeEmail } from "../auth/password-reset.js";
import type { Mailer } from "../../enquiries/mailer.js";
import { allowedOrigins } from "../../../config.js";
import { weakPasswordReason } from "../auth/password-policy.js";
import { authOf, avatarUrl, clearSessionCookie, requireAuth, startSession } from "../auth/session.js";
import type { Config } from "../../../config.js";
import type { Db } from "../db.js";
import { HttpError, isUniqueViolation } from "../errors.js";
import { logger } from "../../../shared/logger.js";

const email = z.email("Enter a valid email address").max(254).toLowerCase();

const registerSchema = z
  .object({
    name: z.string().trim().min(1, "Enter your name").max(120),
    company: z.string().trim().min(1, "Enter your company").max(160),
    email,
    password: z.string().min(10, "Use at least 10 characters").max(200),
  })
  .superRefine((input, ctx) => {
    const reason = weakPasswordReason(input.password, input);
    if (reason) ctx.addIssue({ code: "custom", path: ["password"], message: reason });
  });

/** Lower case, 3 to 30 characters: letters, digits, and . _ - inside. Never an @, so it cannot look like an email. */
const username = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, "Use at least 3 characters")
  .max(30, "Use 30 characters at most")
  .regex(/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/, "Use letters, digits, and . _ - (not at the start or end)");

/** Optional text: empty means "not given". */
const optional = (max: number) =>
  z.string().trim().max(max, `Use ${max} characters at most`).nullish().transform((v) => v || null);

/** Logs in with an email or a username (`login`); `email` is still accepted from older pages. */
const loginSchema = z
  .object({ login: z.string().trim().max(254).optional(), email: z.string().trim().max(254).optional(), password: z.string().max(200) })
  .transform(({ login, email: e, password }) => ({ login: (login || e || "").toLowerCase(), password }))
  .refine((v) => v.login.length > 0, { path: ["login"], message: "Enter your email or username" });

const profileSchema = z.object({
  name: z.string().trim().min(1, "Enter your name").max(120),
  username: z.union([z.literal(""), username]).nullish().transform((v) => v || null),
});

export const BUSINESS_TYPES = ["IMPORTER", "DISTRIBUTOR", "RETAILER", "BRAND_OWNER", "FOOD_SERVICE", "OTHER"] as const;
const companySchema = z.object({
  name: z.string().trim().min(1, "Enter the company name").max(160),
  legalName: optional(200),
  businessType: z.union([z.literal(""), z.enum(BUSINESS_TYPES)]).nullish().transform((v) => v || null),
  taxId: optional(60),
  address: optional(500),
  city: optional(120),
  postalCode: optional(20),
  country: z
    .union([z.literal(""), z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Pick a country")])
    .nullish()
    .transform((v) => v || null),
  phone: optional(40).refine((v) => !v || /^[+()\d\s.-]{5,40}$/.test(v), "Enter a phone number, e.g. +216 71 000 000"),
  website: optional(200).refine((v) => !v || /^(https?:\/\/)?[^\s/]+\.[^\s]+$/i.test(v), "Enter a web address, e.g. www.company.com"),
});

type Company = {
  id: string; name: string; legalName: string | null; businessType: string | null; taxId: string | null; address: string | null;
  city: string | null; postalCode: string | null; country: string | null; phone: string | null; website: string | null;
};
const companyView = (o: Company) => ({
  id: o.id, name: o.name, legalName: o.legalName, businessType: o.businessType, taxId: o.taxId, address: o.address,
  city: o.city, postalCode: o.postalCode, country: o.country, phone: o.phone, website: o.website,
});

/** The user a login name points to: an email has an @, a username never does. */
const findByLogin = (db: Db, login: string) =>
  login.includes("@") ? db.user.findUnique({ where: { email: login } }) : db.user.findUnique({ where: { username: login } });
const forgotSchema = z.object({ email });
const newPassword = z.string().min(10, "Use at least 10 characters").max(200);
const resetSchema = z.object({
  email,
  code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code from the email"),
  password: newPassword,
});
const changeSchema = z.object({ current: z.string().max(200), password: newPassword });
const WRONG_CODE = "This code is wrong or has expired. Check the email, or ask for a new code.";

export function authRoutes(db: Db, config: Config, mailer?: Mailer) {
  const router = Router();
  const window = 15 * 60 * 1000;
  const common = { windowMs: window, standardHeaders: "draft-8", legacyHeaders: false } as const;

  // Per connection. Behind the website every visitor shares its address unless TRUST_PROXY is set
  // behind a proxy that adds X-Forwarded-For, so the per-account limit below is the real guard.
  const signUpLimiter = rateLimit({
    ...common,
    limit: config.AUTH_RATE_LIMIT_MAX,
    message: { error: "Too many sign-ups from this connection. Please try again later." },
  });
  const loginIpLimiter = rateLimit({
    ...common,
    limit: config.AUTH_RATE_LIMIT_MAX,
    skipSuccessfulRequests: true,
    message: { error: "Too many attempts. Please try again later." },
  });

  // Per account: wrong passwords for one email lock that email for the window, whatever the
  // address they come from. Successful logins do not count.
  const accountLimiter = rateLimit({
    ...common,
    limit: config.LOGIN_MAX_FAILURES,
    skipSuccessfulRequests: true,
    // Keyed on the account's email, so switching between email and username gives no extra tries.
    keyGenerator: async (req) => {
      const login = String(req.body?.login || req.body?.email || "").trim().toLowerCase();
      if (!login || login.includes("@")) return `account:${login}`;
      const user = await db.user.findUnique({ where: { username: login }, select: { email: true } }).catch(() => null);
      return `account:${user?.email ?? login}`;
    },
    handler: (req, res, _next, options) => {
      logger.warn(`[studio] Login locked for 15 minutes after repeated wrong passwords: ${String(req.body?.login || req.body?.email || "")}`);
      res.status(options.statusCode).json({
        error: "Too many wrong passwords for this account. Please wait 15 minutes and try again.",
      });
    },
  });

  router.post("/register", signUpLimiter, async (req, res) => {
    const input = registerSchema.parse(req.body);
    const passwordHash = await hashPassword(input.password);
    try {
      const user = await db.user.create({
        data: {
          email: input.email,
          name: input.name,
          passwordHash,
          memberships: { create: { role: "CLIENT_ADMIN", organization: { create: { name: input.company } } } },
        },
      });
      await startSession(db, config, res, user.id);
      logger.info(`[studio] New account: ${input.email} (${input.company})`);
      res.status(201).json({ success: true });
    } catch (err) {
      if (isUniqueViolation(err)) {
        logger.warn(`[studio] Sign-up refused, email already used: ${input.email}`);
        throw new HttpError(409, "An account with this email already exists.");
      }
      throw err;
    }
  });

  router.post("/login", loginIpLimiter, accountLimiter, async (req, res) => {
    const input = loginSchema.parse(req.body);
    const user = await findByLogin(db, input.login);
    const valid = await verifyPassword(input.password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !valid) {
      logger.warn(`[studio] Failed login: ${input.login}`);
      throw new HttpError(401, "Wrong email, username or password.");
    }
    // Someone removed from their company keeps the login but has nothing to open.
    if (!(await db.membership.count({ where: { userId: user.id } }))) {
      throw new HttpError(403, "Your account is no longer part of a company. Ask your company's admin to invite you again.");
    }
    await startSession(db, config, res, user.id);
    logger.info(`[studio] Logged in: ${user.email}`);
    res.json({ success: true });
  });

  // Codes by email: a few per connection and per account, so the form cannot flood an inbox.
  const forgotLimiter = rateLimit({
    ...common,
    limit: 5,
    keyGenerator: (req) => `forgot:${String(req.body?.email ?? "").trim().toLowerCase()}`,
    message: { error: "Too many codes asked for this account. Please wait 15 minutes." },
  });
  const resetIpLimiter = rateLimit({ ...common, limit: config.AUTH_RATE_LIMIT_MAX, message: { error: "Too many attempts. Please try again later." } });

  /**
   * Sends a code to set a new password. The answer is the same whether or not the email has an
   * account, so the form does not tell who uses the Studio.
   */
  router.post("/forgot", resetIpLimiter, forgotLimiter, async (req, res) => {
    const input = forgotSchema.parse(req.body);
    const user = await db.user.findUnique({ where: { email: input.email }, select: { id: true, name: true, email: true } });
    if (user) {
      const code = newResetCode();
      await db.$transaction([
        db.passwordReset.deleteMany({ where: { userId: user.id } }),
        db.passwordReset.create({ data: { userId: user.id, codeHash: await hashPassword(code), expiresAt: new Date(Date.now() + RESET_CODE_MINUTES * 60_000) } }),
      ]);
      const sent = mailer?.send ? await mailer.send(resetCodeEmail(user, code, allowedOrigins(config)[0] ?? "")) : false;
      logger.info(`[studio] Password code ${sent ? "emailed" : "NOT emailed"} to ${user.email}`);
      // Without SMTP on a development machine, the code is in the log so the flow can still be tried.
      if (!sent && config.NODE_ENV !== "production") logger.warn(`[studio] Development only, code for ${user.email}: ${code}`);
    } else {
      logger.info(`[studio] Password code asked for an unknown email: ${input.email}`);
    }
    res.json({ success: true });
  });

  /** Sets a new password with the emailed code, ends every other login and logs in. */
  router.post("/reset", resetIpLimiter, async (req, res) => {
    const input = resetSchema.parse(req.body);
    const user = await db.user.findUnique({ where: { email: input.email }, select: { id: true, name: true, email: true } });
    const reset = user && await db.passwordReset.findFirst({ where: { userId: user.id }, orderBy: { createdAt: "desc" } });
    if (!user || !reset || reset.expiresAt < new Date() || reset.attempts >= RESET_MAX_ATTEMPTS) {
      await verifyPassword(input.code, DUMMY_HASH); // Same time whatever went wrong.
      throw new HttpError(400, WRONG_CODE);
    }
    if (!(await verifyPassword(input.code, reset.codeHash))) {
      const attempts = reset.attempts + 1;
      if (attempts >= RESET_MAX_ATTEMPTS) await db.passwordReset.deleteMany({ where: { userId: user.id } });
      else await db.passwordReset.update({ where: { id: reset.id }, data: { attempts } });
      logger.warn(`[studio] Wrong password code for ${user.email} (${attempts}/${RESET_MAX_ATTEMPTS})`);
      throw new HttpError(400, attempts >= RESET_MAX_ATTEMPTS ? "Too many wrong codes. Ask for a new code." : WRONG_CODE);
    }
    const weak = weakPasswordReason(input.password, user);
    if (weak) throw new HttpError(400, "Please check the highlighted fields.", { password: weak });
    await db.$transaction([
      db.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(input.password) } }),
      db.passwordReset.deleteMany({ where: { userId: user.id } }),
      db.session.deleteMany({ where: { userId: user.id } }),
      db.auditLog.create({ data: { userId: user.id, action: "user.password_reset", entityType: "user", entityId: user.id } }),
    ]);
    await startSession(db, config, res, user.id);
    logger.info(`[studio] Password set with an emailed code: ${user.email}`);
    res.json({ success: true });
  });

  /** Changes the password of the signed-in user, who confirms the current one; other logins end. */
  router.post("/password", requireAuth, loginIpLimiter, async (req, res) => {
    const input = changeSchema.parse(req.body);
    const { user, sessionId } = authOf(req);
    const stored = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { passwordHash: true } });
    if (!(await verifyPassword(input.current, stored.passwordHash))) {
      throw new HttpError(400, "Please check the highlighted fields.", { current: "This is not your current password." });
    }
    const weak = weakPasswordReason(input.password, user);
    if (weak) throw new HttpError(400, "Please check the highlighted fields.", { password: weak });
    await db.$transaction([
      db.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(input.password) } }),
      db.session.deleteMany({ where: { userId: user.id, id: { not: sessionId } } }),
      db.auditLog.create({ data: { userId: user.id, action: "user.password_changed", entityType: "user", entityId: user.id } }),
    ]);
    logger.info(`[studio] Password changed: ${user.email}`);
    res.json({ success: true });
  });

  router.post("/logout", requireAuth, async (req, res) => {
    await db.session.delete({ where: { id: authOf(req).sessionId } });
    logger.info(`[studio] Logged out: ${authOf(req).user.email}`);
    clearSessionCookie(config, res);
    res.json({ success: true });
  });

  router.get("/me", requireAuth, async (req, res) => {
    const { user, organization, role } = authOf(req);
    const company = await db.organization.findUniqueOrThrow({ where: { id: organization.id } });
    res.json({ user, organization: companyView(company), role });
  });

  /** The signed-in user's own name and username. */
  router.post("/profile", requireAuth, async (req, res) => {
    const input = profileSchema.parse(req.body);
    const { user } = authOf(req);
    try {
      const saved = await db.user.update({ where: { id: user.id }, data: { name: input.name, username: input.username } });
      await db.auditLog.create({
        data: { userId: user.id, action: "user.profile_updated", entityType: "user", entityId: user.id, details: { name: input.name, username: input.username } },
      });
      logger.info(`[studio] Profile updated: ${user.email}`);
      res.json({ user: { id: saved.id, email: saved.email, name: saved.name, username: saved.username, avatarUrl: avatarUrl(saved) } });
    } catch (err) {
      if (isUniqueViolation(err)) throw new HttpError(409, "Please check the highlighted fields.", { username: "This username is taken. Try another one." });
      throw err;
    }
  });

  /** The company's business details. Only its admin (or an OLIVED admin) can change them. */
  router.post("/company", requireAuth, async (req, res) => {
    const { user, organization, role } = authOf(req);
    if (role !== "CLIENT_ADMIN" && role !== "OLIVED_ADMIN") throw new HttpError(403, "Only your company's admin can change these details.");
    const input = companySchema.parse(req.body);
    const saved = await db.organization.update({ where: { id: organization.id }, data: input });
    await db.auditLog.create({
      data: { organizationId: organization.id, userId: user.id, action: "organization.updated", entityType: "organization", entityId: organization.id, details: input },
    });
    logger.info(`[studio] Company details updated: ${saved.name} by ${user.email}`);
    res.json({ organization: companyView(saved) });
  });

  return router;
}
