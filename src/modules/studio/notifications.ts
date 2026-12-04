import { readFile } from "node:fs/promises";
import path from "node:path";
import { allowedOrigins, type Config } from "../../config.js";
import type { Mailer, OlivedEmail } from "../enquiries/mailer.js";
import { logger } from "../../shared/logger.js";
import type { Db } from "./db.js";
import { emailLayout } from "./email-layout.js";

const STAFF = ["OLIVED_ADMIN", "OLIVED_REVIEWER"] as const;

type Note = { type: string; title: string; body?: string | null; designId: string };
type Recipient = { userId: string; link: string };

/** What the Studio needs to send emails; without it, only the in-Studio notifications are written. */
export type MailContext = { mailer?: Mailer; config?: Config };

/** Studio page of a design for the person who opens it: the admin detail, the review queue or the editor. */
const staffLink = (role: string, designId: string) => (role === "OLIVED_ADMIN" ? `/studio/admin/designs/${designId}` : "/studio/review");
/** Decisions and replies open on the last step, where the decision and the conversation are. */
const clientLink = (designId: string) => `/studio/designs/${designId}?step=review#messages`;

const siteOf = (config: Config) => allowedOrigins(config)[0] ?? "";

/** Everyone at OLIVED who reviews designs, except the person who acted. */
async function staff(db: Db, designId: string, except?: string): Promise<Recipient[]> {
  const members = await db.membership.findMany({ where: { role: { in: [...STAFF] } }, select: { userId: true, role: true } });
  const seen = new Map<string, Recipient>();
  for (const m of members) {
    if (m.userId === except) continue;
    // An admin who is also a reviewer gets the admin page.
    if (!seen.has(m.userId) || m.role === "OLIVED_ADMIN") seen.set(m.userId, { userId: m.userId, link: staffLink(m.role, designId) });
  }
  return [...seen.values()];
}

/** Everyone in the client's company, except the person who acted, with their name and email for the mail. */
async function clientPeople(db: Db, organizationId: string, except?: string) {
  const members = await db.membership.findMany({
    where: { organizationId, userId: except ? { not: except } : undefined },
    select: { user: { select: { id: true, name: true, email: true } } },
  });
  const seen = new Map(members.map((m) => [m.user.id, m.user]));
  return [...seen.values()];
}

async function write(db: Db, recipients: Recipient[], note: Note) {
  if (!recipients.length) return;
  await db.notification.createMany({
    data: recipients.map((r) => ({ userId: r.userId, link: r.link, type: note.type, title: note.title.slice(0, 200), body: note.body ?? null, designId: note.designId })),
  });
}

/** Notifications must never break the action that caused them: failures are logged. */
async function safely(what: string, run: () => Promise<void>) {
  try {
    await run();
  } catch (error) {
    logger.error(`[studio] Could not ${what}:`, error);
  }
}

/** Sends one email per person, each to their own address; one failure does not stop the others. */
async function mailEach(mail: MailContext, people: { name: string; email: string }[], build: (person: { name: string; email: string }) => OlivedEmail) {
  if (!mail.mailer?.send) return;
  for (const person of people) {
    await safely(`email ${person.email}`, async () => {
      await mail.mailer!.send!({ ...build(person), to: person.email });
    });
  }
}

const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;
const short = (text: string, max = 600) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The email to the OLIVED inbox when a client sends a design for review. */
export function designSubmittedEmail(design: {
  id: string; name: string;
  organization: { name: string };
  createdBy: { name: string; email: string };
  market: { name: string; code: string };
  template: { name: string; widthMm: unknown; heightMm: unknown; variant: { name: string; product: { name: string } } };
  versions: { number: number; content: unknown }[];
}, submittedBy: { name: string; email: string; username?: string | null }, siteUrl: string, pictures: SubmittedPictures = {}): OlivedEmail {
  const version = design.versions[0];
  const fields = ((version?.content as { fields?: Record<string, string> } | undefined)?.fields) ?? {};
  const link = `${siteUrl}/studio/admin/designs/${design.id}`;
  const rows: [string, string][] = ([
    ["Design", design.name],
    ["Company", design.organization.name],
    ["Sent by", `${submittedBy.name}${submittedBy.username ? ` (@${submittedBy.username})` : ""} <${submittedBy.email}>`],
    ["Created by", `${design.createdBy.name} <${design.createdBy.email}>`],
    ["Product", design.template.variant.product.name],
    ["Bottle", design.template.variant.name],
    ["Packaging", design.template.name],
    ["Label size", Number(design.template.widthMm) ? `${Number(design.template.widthMm)} × ${Number(design.template.heightMm)} mm` : ""],
    ["Market", `${design.market.name} (${design.market.code})`],
    ["Sold at", fields.saleLocation ?? ""],
    ["Sales channel", fields.salesChannel ?? ""],
    ["Barcode", fields.barcode && !/\[/.test(fields.barcode) ? fields.barcode : ""],
    ["Version", version ? String(version.number) : ""],
  ] as [string, string][]).filter(([, value]) => value);
  const subject = `New design to review: ${design.name} · ${design.organization.name} · ${design.market.name}`;
  const text = [
    "A client sent a packaging design for review in OLIVED Studio.",
    "",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    "",
    `The market check runs now; open the design to see the result and to approve it or ask for changes:`,
    link,
  ].join("\n");
  const html = emailLayout({
    preheader: `${design.organization.name} sent ${design.name} for ${design.market.name}.`,
    eyebrow: "New design to review",
    title: design.name,
    person: {
      name: submittedBy.name,
      detail: [submittedBy.username ? `@${submittedBy.username}` : "", design.organization.name].filter(Boolean).join(" · "),
      picture: pictures.avatar ? `cid:${pictures.avatar.cid}` : undefined,
    },
    intro: `${design.organization.name} sent this design for ${design.market.name}. The market check runs now.`,
    image: pictures.label ? { src: `cid:${pictures.label.cid}`, alt: `Flat label of ${design.name}`, caption: `Flat label, version ${version?.number ?? ""}: left side, front, right side` } : undefined,
    rows,
    button: { label: "Open the design", url: link },
    note: "Open it to see the check result, then approve it or ask for changes.",
    footer: `Reply to this email to write to ${submittedBy.name} directly.`,
  });
  const attachments = [pictures.avatar, pictures.label].filter((a): a is NonNullable<typeof a> => Boolean(a));
  return { subject, text, html, replyTo: { name: submittedBy.name, address: submittedBy.email }, ...(attachments.length ? { attachments } : {}) };
}

type Picture = { filename: string; content: Buffer; contentType: string; cid: string };
type SubmittedPictures = { avatar?: Picture; label?: Picture };

/** Where the flat label picture of a version is kept (sent by the page when the design is submitted). */
export const previewPath = (config: Config, versionId: string) =>
  path.join(path.resolve(config.STUDIO_FILES_DIR), "previews", `${path.basename(versionId)}.jpg`);

/** The sender's profile picture and the flat label, read from disk; either may be missing. */
async function submittedPictures(db: Db, config: Config, userId: string, versionId: string | undefined): Promise<SubmittedPictures & { username: string | null }> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { username: true, avatarKey: true, avatarType: true } });
  const read = (file: string) => readFile(file).catch(() => null);
  const avatarFile = user?.avatarKey ? await read(path.join(path.resolve(config.STUDIO_FILES_DIR), "avatars", path.basename(user.avatarKey))) : null;
  const labelFile = versionId ? await read(previewPath(config, versionId)) : null;
  return {
    username: user?.username ?? null,
    avatar: avatarFile && user?.avatarType
      ? { filename: `sender.${user.avatarType.split("/")[1]}`, content: avatarFile, contentType: user.avatarType, cid: "sender-picture@olived" }
      : undefined,
    label: labelFile ? { filename: "flat-label.jpg", content: labelFile, contentType: "image/jpeg", cid: "flat-label@olived" } : undefined,
  };
}

/** The email to each person of the client's company when OLIVED approves a design or asks for changes. */
export function decisionEmail(
  person: { name: string },
  design: { id: string; name: string; market: { name: string } },
  decision: "APPROVED" | "CHANGES_REQUESTED",
  comment: string | undefined,
  siteUrl: string,
): OlivedEmail {
  const approved = decision === "APPROVED";
  const link = `${siteUrl}${clientLink(design.id)}`;
  const subject = approved ? `Approved for printing: ${design.name}` : `Changes requested: ${design.name}`;
  const intro = approved
    ? `Good news, ${firstName(person.name)}: the OLIVED team approved ${design.name} for ${design.market.name}. It is ready for printing.`
    : `${firstName(person.name)}, the OLIVED team reviewed ${design.name} for ${design.market.name} and asks for a few changes before it can be printed.`;
  const text = [
    intro,
    "",
    ...(comment ? ["Comment from the OLIVED team:", comment, ""] : []),
    approved ? "Open the design to see the approved version:" : "Open the design, make the changes and send it again:",
    link,
  ].join("\n");
  const html = emailLayout({
    tone: approved ? "approved" : "changes",
    preheader: comment ? short(comment, 120) : intro,
    eyebrow: approved ? "Design approved" : "Changes requested",
    title: design.name,
    intro,
    quote: comment ? { label: "Comment from the OLIVED team", text: short(comment, 2000) } : undefined,
    button: { label: approved ? "See the approved design" : "Make the changes", url: link },
    note: approved ? undefined : "Once you have made them, send the design again: the team is told at once.",
    footer: "You get this email because you are part of this company in OLIVED Studio.",
  });
  return { subject, text, html };
}

/** The email about a new message on a design: to the client's people, or to the OLIVED inbox. */
export function messageEmail(
  design: { id: string; name: string; organization: { name: string } },
  author: { name: string },
  body: string,
  link: string,
  to: "client" | "olived",
): OlivedEmail {
  const subject = to === "client" ? `OLIVED replied about ${design.name}` : `New message about ${design.name} · ${design.organization.name}`;
  const intro = to === "client"
    ? `${author.name} from the OLIVED team wrote about ${design.name}.`
    : `${author.name} (${design.organization.name}) wrote about ${design.name}.`;
  const text = [intro, "", body, "", "Open the conversation to answer:", link].join("\n");
  const html = emailLayout({
    tone: "message",
    preheader: short(body, 120),
    eyebrow: to === "client" ? "New reply from OLIVED" : "New message from a client",
    title: design.name,
    intro,
    quote: { text: short(body, 4000), author: author.name },
    button: { label: "Open the conversation", url: link },
    footer: to === "client" ? "Answer in OLIVED Studio, so the whole team sees it." : undefined,
  });
  return { subject, text, html };
}

/** What happens when a client sends a design: the OLIVED team is told in the Studio and by email. */
export async function onDesignSubmitted(db: Db, mailer: Mailer | undefined, config: Config, designId: string, by: { id: string; name: string; email: string }) {
  const design = await db.design.findUnique({
    where: { id: designId },
    include: {
      organization: { select: { name: true } }, createdBy: { select: { name: true, email: true } }, market: { select: { name: true, code: true } },
      template: { include: { variant: { include: { product: true } } } },
      versions: { orderBy: { number: "desc" }, take: 1, select: { id: true, number: true, content: true } },
    },
  });
  if (!design) return;
  await safely("notify the OLIVED team of a new design", async () => {
    await write(db, await staff(db, designId, by.id), {
      type: "design.submitted", designId,
      title: `New design to review: ${design.name}`,
      body: `${design.organization.name} · ${design.market.name} · sent by ${by.name}`,
    });
  });
  if (mailer?.send) {
    await safely("email the new design", async () => {
      const { username, ...pictures } = await submittedPictures(db, config, by.id, design.versions[0]?.id);
      const sent = await mailer.send!(designSubmittedEmail(design, { ...by, username }, siteOf(config), pictures));
      if (sent) logger.info(`[studio] Design ${designId} emailed to ${config.MAIL_TO}`);
    });
  }
}

/** What happens after a decision: the client's company is told in the Studio and by email, with the team's message. */
export async function onDecision(
  db: Db, designId: string, decision: "APPROVED" | "CHANGES_REQUESTED", comment: string | undefined, by: string, mail: MailContext = {},
) {
  const design = await db.design
    .findUnique({ where: { id: designId }, select: { id: true, name: true, organizationId: true, market: { select: { name: true } } } })
    .catch(() => null);
  if (!design) return;
  const people = await clientPeople(db, design.organizationId, by).catch(() => []);
  await safely("notify the client of a decision", async () => {
    await write(db, people.map((p) => ({ userId: p.id, link: clientLink(designId) })), {
      type: decision === "APPROVED" ? "design.approved" : "design.changes", designId,
      title: decision === "APPROVED" ? `Approved: ${design.name}` : `Changes requested: ${design.name}`,
      body: comment || (decision === "APPROVED" ? "The OLIVED team approved your design for printing." : "The OLIVED team asked for changes."),
    });
  });
  if (mail.config) {
    const site = siteOf(mail.config);
    await mailEach(mail, people, (person) => decisionEmail(person, design, decision, comment, site));
  }
}

/** A new message on a design: the other side of the conversation is told, in the Studio and by email. */
export async function onMessage(db: Db, designId: string, author: { id: string; name: string; email?: string }, fromStaff: boolean, body: string, mail: MailContext = {}) {
  const design = await db.design
    .findUnique({ where: { id: designId }, select: { id: true, name: true, organizationId: true, organization: { select: { name: true } } } })
    .catch(() => null);
  if (!design) return;
  const people = fromStaff ? await clientPeople(db, design.organizationId, author.id).catch(() => []) : [];
  await safely("notify a new message", async () => {
    const recipients = fromStaff ? people.map((p) => ({ userId: p.id, link: clientLink(designId) })) : await staff(db, designId, author.id);
    await write(db, recipients, {
      type: "design.message", designId,
      title: fromStaff ? `OLIVED replied about ${design.name}` : `New message about ${design.name}`,
      body: `${author.name}: ${body.length > 240 ? `${body.slice(0, 237)}…` : body}`,
    });
  });
  if (!mail.config || !mail.mailer?.send) return;
  const site = siteOf(mail.config);
  if (fromStaff) {
    await mailEach(mail, people, () => messageEmail(design, author, body, `${site}${clientLink(designId)}`, "client"));
  } else {
    // One email to the OLIVED inbox, like a new design.
    await safely("email a client message", async () => {
      const email = messageEmail(design, author, body, `${site}${staffLink("OLIVED_ADMIN", designId)}`, "olived");
      await mail.mailer!.send!(author.email ? { ...email, replyTo: { name: author.name, address: author.email } } : email);
    });
  }
}

/** The market check sent a submitted design back: the client's company is told in the Studio. */
export async function onCheckFailed(db: Db, designId: string, problems: number) {
  const design = await db.design
    .findUnique({ where: { id: designId }, select: { id: true, name: true, organizationId: true } })
    .catch(() => null);
  if (!design) return;
  const people = await clientPeople(db, design.organizationId).catch(() => []);
  await safely("notify the client of a failed market check", async () => {
    await write(db, people.map((p) => ({ userId: p.id, link: `/studio/designs/${designId}?step=review` })), {
      type: "design.check_failed", designId,
      title: `Changes needed: ${design.name}`,
      body: `The market check found ${problems} problem${problems === 1 ? "" : "s"}. Open the design to see what to fix, then send it again.`,
    });
  });
}
