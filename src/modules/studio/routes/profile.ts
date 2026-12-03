import { randomBytes } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import express, { Router } from "express";
import { authOf, avatarUrl, requireAuth } from "../auth/session.js";
import type { Config } from "../../../config.js";
import type { Db } from "../db.js";
import { HttpError } from "../errors.js";
import { matchesType, type ImageType } from "./assets.js";
import { logger } from "../../../shared/logger.js";

/** The largest profile picture accepted. The page shrinks photos before sending them. */
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

// Photos only: no SVG, so a profile picture can never carry a script.
const AVATAR_TYPES: Partial<Record<ImageType, string>> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

/**
 * Profile pictures. Stored in STUDIO_FILES_DIR/avatars, outside any public folder. A picture is seen
 * by its owner, the people of the same company, and the OLIVED team.
 */
export function profileRoutes(db: Db, config: Config) {
  const router = Router();
  const folder = path.join(path.resolve(config.STUDIO_FILES_DIR), "avatars");
  router.use(requireAuth);

  const removeFile = (key: string | null) => (key ? unlink(path.join(folder, path.basename(key))).catch(() => {}) : Promise.resolve());

  router.post("/avatar", express.raw({ type: Object.keys(AVATAR_TYPES), limit: MAX_AVATAR_BYTES }), async (req, res) => {
    const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim() as ImageType;
    const data = req.body as unknown;
    const ext = AVATAR_TYPES[type];
    if (!ext || !Buffer.isBuffer(data) || data.length === 0) throw new HttpError(400, "Upload a PNG, JPEG or WebP picture.");
    if (!matchesType(type, data)) throw new HttpError(400, "This file is not the image type it claims to be.");

    const { user } = authOf(req);
    const key = `${randomBytes(16).toString("hex")}.${ext}`;
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, key), data, { flag: "wx" });
    const before = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { avatarKey: true } });
    try {
      await db.user.update({ where: { id: user.id }, data: { avatarKey: key, avatarType: type } });
    } catch (error) {
      await removeFile(key);
      throw error;
    }
    await removeFile(before.avatarKey);
    logger.info(`[studio] Profile picture changed: ${user.email} (${data.length} bytes)`);
    res.status(201).json({ avatarUrl: avatarUrl({ id: user.id, avatarKey: key }) });
  });

  router.post("/avatar/delete", async (req, res) => {
    const { user } = authOf(req);
    const before = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { avatarKey: true } });
    await db.user.update({ where: { id: user.id }, data: { avatarKey: null, avatarType: null } });
    await removeFile(before.avatarKey);
    res.json({ success: true });
  });

  router.get("/avatar/:userId", async (req, res) => {
    const { user, organization, role } = authOf(req);
    const staff = role === "OLIVED_REVIEWER" || role === "OLIVED_ADMIN";
    const owner = await db.user.findFirst({
      where:
        staff || req.params.userId === user.id
          ? { id: req.params.userId }
          : { id: req.params.userId, memberships: { some: { organizationId: organization.id } } },
      select: { avatarKey: true, avatarType: true },
    });
    const file = owner?.avatarKey ? await readFile(path.join(folder, path.basename(owner.avatarKey))).catch(() => null) : null;
    if (!owner?.avatarType || !file) throw new HttpError(404, "Picture not found.");
    res.set({
      "Content-Type": owner.avatarType,
      // The address changes with each new picture (?v=), so it can be kept.
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
    res.send(file);
  });

  return router;
}
