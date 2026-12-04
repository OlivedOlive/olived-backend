import type { Db } from "../db.js";
import { HttpError, isUniqueViolation } from "../errors.js";
import { type DesignStatus, Prisma } from "../../../generated/prisma/client.js";
import { enqueue } from "../jobs/queue.js";
import type { DesignContent } from "./validate.js";

const EDITABLE: DesignStatus[] = ["DRAFT", "CHANGES_REQUESTED"];
/** An autosave updates the latest version while it is younger than this; after, it starts a new one. */
const AUTOSAVE_WINDOW_MS = 30 * 60 * 1000;

const latestVersion = {
  orderBy: { number: "desc" },
  take: 1,
  include: {
    validationResults: { orderBy: { createdAt: "desc" }, take: 1 },
    approvals: { orderBy: { createdAt: "desc" }, take: 1, select: { decision: true, comment: true } },
  },
} satisfies Prisma.Design$versionsArgs;

const designDetails = {
  market: { include: { ruleSets: { where: { status: "PUBLISHED" }, orderBy: { version: "desc" }, take: 1 } } },
  template: { include: { variant: { include: { product: true } } } },
  versions: latestVersion,
} satisfies Prisma.DesignInclude;

/**
 * All client access to designs goes through here. MySQL has no row-level security, so this is
 * what keeps each organization's designs private: every query below filters on organizationId.
 */
export function designsFor(db: Db, organizationId: string) {
  async function find(id: string) {
    const design = await db.design.findFirst({ where: { id, organizationId }, include: designDetails });
    if (!design) throw new HttpError(404, "Design not found.");
    return design;
  }

  /** Locks the design row, so saving and submitting cannot overlap. */
  async function lockEditable(tx: Prisma.TransactionClient, id: string, data: Prisma.DesignUpdateManyMutationInput) {
    const { count } = await tx.design.updateMany({
      where: { id, organizationId, status: { in: EDITABLE } },
      data,
    });
    if (count === 0) throw new HttpError(409, "This design can no longer be changed.");
  }

  return {
    list: () =>
      db.design.findMany({
        where: { organizationId },
        orderBy: { updatedAt: "desc" },
        include: {
          market: true,
          template: { include: { variant: { include: { product: true } } } },
          // The latest content draws the label picture on each project card.
          versions: { orderBy: { number: "desc" }, take: 1, select: { number: true, content: true, createdAt: true } },
        },
      }),

    find,

    async create(input: { name: string; templateId: string; marketId: string; content: DesignContent }, userId: string) {
      const [template, ruleSet] = await Promise.all([
        db.packagingTemplate.findFirst({ where: { id: input.templateId, active: true } }),
        db.ruleSet.findFirst({ where: { marketId: input.marketId, status: "PUBLISHED", market: { active: true } } }),
      ]);
      if (!template) throw new HttpError(400, "This packaging is not available.");
      if (!ruleSet) throw new HttpError(400, "This market is not available yet.");

      return db.$transaction(async (tx) => {
        const design = await tx.design.create({
          data: {
            organizationId,
            createdById: userId,
            templateId: input.templateId,
            marketId: input.marketId,
            name: input.name,
            versions: { create: { number: 1, content: input.content, createdById: userId } },
          },
        });
        await tx.auditLog.create({
          data: { organizationId, userId, action: "design.created", entityType: "design", entityId: design.id },
        });
        return design;
      });
    },

    /**
     * Saves the editor's content as a new version. An autosave instead updates the latest version when
     * nobody has checked or reviewed it yet, it is the same person's, and it is recent: so typing does
     * not pile up hundreds of versions, while every version that was sent stays exactly as it was sent.
     */
    async addVersion(id: string, content: DesignContent, userId: string, autosave = false) {
      await find(id);
      try {
        return await db.$transaction(async (tx) => {
          await lockEditable(tx, id, { updatedAt: new Date() });
          const last = await tx.designVersion.findFirst({
            where: { designId: id }, orderBy: { number: "desc" },
            include: { _count: { select: { validationResults: true, approvals: true } } },
          });
          if (autosave && last && last.createdById === userId && !last._count.validationResults && !last._count.approvals
            && Date.now() - last.createdAt.getTime() < AUTOSAVE_WINDOW_MS) {
            return tx.designVersion.update({ where: { id: last.id }, data: { content } });
          }
          return tx.designVersion.create({
            data: { designId: id, number: (last?.number ?? 0) + 1, content, createdById: userId },
          });
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw new HttpError(409, "This design was just saved elsewhere. Please reload.");
        throw err;
      }
    },

    async submit(id: string, userId: string) {
      await find(id);

      await db.$transaction(async (tx) => {
        await lockEditable(tx, id, { status: "SUBMITTED" });
        const version = await tx.designVersion.findFirst({ where: { designId: id }, orderBy: { number: "desc" } });
        if (!version) throw new HttpError(409, "This design has nothing to submit.");
        await enqueue(tx, "design.validate", { versionId: version.id });
        await tx.auditLog.create({
          data: {
            organizationId,
            userId,
            action: "design.submitted",
            entityType: "design",
            entityId: id,
            details: { version: version.number },
          },
        });
      });
      return find(id);
    },

    /**
     * Deletes a design the company is still working on (a draft, or one sent back for changes), with
     * its versions and conversation. Designs waiting for review or approved stay, as OLIVED works on them.
     * Returns the ids of the deleted versions, so their preview files can be removed too.
     */
    async remove(id: string, userId: string) {
      return db.$transaction(async (tx) => {
        const design = await tx.design.findFirst({
          where: { id, organizationId }, select: { id: true, name: true, status: true, versions: { select: { id: true } } },
        });
        if (!design) throw new HttpError(404, "Design not found.");
        const { count } = await tx.design.deleteMany({ where: { id, organizationId, status: { in: EDITABLE } } });
        if (count === 0) throw new HttpError(409, "Only drafts and designs sent back for changes can be deleted.");
        await tx.auditLog.create({
          data: { organizationId, userId, action: "design.deleted", entityType: "design", entityId: id, details: { name: design.name, status: design.status } },
        });
        return design.versions.map((v) => v.id);
      });
    },

    /** A new draft with the latest content of a design, on the same packaging and market. Any status can be copied. */
    async copy(id: string, name: string | undefined, userId: string) {
      const source = await find(id);
      const latest = source.versions[0];
      const [template, ruleSet] = await Promise.all([
        db.packagingTemplate.findFirst({ where: { id: source.templateId, active: true }, select: { id: true } }),
        db.ruleSet.findFirst({ where: { marketId: source.marketId, status: "PUBLISHED", market: { active: true } }, select: { id: true } }),
      ]);
      if (!template) throw new HttpError(409, "This packaging is no longer available, so the design cannot be copied.");
      if (!ruleSet) throw new HttpError(409, "This market is no longer available, so the design cannot be copied.");
      const copyName = (name || `${source.name} (copy)`).slice(0, 160);
      return db.$transaction(async (tx) => {
        const design = await tx.design.create({
          data: {
            organizationId,
            createdById: userId,
            templateId: source.templateId,
            marketId: source.marketId,
            name: copyName,
            versions: { create: { number: 1, content: (latest?.content ?? {}) as Prisma.InputJsonValue, createdById: userId } },
          },
        });
        await tx.auditLog.create({
          data: { organizationId, userId, action: "design.copied", entityType: "design", entityId: design.id, details: { from: id } },
        });
        return design;
      });
    },
  };
}

/** For the OLIVED team only: these read across all organizations. */
export function reviewQueue(db: Db) {
  return {
    async list() {
      const designs = await db.design.findMany({
        where: { status: "SUBMITTED" },
        orderBy: { updatedAt: "asc" },
        include: { ...designDetails, organization: true },
      });
      return designs.filter((d) => d.versions[0]?.validationResults[0]?.passed);
    },

    /** One page of designs for the admin dashboard, newest first, optionally of one status. */
    async listForAdmin({ status, take, skip = 0, q, market, sort = "recent" }: {
      status?: DesignStatus; take: number; skip?: number;
      /** Part of the design name, the company name, or the creator's name or email. */
      q?: string;
      /** Market code, for example DE. */
      market?: string;
      sort?: "recent" | "oldest" | "name";
    }) {
      const where = {
        ...(status ? { status } : {}),
        ...(market ? { market: { code: market } } : {}),
        ...(q ? { OR: [
          { name: { contains: q } },
          { organization: { name: { contains: q } } },
          { createdBy: { name: { contains: q } } },
          { createdBy: { email: { contains: q } } },
        ] } : {}),
      };
      const orderBy = sort === "name" ? { name: "asc" as const } : { updatedAt: sort === "oldest" ? "asc" as const : "desc" as const };
      const [designs, total] = await Promise.all([
        db.design.findMany({
          where,
          orderBy,
          take,
          skip,
          include: { ...designDetails, organization: { select: { name: true } }, createdBy: { select: { id: true, name: true, email: true } } },
        }),
        db.design.count({ where }),
      ]);
      return { designs, total };
    },

    /** One design for the admin's detail page, from any organisation. */
    async findForAdmin(id: string) {
      const design = await db.design.findUnique({
        where: { id },
        include: { ...designDetails, organization: { select: { name: true } }, createdBy: { select: { id: true, name: true, email: true } } },
      });
      if (!design) throw new HttpError(404, "Design not found.");
      return design;
    },

    async decide(id: string, decision: "APPROVED" | "CHANGES_REQUESTED", comment: string | undefined, reviewerId: string, expectedVersionId?: string) {
      await db.$transaction(async (tx) => {
        const { count } = await tx.design.updateMany({ where: { id, status: "SUBMITTED" }, data: { status: decision } });
        const design = await tx.design.findUnique({ where: { id }, include: { versions: latestVersion } });
        const version = design?.versions[0];
        if (!design || !version) throw new HttpError(404, "Design not found.");
        if (!version.validationResults[0]?.passed) throw new HttpError(409, "This version has not passed the market checks.");
        if (count === 0) throw new HttpError(409, "This design is not waiting for review.");
        if (expectedVersionId && version.id !== expectedVersionId) {
          throw new HttpError(409, "A newer version was submitted. Reload the design before reviewing it.");
        }
        await tx.approval.create({ data: { versionId: version.id, reviewerId, decision, comment: comment ?? null } });
        await tx.auditLog.create({
          data: {
            organizationId: design.organizationId,
            userId: reviewerId,
            action: "design.reviewed",
            entityType: "design",
            entityId: id,
            details: { decision, version: version.number },
          },
        });
      });
    },
  };
}
