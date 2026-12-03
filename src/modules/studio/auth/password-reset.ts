import { randomInt } from "node:crypto";
import type { OlivedEmail } from "../../enquiries/mailer.js";
import { emailLayout } from "../email-layout.js";

/** How long an emailed code works, and how many wrong codes end it. */
export const RESET_CODE_MINUTES = 15;
export const RESET_MAX_ATTEMPTS = 5;

/** A six-digit code, from a cryptographic random source. */
export const newResetCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0");

/** The email that carries the code to the account's own address. */
export function resetCodeEmail(user: { name: string; email: string }, code: string, siteUrl: string): OlivedEmail {
  const link = `${siteUrl}/studio/forgot?email=${encodeURIComponent(user.email)}`;
  const subject = `Your OLIVED Studio code: ${code}`;
  const text = [
    `Hello ${user.name},`,
    "",
    `Your code to set a new OLIVED Studio password is: ${code}`,
    "",
    `It works for ${RESET_CODE_MINUTES} minutes. Enter it on the page where you asked for it:`,
    link,
    "",
    "If you did not ask for a new password, ignore this email: your password stays the same.",
  ].join("\n");
  // The code is six digits from newResetCode, so it can go into the HTML as it is.
  const codeBox = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px"><tr><td align="center">
<span style="display:inline-block;padding:16px 26px;border-radius:12px;background:#EEF2E2;border:1px solid #D9E2C6;font-family:'Courier New',monospace;font-size:34px;letter-spacing:12px;font-weight:bold;color:#3F5F2F">${code}</span>
</td></tr></table>`;
  const html = emailLayout({
    preheader: `Your code is ${code}. It works for ${RESET_CODE_MINUTES} minutes.`,
    eyebrow: "Password code",
    title: "Set a new password",
    intro: `Hello ${user.name}, here is your code to set a new OLIVED Studio password. It works for ${RESET_CODE_MINUTES} minutes.`,
    extraHtml: codeBox,
    button: { label: "Enter the code", url: link },
    note: "If you did not ask for a new password, ignore this email: your password stays the same.",
  });
  return { subject, text, html, to: user.email };
}
