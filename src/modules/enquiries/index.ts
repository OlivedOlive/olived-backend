import { randomUUID } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import type { Config } from "../../config.js";
import { enquirySchema, fieldErrors } from "./enquiry-schema.js";
import type { Mailer } from "./mailer.js";
import type { EnquiryStore } from "./storage.js";

export interface EnquiryDeps {
  config: Config;
  store: EnquiryStore;
  mailer: Mailer;
  log: Pick<Console, "info" | "warn" | "error">;
}

/** A person takes at least this long to fill in the form; bots send almost at once. */
const HUMAN_MIN_MS = 3000;

/** Quote requests from the website forms. Mounted at /api/enquiries. */
export function enquiryRoutes({ config, store, mailer, log }: EnquiryDeps) {
  const router = Router();

  const limiter = rateLimit({
    windowMs: config.RATE_LIMIT_WINDOW_MIN * 60 * 1000,
    limit: config.RATE_LIMIT_MAX,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { success: false, error: "Too many enquiries from this connection. Please try again later." },
  });

  router.use(express.json({ limit: "20kb" }));

  router.post("/", limiter, async (req: Request, res: Response) => {
    const body: unknown = req.body ?? {};

    // Honeypot: bots fill every field and send at once. A filled hidden field alone is not enough, as
    // browser autofill and password managers fill it too; it is spam only when the form was also sent
    // within a few seconds of appearing (or without that timing, as scripts posting directly do).
    const raw = (typeof body === "object" && body !== null ? body : {}) as { website?: unknown; fillMs?: unknown; email?: unknown };
    if (raw.website) {
      const fillMs = typeof raw.fillMs === "number" ? raw.fillMs : null;
      const from = String(raw.email ?? "unknown").slice(0, 120);
      if (fillMs === null || fillMs < HUMAN_MIN_MS) {
        log.warn(`[enquiries] Dropped as spam (hidden field filled, sent ${fillMs === null ? "without timing" : `after ${fillMs} ms`}), from ${from}: not saved, not emailed`);
        res.status(200).json({ success: true, mailed: false });
        return;
      }
      log.info(`[enquiries] Hidden field filled by the browser (autofill or an extension) for ${from}, after ${Math.round(fillMs / 1000)} s: treated as a person`);
    }

    const parsed = enquirySchema.safeParse(body);
    if (!parsed.success) {
      const fields = fieldErrors(parsed.error);
      res.status(422).json({
        success: false,
        error: "Please check the highlighted fields.",
        fields,
      });
      return;
    }

    const { website: _honeypot, ...data } = parsed.data;
    const enquiry = {
      id: randomUUID(),
      receivedAt: new Date().toISOString(),
      ...data,
      ...(config.STORE_IP ? { ip: req.ip } : {}),
    };

    try {
      await store.save(enquiry);
    } catch (err) {
      log.error("[enquiries] Could not save enquiry:", err);
      res.status(500).json({ success: false, error: "We could not save your enquiry. Please email Contact@olived.tn." });
      return;
    }

    const mailed = await mailer.sendEnquiry(enquiry);
    if (mailed) await store.markMailed?.(enquiry.id);
    log.info(`[enquiries] ${enquiry.id} saved (source=${enquiry.source}, mailed=${mailed})`);

    res.status(201).json({ success: true, mailed, id: enquiry.id });
  });

  return router;
}
