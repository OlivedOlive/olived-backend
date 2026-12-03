import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { allowedOrigins, type Config } from "../../../config.js";
import type { Mailer } from "../../enquiries/mailer.js";
import { logger } from "../../../shared/logger.js";
import { authOf, requireAuth } from "../auth/session.js";
import type { Db } from "../db.js";
import { emailLayout } from "../email-layout.js";
import { HttpError } from "../errors.js";

export const SUPPORT_TOPICS = {
  how: "How to use the Studio",
  design: "A question about my design",
  rules: "Market rules and label wording",
  barcode: "Barcode and GTIN",
  problem: "Something does not work",
  order: "Printing, prices and orders",
  other: "Something else",
} as const;
type Topic = keyof typeof SUPPORT_TOPICS;

const supportSchema = z.object({
  topic: z.enum(Object.keys(SUPPORT_TOPICS) as [Topic, ...Topic[]], "Choose a topic"),
  subject: z.string().trim().min(3, "Write a short subject").max(160, "Keep the subject under 160 characters"),
  message: z.string().trim().min(10, "Tell us a little more (at least 10 characters)").max(5000, "Keep the message under 5000 characters"),
  designId: z.string().trim().max(40).optional().transform((v) => v || undefined),
  /** The Studio page the question was sent from, to help reproduce a problem. */
  page: z.string().trim().max(300).optional(),
});

/**
 * Questions and problem reports from Studio users. Each one goes to the OLIVED inbox (MAIL_TO) with
 * Reply-To set to the user, appears in the OLIVED team's Studio notifications, and the user gets a copy.
 */
export function supportRoutes(db: Db, config: Config, mailer?: Mailer) {
  const router = Router();
  router.use(requireAuth);
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => `support:${req.auth?.user.id}`,
    message: { error: "You have sent several messages already. Please wait 15 minutes, or write to contact@olived.tn." },
  });

  router.post("/", limiter, async (req, res) => {
    const input = supportSchema.parse(req.body);
    const { user, organization } = authOf(req);
    // Only one of the user's own company's designs can be named.
    const design = input.designId
      ? await db.design.findFirst({ where: { id: input.designId, organizationId: organization.id }, select: { id: true, name: true, status: true, market: { select: { name: true } } } })
      : null;
    if (input.designId && !design) throw new HttpError(400, "Please check the highlighted fields.", { designId: "Choose one of your designs." });

    const site = allowedOrigins(config)[0] ?? "";
    const topic = SUPPORT_TOPICS[input.topic];
    const rows: [string, string][] = ([
      ["Topic", topic],
      ["From", `${user.name}${user.username ? ` (@${user.username})` : ""} <${user.email}>`],
      ["Company", organization.name],
      ["Design", design ? `${design.name} · ${design.market.name} · ${design.status.toLowerCase().replace("_", " ")}` : ""],
      ["Sent from", input.page ? `${site}${input.page.startsWith("/") ? input.page : ""}` : ""],
    ] as [string, string][]).filter(([, v]) => v);

    await db.auditLog.create({
      data: { organizationId: organization.id, userId: user.id, action: "support.question", entityType: "support", entityId: user.id, details: { topic: input.topic, subject: input.subject, designId: design?.id ?? null } },
    });

    // The OLIVED team sees it in the Studio too.
    const staff = await db.membership.findMany({ where: { role: { in: ["OLIVED_ADMIN", "OLIVED_REVIEWER"] } }, select: { userId: true, role: true } });
    const seen = new Map<string, string>();
    for (const m of staff) if (!seen.has(m.userId) || m.role === "OLIVED_ADMIN") seen.set(m.userId, m.role);
    if (seen.size) {
      await db.notification.createMany({
        data: [...seen].map(([userId, role]) => ({
          userId, type: "support.question", designId: design?.id ?? null,
          title: `Question from ${organization.name}: ${input.subject}`.slice(0, 200),
          body: `${user.name} · ${topic}: ${input.message.length > 240 ? `${input.message.slice(0, 237)}…` : input.message}`,
          link: design ? (role === "OLIVED_ADMIN" ? `/studio/admin/designs/${design.id}` : "/studio/review") : null,
        })),
      }).catch((error) => logger.error("[studio] Could not notify the team of a question:", error));
    }

    let emailed = false;
    if (mailer?.send) {
      const link = design ? `${site}/studio/admin/designs/${design.id}` : `${site}/studio/admin`;
      emailed = await mailer.send({
        subject: `Studio question: ${input.subject} · ${organization.name}`,
        text: [`${user.name} sent a question from OLIVED Studio.`, "", ...rows.map(([k, v]) => `${k}: ${v}`), "", input.message, "", "Reply to this email to answer them directly."].join("\n"),
        html: emailLayout({
          tone: "message",
          preheader: input.message.slice(0, 120),
          eyebrow: `Studio question · ${topic}`,
          title: input.subject,
          person: { name: user.name, detail: [user.username ? `@${user.username}` : "", organization.name].filter(Boolean).join(" · ") },
          quote: { text: input.message },
          rows,
          button: design ? { label: "Open the design", url: link } : undefined,
          footer: `Reply to this email to answer ${user.name} directly.`,
        }),
        replyTo: { name: user.name, address: user.email },
      }).catch(() => false);
      // A copy for the user, so they know it arrived and what they wrote.
      await mailer.send({
        to: user.email,
        subject: `We received your question: ${input.subject}`,
        text: [`Hello ${user.name},`, "", "Thank you, the OLIVED team received your message and will answer you by email.", "", `Your message (${topic}):`, input.message].join("\n"),
        html: emailLayout({
          preheader: "The OLIVED team will answer you by email.",
          eyebrow: "Message received",
          title: input.subject,
          intro: `Hello ${user.name}, thank you: the OLIVED team received your message and will answer you by email.`,
          quote: { label: `Your message · ${topic}`, text: input.message },
          button: { label: "Open OLIVED Studio", url: `${site}/studio/help` },
        }),
      }).catch(() => false);
    }
    logger.info(`[studio] Support question from ${user.email} (${organization.name}): "${input.subject}" · emailed: ${emailed}`);
    res.status(201).json({ success: true, emailed });
  });

  return router;
}
