/**
 * SMTP service — thin wrapper around nodemailer.
 * A transporter is created per-call so the module stays stateless.
 */

import nodemailer, { type Transporter } from "nodemailer";
import { simpleParser, type AddressObject } from "mailparser";
import type { EmailAddress, SendResult, SmtpConfig } from "../types.js";

// ---------------------------------------------------------------------------
// mailparser address helper
// ---------------------------------------------------------------------------

/**
 * mailparser's `to`, `cc` etc. are typed as `AddressObject | AddressObject[]`.
 * This helper normalises both cases to a flat array of EmailAddress.
 */
function extractAddresses(
  field: AddressObject | AddressObject[] | undefined
): EmailAddress[] {
  if (!field) return [];
  const objects: AddressObject[] = Array.isArray(field) ? field : [field];
  return objects
    .flatMap((obj) => obj.value)
    .map((a) => ({ name: a.name ?? undefined, address: a.address ?? "" }));
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function makeTransporter(cfg: SmtpConfig): Transporter {
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: { user: cfg.user, pass: cfg.password },
    tls: { rejectUnauthorized: cfg.secure },
    connectionTimeout: 30_000,
  });
}

function addrString(addrs: EmailAddress[]): string {
  return addrs
    .map((a) => (a.name ? `"${a.name}" <${a.address}>` : a.address))
    .join(", ");
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface SendOptions {
  from: string;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string;
  inReplyTo?: string;
  references?: string[];
}

/** Send a new email message. */
export async function sendMessage(
  cfg: SmtpConfig,
  opts: SendOptions
): Promise<SendResult> {
  const transport = makeTransporter(cfg);
  try {
    const info = await transport.sendMail({
      from: opts.from,
      to: addrString(opts.to),
      cc: opts.cc && opts.cc.length > 0 ? addrString(opts.cc) : undefined,
      bcc: opts.bcc && opts.bcc.length > 0 ? addrString(opts.bcc) : undefined,
      subject: opts.subject,
      text: opts.text,
      html: opts.html,
      replyTo: opts.replyTo,
      inReplyTo: opts.inReplyTo,
      references: opts.references?.join(" "),
    });
    return {
      messageId: info.messageId ?? "",
      accepted: Array.isArray(info.accepted) ? info.accepted.map(String) : [],
      rejected: Array.isArray(info.rejected) ? info.rejected.map(String) : [],
    };
  } finally {
    transport.close();
  }
}

export interface ReplyOptions {
  from: string;
  to?: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  text?: string;
  html?: string;
  replyAll?: boolean;
}

/**
 * Build a reply to a raw RFC 822 message buffer and send it.
 * Correctly sets In-Reply-To and References headers.
 */
export async function replyToMessage(
  cfg: SmtpConfig,
  rawMessage: Buffer,
  opts: ReplyOptions
): Promise<SendResult> {
  const parsed = await simpleParser(rawMessage);

  const originalFrom = extractAddresses(parsed.from);
  const originalTo   = extractAddresses(parsed.to);
  const originalCc   = extractAddresses(parsed.cc);

  // Determine To recipients
  let replyTo: EmailAddress[];
  if (opts.to) {
    replyTo = opts.to;
  } else if (opts.replyAll) {
    replyTo = [...originalFrom, ...originalTo, ...originalCc].filter(
      (a) => a.address.toLowerCase() !== opts.from.toLowerCase()
    );
  } else {
    replyTo = originalFrom;
  }

  const subject = parsed.subject
    ? (parsed.subject.startsWith("Re:") || parsed.subject.startsWith("RE:")
        ? parsed.subject
        : `Re: ${parsed.subject}`)
    : "Re: (no subject)";

  const existingRefs: string[] = parsed.references
    ? Array.isArray(parsed.references)
      ? parsed.references
      : [parsed.references]
    : [];

  const inReplyTo = parsed.messageId ?? undefined;
  const references = inReplyTo ? [...existingRefs, inReplyTo] : existingRefs;

  return sendMessage(cfg, {
    from: opts.from,
    to: replyTo,
    cc: opts.cc,
    bcc: opts.bcc,
    subject,
    text: opts.text,
    html: opts.html,
    inReplyTo,
    references,
  });
}

export interface ForwardOptions {
  from: string;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  note?: string;
}

/**
 * Forward a raw RFC 822 message, optionally prepending a note.
 */
export async function forwardMessage(
  cfg: SmtpConfig,
  rawMessage: Buffer,
  opts: ForwardOptions
): Promise<SendResult> {
  const parsed = await simpleParser(rawMessage);

  const origFrom = (parsed.from?.value ?? [])
    .map((a) => (a.name ? `${a.name} <${a.address}>` : (a.address ?? "")))
    .join(", ");

  const origDate    = parsed.date?.toUTCString() ?? "unknown date";
  const origSubject = parsed.subject ?? "(no subject)";

  const divider = `\n\n---------- Forwarded Message ----------\nFrom: ${origFrom}\nDate: ${origDate}\nSubject: ${origSubject}\n\n`;
  const textBody = (opts.note ? opts.note + divider : divider) + (parsed.text ?? "");

  const htmlDivider = `<br><hr><br><b>Forwarded Message</b><br><b>From:</b> ${origFrom}<br><b>Date:</b> ${origDate}<br><b>Subject:</b> ${origSubject}<br><br>`;
  const htmlBody = parsed.html
    ? (opts.note ? `<p>${opts.note}</p>` + htmlDivider : htmlDivider) + parsed.html
    : undefined;

  const isFwd = origSubject.startsWith("Fwd:") || origSubject.startsWith("FWD:");
  const subject = isFwd ? origSubject : `Fwd: ${origSubject}`;

  return sendMessage(cfg, {
    from: opts.from,
    to: opts.to,
    cc: opts.cc,
    bcc: opts.bcc,
    subject,
    text: textBody,
    html: htmlBody,
  });
}
