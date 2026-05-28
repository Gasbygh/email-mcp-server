// ---------------------------------------------------------------------------
// Shared domain types
// ---------------------------------------------------------------------------

export interface EmailAddress {
  name?: string;
  address: string;
}

export interface AttachmentInfo {
  filename: string;
  contentType: string;
  size: number;
  partId: string;
}

export interface MessageSummary {
  uid: number;
  subject: string;
  from: EmailAddress[];
  to: EmailAddress[];
  cc: EmailAddress[];
  date: string;
  size: number;
  flags: string[];
  hasAttachments: boolean;
  messageId?: string;
}

export interface MessageDetail extends MessageSummary {
  bodyText?: string;
  bodyHtml?: string;
  attachments: AttachmentInfo[];
  replyTo?: EmailAddress[];
  inReplyTo?: string;
  references?: string[];
}

export interface MailboxInfo {
  path: string;
  name: string;
  delimiter: string;
  flags: string[];
  specialUse?: string;
  exists: number;
  unseen: number;
}

export interface PaginatedMessages {
  total: number;
  count: number;
  offset: number;
  messages: MessageSummary[];
  has_more: boolean;
  next_offset?: number;
  truncated?: boolean;
  truncation_message?: string;
}

export interface SendResult {
  messageId: string;
  accepted: string[];
  rejected: string[];
}

// ---------------------------------------------------------------------------
// IMAP / SMTP configuration — read from environment
// ---------------------------------------------------------------------------

export interface ImapConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
}

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
}

export function getImapConfig(): ImapConfig {
  const host = process.env.IMAP_HOST;
  const user = process.env.IMAP_USER;
  const password = process.env.IMAP_PASSWORD;

  if (!host || !user || !password) {
    throw new Error(
      "Missing required IMAP environment variables: IMAP_HOST, IMAP_USER, IMAP_PASSWORD"
    );
  }

  return {
    host,
    port: parseInt(process.env.IMAP_PORT ?? "993"),
    secure: (process.env.IMAP_SECURE ?? "true") !== "false",
    user,
    password,
  };
}

export function getSmtpConfig(): SmtpConfig {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER ?? process.env.IMAP_USER;
  const password = process.env.SMTP_PASSWORD ?? process.env.IMAP_PASSWORD;

  if (!host || !user || !password) {
    throw new Error(
      "Missing required SMTP environment variables: SMTP_HOST (SMTP_USER and SMTP_PASSWORD fall back to IMAP_USER/IMAP_PASSWORD)"
    );
  }

  return {
    host,
    port: parseInt(process.env.SMTP_PORT ?? "465"),
    secure: (process.env.SMTP_SECURE ?? "true") !== "false",
    user,
    password,
  };
}
