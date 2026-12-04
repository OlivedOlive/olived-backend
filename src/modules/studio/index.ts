import express, { Router, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { allowedOrigins, type Config } from "../../config.js";
import { loadAuth } from "./auth/session.js";
import type { Db } from "./db.js";
import { errorHandler, HttpError } from "./errors.js";
import { assetRoutes } from "./routes/assets.js";
import { authRoutes } from "./routes/auth.js";
import { catalogRoutes } from "./routes/catalog.js";
import { adminRoutes, designRoutes, reviewRoutes } from "./routes/designs.js";
import { notificationRoutes } from "./routes/notifications.js";
import { profileRoutes } from "./routes/profile.js";
import { supportRoutes } from "./routes/support.js";
import { invitationRoutes, teamRoutes } from "./routes/team.js";
import type { Mailer } from "../enquiries/mailer.js";

/**
 * Second layer against cross-site requests (CSRF), on top of the SameSite cookie: a change must
 * come from the website, judged by the Origin header and, when the browser sends it, Sec-Fetch-Site.
 */
function rejectOtherOrigins(allowed: string[]): RequestHandler {
  return (req, _res, next) => {
    if (req.method === "GET" || req.method === "HEAD") return next();
    const { origin } = req.headers;
    const crossSite = req.headers["sec-fetch-site"] === "cross-site";
    if ((origin && !allowed.includes(origin)) || crossSite) {
      throw new HttpError(403, "This request is not allowed from another website.");
    }
    next();
  };
}

/** Caps the changes one account can make, so a single login cannot flood the server. */
function limitChangesPerUser(): RequestHandler {
  return rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    // The live checklist posts as the client types, but changes nothing.
    skip: (req) => req.method === "GET" || req.method === "HEAD" || !req.auth || req.path.endsWith("/check"),
    keyGenerator: (req) => `user:${req.auth?.user.id}`,
    message: { error: "You are making changes too quickly. Please wait a minute." },
  });
}

/**
 * OLIVED Studio: accounts, catalog, packaging designs and review. Mounted at /api/studio.
 * The website forwards its /api/studio/* requests here, so the login cookie stays on the site's own domain.
 */
export function studioRoutes(config: Config, db: Db, mailer?: Mailer) {
  const router = Router();

  router.get("/health", async (_req, res) => {
    await db.$queryRaw`SELECT 1`;
    res.json({ status: "ok" });
  });

  router.use(rejectOtherOrigins(allowedOrigins(config).map((o) => new URL(o).origin)));
  // Images are uploaded as raw bytes, so they are routed before the JSON parser.
  router.use("/assets", loadAuth(db, config), limitChangesPerUser(), assetRoutes(db, config));
  // Profile pictures too; the JSON parts of the profile are under /auth.
  router.use("/profile", loadAuth(db, config), limitChangesPerUser(), profileRoutes(db, config));
  router.use(express.json({ limit: "200kb" }));
  router.use(loadAuth(db, config));
  router.use(limitChangesPerUser());

  router.use("/auth", authRoutes(db, config, mailer));
  router.use("/catalog", catalogRoutes(db));
  router.use("/designs", designRoutes(db, config, mailer));
  router.use("/notifications", notificationRoutes(db));
  router.use("/support", supportRoutes(db, config, mailer));
  router.use("/team", teamRoutes(db, config, mailer));
  router.use("/invitations", invitationRoutes(db, config));
  router.use("/review", reviewRoutes(db, config, mailer));
  router.use("/admin", adminRoutes(db, config, mailer));

  router.use((_req, res) => {
    res.status(404).json({ error: "Not found." });
  });
  router.use(errorHandler);

  return router;
}

/** Answers every studio request while DATABASE_URL is empty. */
export const studioOff: RequestHandler = (_req, res) => {
  res.status(503).json({ error: "OLIVED Studio is not set up on this server yet." });
};

export { createDb, type Db } from "./db.js";
