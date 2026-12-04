import { createHash, randomBytes } from "node:crypto";
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { allowedOrigins, type Config } from "../../../config.js";
import type { Mailer } from "../../enquiries/mailer.js";
import { logger } from "../../../shared/logger.js";
import { hashPassword, verifyPassword } from "../auth/password.js";
import { weakPasswordReason } from "../auth/password-policy.js";
import { authOf, avatarUrl, requireAuth, startSession } from "../auth/session.js";
import type { Db } from "../db.js";
import { emailLayout } from "../email-layout.js";
import { HttpError } from "../errors.js";

/** How long an invitation link works. */
export const INVITATION_DAYS = 7;
/** Open invitations a company can have at once, so the form cannot be used to send mass email. */
const MAX_OPEN_INVITATIONS = 20;

const CLIENT_ROLES = ["CLIENT_MEMBER", "CLIENT_ADMIN"] as const;
type ClientRole = (typeof CLIENT_ROLES)[number];

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const email = z.email("Enter a valid email address").max(254).toLowerCase();
const inviteSchema = z.object({ email, role: z.enum(CLIENT_ROLES).default("CLIENT_MEMBER") });
const roleSchema = z.object({ role: z.enum(CLIENT_ROLES) });
const tokenSchema = z.object({ token: z.string().min(20).max(100) });
const acceptSchema = tokenSchema.extend({
  name: z.string().trim().max(120).optional(),
  password: z.string().max(200),
});

const ROLE_LABEL: Record<ClientRole, string> = { CLIENT_MEMBER: "Member", CLIENT_ADMIN: "Admin" };

/** Only the company's admin manages its team. OLIVED staff accounts are made with `npm run admin:create`. */
function requireCompanyAdmin(req: Parameters<typeof authOf>[0]) {
  const auth = authOf(req);
  if (auth.role !== "CLIENT_ADMIN") throw new HttpError(403, "Only your company's admin can manage the team.");
  return auth;
}

function invitationEmail(to: string, company: string, inviter: string, role: ClientRole, link: string) {
  const subject = `${inviter} invited you to ${company} on OLIVED Studio`;
  const text = [
    "Hello,",
    "",
    `${inviter} invited you to join ${company} on OLIVED Studio, where you design and check your private-label olive oil packaging with the OLIVED team.`,
    "",
    `Your role: ${ROLE_LABEL[role]}`,
    "",
    `Accept the invitation (the link works for ${INVITATION_DAYS} days):`,
    link,
    "",
    "If you were not expecting this, ignore this email.",
  ].join("\n");
  const html = emailLayout({
    preheader: `Join ${company} on OLIVED Studio. The link works for ${INVITATION_DAYS} days.`,
    eyebrow: "Team invitation",
    title: `Join ${company} on OLIVED Studio`,
    intro: `${inviter} invited you to join ${company} on OLIVED Studio, where you design and check your private-label olive oil packaging with the OLIVED team.`,
    rows: [["Company", company], ["Invited by", inviter], ["Your role", ROLE_LABEL[role]]],
    button: { label: "Accept the invitation", url: link },
    note: `The link works for ${INVITATION_DAYS} days. If you were not expecting this, ignore this email.`,
  });
  return { subject, text, html, to };
}

/** The signed-in company's people and open invitations; its admin invites, changes roles and removes. */
export function teamRoutes(db: Db, config: Config, mailer?: Mailer) {
  const router = Router();
  router.use(requireAuth);
  const site = allowedOrigins(config)[0] ?? "";

  router.get("/", async (req, res) => {
    const { organization, role } = authOf(req);
    const [members, invitations] = await Promise.all([
      db.membership.findMany({
        where: { organizationId: organization.id },
        orderBy: { createdAt: "asc" },
        select: { role: true, createdAt: true, user: { select: { id: true, name: true, email: true, username: true, avatarKey: true } } },
      }),
      role === "CLIENT_ADMIN"
        ? db.invitation.findMany({
          where: { organizationId: organization.id, acceptedAt: null, expiresAt: { gt: new Date() } },
          orderBy: { createdAt: "desc" },
          select: { id: true, email: true, role: true, expiresAt: true, createdAt: true },
        })
        : Promise.resolve([]),
    ]);
    res.json({
      canManage: role === "CLIENT_ADMIN",
      members: members.map(({ role: memberRole, createdAt, user }) => ({
        id: user.id, name: user.name, email: user.email, username: user.username, avatarUrl: avatarUrl(user), role: memberRole, joinedAt: createdAt,
      })),
      invitations,
    });
  });

  router.post("/invitations", async (req, res) => {
    const { organization, user } = requireCompanyAdmin(req);
    const input = inviteSchema.parse(req.body);
    const existing = await db.user.findUnique({
      where: { email: input.email },
      select: { memberships: { select: { organizationId: true } } },
    });
    if (existing?.memberships.some((m) => m.organizationId === organization.id)) {
      throw new HttpError(409, "Please check the highlighted fields.", { email: "This person is already in your team." });
    }
    if (existing?.memberships.length) {
      throw new HttpError(409, "Please check the highlighted fields.", {
        email: "This email already has an OLIVED Studio account with another company. Ask OLIVED to move it.",
      });
    }
    const open = await db.invitation.count({ where: { organizationId: organization.id, acceptedAt: null, expiresAt: { gt: new Date() } } });
    if (open >= MAX_OPEN_INVITATIONS) throw new HttpError(409, "Your company has many open invitations. Cancel some before sending more.");

    const token = randomBytes(32).toString("base64url");
    const invitation = await db.$transaction(async (tx) => {
      // A new invitation to the same address replaces the old one.
      await tx.invitation.deleteMany({ where: { organizationId: organization.id, email: input.email, acceptedAt: null } });
      const created = await tx.invitation.create({
        data: {
          organizationId: organization.id, email: input.email, role: input.role, tokenHash: hashToken(token),
          expiresAt: new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000),
        },
        select: { id: true, email: true, role: true, expiresAt: true, createdAt: true },
      });
      await tx.auditLog.create({
        data: { organizationId: organization.id, userId: user.id, action: "team.invited", entityType: "invitation", entityId: created.id, details: { email: input.email, role: input.role } },
      });
      return created;
    });

    const link = `${site}/studio/join?token=${token}`;
    const emailed = mailer?.send
      ? await mailer.send(invitationEmail(input.email, organization.name, user.name, input.role, link)).catch(() => false)
      : false;
    logger.info(`[studio] ${user.email} invited ${input.email} to ${organization.name} as ${input.role} · emailed: ${emailed}`);
    // Without email, the admin gets the link to pass on themselves.
    res.status(201).json({ invitation, emailed, ...(emailed ? {} : { link }) });
  });

  router.post("/invitations/:id/delete", async (req, res) => {
    const { organization, user } = requireCompanyAdmin(req);
    const { count } = await db.invitation.deleteMany({ where: { id: req.params.id, organizationId: organization.id, acceptedAt: null } });
    if (!count) throw new HttpError(404, "Invitation not found.");
    await db.auditLog.create({ data: { organizationId: organization.id, userId: user.id, action: "team.invitation_cancelled", entityType: "invitation", entityId: req.params.id } });
    res.json({ success: true });
  });

  router.post("/members/:userId/role", async (req, res) => {
    const { organization, user } = requireCompanyAdmin(req);
    const { role } = roleSchema.parse(req.body);
    // Not one's own role, so a company always keeps at least one admin.
    if (req.params.userId === user.id) throw new HttpError(409, "You cannot change your own role.");
    const { count } = await db.membership.updateMany({
      where: { userId: req.params.userId, organizationId: organization.id, role: { in: [...CLIENT_ROLES] } },
      data: { role },
    });
    if (!count) throw new HttpError(404, "This person is not in your team.");
    await db.auditLog.create({ data: { organizationId: organization.id, userId: user.id, action: "team.role_changed", entityType: "user", entityId: req.params.userId, details: { role } } });
    res.json({ success: true });
  });

  /** Takes someone out of the company: their logins end. Their designs stay with the company. */
  router.post("/members/:userId/remove", async (req, res) => {
    const { organization, user } = requireCompanyAdmin(req);
    if (req.params.userId === user.id) throw new HttpError(409, "You cannot remove yourself from your company.");
    await db.$transaction(async (tx) => {
      const { count } = await tx.membership.deleteMany({
        where: { userId: req.params.userId, organizationId: organization.id, role: { in: [...CLIENT_ROLES] } },
      });
      if (!count) throw new HttpError(404, "This person is not in your team.");
      await tx.session.deleteMany({ where: { userId: req.params.userId } });
      await tx.auditLog.create({ data: { organizationId: organization.id, userId: user.id, action: "team.removed", entityType: "user", entityId: req.params.userId } });
    });
    logger.info(`[studio] ${user.email} removed user ${req.params.userId} from ${organization.name}`);
    res.json({ success: true });
  });

  return router;
}

/**
 * Opening and accepting an invitation link. No login needed: the link itself is the proof. The token
 * travels in the body, not the address, so it never reaches the request log.
 */
export function invitationRoutes(db: Db, config: Config) {
  const router = Router();
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: config.AUTH_RATE_LIMIT_MAX,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Too many attempts. Please try again later." },
  });
  router.use(limiter);

  async function openInvitation(token: string) {
    const invitation = await db.invitation.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { organization: { select: { id: true, name: true } } },
    });
    if (!invitation || invitation.acceptedAt || invitation.expiresAt < new Date()) {
      throw new HttpError(404, "This invitation has expired or was cancelled. Ask your company's admin for a new one.");
    }
    const user = await db.user.findUnique({
      where: { email: invitation.email },
      select: { id: true, name: true, email: true, passwordHash: true, _count: { select: { memberships: true } } },
    });
    return { invitation, user };
  }

  router.post("/open", async (req, res) => {
    const { invitation, user } = await openInvitation(tokenSchema.parse(req.body).token);
    res.json({
      email: invitation.email,
      company: invitation.organization.name,
      role: invitation.role,
      /** The person already has a login (without a company): they confirm with their password. */
      existingAccount: Boolean(user),
    });
  });

  router.post("/accept", async (req, res) => {
    const input = acceptSchema.parse(req.body);
    const { invitation, user } = await openInvitation(input.token);
    if (user && user._count.memberships > 0) {
      throw new HttpError(409, "This email already belongs to a company on OLIVED Studio.");
    }
    if (user && !(await verifyPassword(input.password, user.passwordHash))) {
      throw new HttpError(400, "Please check the highlighted fields.", { password: "This is not the password of this account." });
    }
    const name = input.name?.trim() ?? "";
    if (!user) {
      const fields: Record<string, string> = {};
      if (!name) fields.name = "Enter your name";
      if (input.password.length < 10) fields.password = "Use at least 10 characters";
      else {
        const weak = weakPasswordReason(input.password, { email: invitation.email, name });
        if (weak) fields.password = weak;
      }
      if (Object.keys(fields).length) throw new HttpError(400, "Please check the highlighted fields.", fields);
    }
    const passwordHash = user ? null : await hashPassword(input.password);

    const userId = await db.$transaction(async (tx) => {
      // Used once: a second accept of the same link finds it taken.
      const { count } = await tx.invitation.updateMany({ where: { id: invitation.id, acceptedAt: null }, data: { acceptedAt: new Date() } });
      if (!count) throw new HttpError(404, "This invitation has already been used.");
      const id = user
        ? user.id
        : (await tx.user.create({ data: { email: invitation.email, name, passwordHash: passwordHash! }, select: { id: true } })).id;
      await tx.membership.create({ data: { userId: id, organizationId: invitation.organizationId, role: invitation.role } });
      await tx.auditLog.create({
        data: { organizationId: invitation.organizationId, userId: id, action: "team.joined", entityType: "invitation", entityId: invitation.id },
      });
      return id;
    });
    await startSession(db, config, res, userId);
    logger.info(`[studio] ${invitation.email} joined ${invitation.organization.name} with an invitation`);
    res.status(201).json({ success: true });
  });

  return router;
}
