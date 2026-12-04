import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { Enquiry } from "./enquiry-schema.js";
import type { Db } from "../studio/db.js";
import { logger } from "../../shared/logger.js";

export interface StoredEnquiry extends Omit<Enquiry, "website"> {
  id: string;
  receivedAt: string;
  ip?: string;
}

export interface EnquiryStore {
  save(enquiry: StoredEnquiry): Promise<void>;
  /** Records that the email to the OLIVED inbox went out. Optional: the file store has no place for it. */
  markMailed?(id: string): Promise<void>;
}

/** Appends one JSON object per line. Simple, durable, and easy to import into a CRM later. */
export function createFileStore(dataDir: string): EnquiryStore {
  const file = path.resolve(dataDir, "enquiries.jsonl");
  let ready: Promise<unknown> | undefined;

  return {
    async save(enquiry) {
      ready ??= mkdir(path.dirname(file), { recursive: true });
      await ready;
      await appendFile(file, JSON.stringify(enquiry) + "\n", "utf8");
    },
  };
}

/**
 * Keeps enquiries in the database, where OLIVED admins read them in the Studio and where they survive
 * a redeploy. If the database cannot be reached, the enquiry goes to the file instead, so it is never lost.
 */
export function createDbStore(db: Db, fallback: EnquiryStore): EnquiryStore {
  const inFile = new Set<string>();
  return {
    async save(enquiry) {
      try {
        await db.enquiry.create({
          data: {
            id: enquiry.id,
            source: enquiry.source,
            fullName: enquiry.fullName,
            company: enquiry.company,
            email: enquiry.email,
            phone: enquiry.phone,
            country: enquiry.country,
            interests: enquiry.interests,
            volume: enquiry.volume,
            oilCategory: enquiry.oilCategory,
            organicPreference: enquiry.organicPreference,
            format: enquiry.format,
            targetSpec: enquiry.targetSpec,
            message: enquiry.message,
            ip: enquiry.ip ?? null,
            receivedAt: new Date(enquiry.receivedAt),
          },
        });
      } catch (error) {
        logger.error(`[enquiries] Database unavailable, ${enquiry.id} saved to the file instead:`, error);
        await fallback.save(enquiry);
        inFile.add(enquiry.id);
      }
    },
    async markMailed(id) {
      if (inFile.delete(id)) return;
      await db.enquiry.update({ where: { id }, data: { mailed: true } }).catch((error) => {
        logger.error(`[enquiries] Could not mark ${id} as emailed:`, error);
      });
    },
  };
}
