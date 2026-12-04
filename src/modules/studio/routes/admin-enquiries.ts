import type { Router } from "express";
import { z } from "zod";
import { authOf } from "../auth/session.js";
import type { Db } from "../db.js";
import { HttpError } from "../errors.js";

const listSchema = z.object({
  take: z.coerce.number().int().min(1).max(100).default(20),
  skip: z.coerce.number().int().min(0).default(0),
  /** open: not answered yet; handled: answered; all: both. */
  state: z.enum(["open", "handled", "all"]).default("open"),
  q: z.string().trim().max(160).optional().transform((v) => v || undefined),
});

const handledSchema = z.object({ handled: z.boolean() });

/**
 * The website's quote requests, for OLIVED admins: newest first, open ones by default, and a way to
 * mark one as answered. Mounted on the admin router.
 */
export function addAdminEnquiryRoutes(router: Router, db: Db) {
  router.get("/enquiries", async (req, res) => {
    const { take, skip, state, q } = listSchema.parse(req.query);
    const where = {
      ...(state === "open" ? { handledAt: null } : state === "handled" ? { handledAt: { not: null } } : {}),
      ...(q ? { OR: [
        { fullName: { contains: q } },
        { company: { contains: q } },
        { email: { contains: q } },
        { country: { contains: q } },
      ] } : {}),
    };
    const [enquiries, total, open] = await Promise.all([
      db.enquiry.findMany({ where, orderBy: { receivedAt: "desc" }, take, skip, omit: { ip: true } }),
      db.enquiry.count({ where }),
      db.enquiry.count({ where: { handledAt: null } }),
    ]);
    res.json({ enquiries, total, open });
  });

  router.post("/enquiries/:id/handled", async (req, res) => {
    const { handled } = handledSchema.parse(req.body);
    const { user } = authOf(req);
    const { count } = await db.enquiry.updateMany({ where: { id: req.params.id }, data: { handledAt: handled ? new Date() : null } });
    if (!count) throw new HttpError(404, "Enquiry not found.");
    await db.auditLog.create({
      data: { userId: user.id, action: handled ? "enquiry.handled" : "enquiry.reopened", entityType: "enquiry", entityId: req.params.id },
    });
    res.json({ success: true });
  });
}
