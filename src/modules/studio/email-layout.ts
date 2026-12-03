/**
 * The look shared by every OLIVED Studio email: a cream page, a white card with the olive header,
 * one clear button, and a quiet footer. Table layout and inline styles, so it holds up in Outlook,
 * Gmail and phone mail apps; every value put in is escaped here.
 */

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The colour of the band under the header: what kind of news this is, at a glance. */
export type EmailTone = "olive" | "approved" | "changes" | "message";
const TONES: Record<EmailTone, { band: string; ink: string; bg: string }> = {
  olive: { band: "#B08D57", ink: "#3F5F2F", bg: "#EEF2E2" },
  approved: { band: "#4E8A3E", ink: "#2F6B25", bg: "#E7F2DF" },
  changes: { band: "#C7772B", ink: "#9A5413", bg: "#FBEEDD" },
  message: { band: "#5B7FA6", ink: "#33557B", bg: "#E6EEF7" },
};

export type EmailParts = {
  /** The grey line mail apps show after the subject. */
  preheader: string;
  /** Small capitals above the title, e.g. "Design approved". */
  eyebrow: string;
  title: string;
  /** Plain text, escaped. */
  intro?: string;
  /** A highlighted block: a reviewer's comment, a message, a code. Plain text, escaped, line breaks kept. */
  quote?: { label?: string; text: string; author?: string };
  /** Label and value rows (already filtered). */
  rows?: [string, string][];
  /** Who acted: picture (a cid: or https: address), name, and a second line (username, company). */
  person?: { name: string; detail?: string; picture?: string };
  /** A picture under the intro, e.g. the flat label. */
  image?: { src: string; alt: string; caption?: string };
  /** Trusted HTML from this module's callers (e.g. the code box). */
  extraHtml?: string;
  button?: { label: string; url: string };
  /** Small print under the button. */
  note?: string;
  footer?: string;
  tone?: EmailTone;
};

const textWithBreaks = (s: string) => escapeHtml(s).replace(/\r?\n/g, "<br>");

export function emailLayout(p: EmailParts) {
  const tone = TONES[p.tone ?? "olive"];
  const rows = p.rows?.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px;font-size:14px;border-collapse:collapse">
${p.rows.map(([k, v]) => `<tr><td style="padding:9px 12px 9px 0;color:#7A7465;border-bottom:1px solid #EFE9DC;width:38%;vertical-align:top">${escapeHtml(k)}</td><td style="padding:9px 0;border-bottom:1px solid #EFE9DC;color:#243B2B;vertical-align:top">${escapeHtml(v)}</td></tr>`).join("\n")}
</table>`
    : "";
  const quote = p.quote
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px"><tr><td style="background:${tone.bg};border-left:4px solid ${tone.band};border-radius:10px;padding:14px 16px">
${p.quote.label ? `<p style="margin:0 0 6px;font-size:11px;letter-spacing:.08em;text-transform:uppercase;font-weight:bold;color:${tone.ink}">${escapeHtml(p.quote.label)}</p>` : ""}
<p style="margin:0;font-size:15px;line-height:1.55;color:#243B2B">${textWithBreaks(p.quote.text)}</p>
${p.quote.author ? `<p style="margin:8px 0 0;font-size:13px;color:#6E6A5A">— ${escapeHtml(p.quote.author)}</p>` : ""}
</td></tr></table>`
    : "";
  const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";
  const person = p.person
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px"><tr>
<td style="width:48px;vertical-align:middle">${p.person.picture
      ? `<img src="${escapeHtml(p.person.picture)}" width="48" height="48" alt="" style="display:block;width:48px;height:48px;border-radius:13px;border:1px solid #E2D8C3;background:#FFFFFF;object-fit:contain">`
      : `<div style="width:48px;height:48px;line-height:48px;border-radius:24px;background:#3F5F2F;color:#FFFFFF;text-align:center;font-size:16px;font-weight:bold">${escapeHtml(initials(p.person.name))}</div>`}</td>
<td style="padding-left:12px;vertical-align:middle"><p style="margin:0;font-size:15px;font-weight:bold;color:#243B2B">${escapeHtml(p.person.name)}</p>
${p.person.detail ? `<p style="margin:2px 0 0;font-size:13px;color:#7A7465">${escapeHtml(p.person.detail)}</p>` : ""}</td>
</tr></table>`
    : "";
  const image = p.image
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px"><tr><td style="padding:12px;border:1px solid #E2D8C3;border-radius:12px;background:#F8F4EA" align="center">
<img src="${escapeHtml(p.image.src)}" alt="${escapeHtml(p.image.alt)}" width="520" style="display:block;width:100%;max-width:520px;height:auto;border-radius:4px">
${p.image.caption ? `<p style="margin:8px 0 0;font-size:12px;color:#7A7465">${escapeHtml(p.image.caption)}</p>` : ""}
</td></tr></table>`
    : "";
  const button = p.button
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 6px"><tr><td style="border-radius:10px;background:#3F5F2F">
<a href="${escapeHtml(p.button.url)}" style="display:inline-block;padding:13px 22px;font-size:15px;font-weight:bold;color:#FFFFFF;text-decoration:none;border-radius:10px">${escapeHtml(p.button.label)} &rarr;</a>
</td></tr></table>`
    : "";

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(p.title)}</title></head>
<body style="margin:0;padding:0;background:#F6F1E5;font-family:Arial,Helvetica,sans-serif;color:#243B2B;-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#F6F1E5">${escapeHtml(p.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6F1E5;padding:28px 12px"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px">
<tr><td style="padding:0 4px 14px;font-family:Georgia,'Times New Roman',serif;font-size:22px;color:#3F5F2F">OLIVED <span style="font-family:Arial,Helvetica,sans-serif;font-size:12px;letter-spacing:.16em;text-transform:uppercase;color:#B08D57;font-weight:bold">Studio</span></td></tr>
<tr><td style="background:#FFFDF7;border:1px solid #E2D8C3;border-radius:16px;overflow:hidden">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><td style="height:6px;background:${tone.band};font-size:0;line-height:0">&nbsp;</td></tr>
<tr><td style="padding:28px 28px 26px">
<p style="margin:0 0 8px;font-size:11px;letter-spacing:.12em;text-transform:uppercase;font-weight:bold;color:${tone.ink}">${escapeHtml(p.eyebrow)}</p>
<h1 style="margin:0 0 12px;font-family:Georgia,'Times New Roman',serif;font-weight:normal;font-size:26px;line-height:1.25;color:#243B2B">${escapeHtml(p.title)}</h1>
${person}
${p.intro ? `<p style="margin:0 0 22px;font-size:15px;line-height:1.6;color:#4F5446">${textWithBreaks(p.intro)}</p>` : ""}
${image}${quote}${rows}${p.extraHtml ?? ""}${button}
${p.note ? `<p style="margin:14px 0 0;font-size:13px;line-height:1.5;color:#7A7465">${textWithBreaks(p.note)}</p>` : ""}
</td></tr></table>
</td></tr>
<tr><td style="padding:16px 8px 0;font-size:12px;line-height:1.6;color:#8A8475;text-align:center">
${p.footer ? `${textWithBreaks(p.footer)}<br>` : ""}OLIVED · Tunisian olive oil, from our groves to your shelf
</td></tr>
</table>
</td></tr></table>
</body></html>`;
}
