/**
 * IMAP service — thin wrapper around imapflow.
 *
 * Design notes:
 * - A fresh ImapFlow client is created per operation (stateless).  This avoids
 *   keeping an idle connection open between tool calls and makes the server
 *   work correctly when hosted as a stateless HTTP endpoint.
 * - All methods open the client, run the operation, and always close/logout.
 */

import { ImapFlow, type FetchMessageObject } from "imapflow";
import { simpleParser } from "mailparser";
import type {
  AttachmentInfo,
  EmailAddress,
  ImapConfig,
  MailboxInfo,
  MessageDetail,
  MessageSummary,
  PaginatedMessages,
} from "../types.js";
import { CHARACTER_LIMIT, DEFAULT_LIMIT } from "../constants.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeClient(cfg: ImapConfig): ImapFlow {
  return new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: { user: cfg.user, pass: cfg.password },
    logger: false, // silence imapflow internal logs
    tls: { rejectUnauthorized: cfg.secure },
  });
}

function envAddresses(
  raw: Array<{ name?: string | null; address?: string | null }> | null | undefined
): EmailAddress[] {
  if (!raw) return [];
  return raw
    .filter((a) => !!a.address)
    .map((a) => ({ name: a.name ?? undefined, address: a.address! }));
}

function flagsFromSet(flagSet: Set<string>): string[] {
  return Array.from(flagSet);
}

function toMessageSummary(msg: FetchMessageObject): MessageSummary {
  const env = msg.envelope;
  return {
    uid: msg.uid,
    subject: env?.subject ?? "(no subject)",
    from: envAddresses(env?.from),
    to: envAddresses(env?.to),
    cc: envAddresses(env?.cc),
    date: env?.date?.toISOString() ?? "",
    size: msg.size ?? 0,
    flags: flagsFromSet(msg.flags ?? new Set()),
    hasAttachments: false, // updated in detail fetch
    messageId: env?.messageId ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** List all mailboxes/folders available on the server. */
export async function listMailboxes(cfg: ImapConfig): Promise<MailboxInfo[]> {
  const client = makeClient(cfg);
  await client.connect();
  try {
    const list = await client.list();
    const statuses = await Promise.allSettled(
      list.map((mb) =>
        client.status(mb.path, { messages: true, unseen: true }).catch(() => null)
      )
    );

    return list.map((mb, i) => {
      const stat =
        statuses[i].status === "fulfilled" ? statuses[i].value : null;
      return {
        path: mb.path,
        name: mb.name,
        delimiter: mb.delimiter ?? "/",
        flags: Array.from(mb.flags ?? []),
        specialUse: mb.specialUse ?? undefined,
        exists: stat?.messages ?? 0,
        unseen: stat?.unseen ?? 0,
      };
    });
  } finally {
    await client.logout();
  }
}

/** List messages in a mailbox with pagination. */
export async function listMessages(
  cfg: ImapConfig,
  mailbox: string,
  limit: number = DEFAULT_LIMIT,
  offset: number = 0
): Promise<PaginatedMessages> {
  const client = makeClient(cfg);
  await client.connect();
  try {
    const lock = await client.getMailboxLock(mailbox);
    try {
      const total = client.mailbox?.exists ?? 0;

      if (total === 0) {
        return { total: 0, count: 0, offset, messages: [], has_more: false };
      }

      // Most-recent-first: sequence numbers count from 1 (oldest) to total (newest).
      const start = Math.max(1, total - offset - limit + 1);
      const end = Math.max(1, total - offset);

      if (start > end) {
        return { total, count: 0, offset, messages: [], has_more: false };
      }

      const messages: MessageSummary[] = [];

      for await (const msg of client.fetch(`${start}:${end}`, {
        uid: true,
        flags: true,
        envelope: true,
        size: true,
      })) {
        messages.push(toMessageSummary(msg));
      }

      // Return in newest-first order
      messages.reverse();

      const has_more = offset + messages.length < total;

      const result: PaginatedMessages = {
        total,
        count: messages.length,
        offset,
        messages,
        has_more,
        ...(has_more ? { next_offset: offset + messages.length } : {}),
      };

      // Truncate if response text would exceed CHARACTER_LIMIT
      const serialised = JSON.stringify(result);
      if (serialised.length > CHARACTER_LIMIT) {
        const keep = Math.floor((messages.length * CHARACTER_LIMIT) / serialised.length);
        result.messages = messages.slice(0, Math.max(1, keep));
        result.count = result.messages.length;
        result.truncated = true;
        result.truncation_message = `Response truncated to ${result.count} messages. Use 'offset' to page through results.`;
      }

      return result;
    } finally {
      lock.release();
    }
  } finally {
    await client.logout();
  }
}

/** Fetch full details of a single message by UID. */
export async function getMessage(
  cfg: ImapConfig,
  mailbox: string,
  uid: number
): Promise<MessageDetail> {
  const client = makeClient(cfg);
  await client.connect();
  try {
    const lock = await client.getMailboxLock(mailbox);
    try {
      let rawMessage: Buffer | null = null;
      let summary: MessageSummary | null = null;

      for await (const msg of client.fetch(
        { uid },
        { uid: true, flags: true, envelope: true, size: true, source: true },
        { uid: true }
      )) {
        summary = toMessageSummary(msg);
        if (msg.source) {
          rawMessage = msg.source;
        }
      }

      if (!summary || !rawMessage) {
        throw new Error(`Message with UID ${uid} not found in ${mailbox}`);
      }

      const parsed = await simpleParser(rawMessage);

      const attachments: AttachmentInfo[] = (parsed.attachments ?? []).map(
        (att, i) => ({
          filename: att.filename ?? `attachment-${i + 1}`,
          contentType: att.contentType,
          size: att.size,
          partId: String(i + 1),
        })
      );

      // Truncate body if needed
      let bodyText = parsed.text ?? undefined;
      let bodyHtml = parsed.html || undefined;

      if (bodyText && bodyText.length > CHARACTER_LIMIT) {
        bodyText =
          bodyText.slice(0, CHARACTER_LIMIT) +
          "\n\n[... body truncated — use email_get_message with a narrower date range to see more]";
      }
      if (bodyHtml && bodyHtml.length > CHARACTER_LIMIT) {
        bodyHtml = undefined; // drop HTML, text is enough
      }

      return {
        ...summary,
        hasAttachments: attachments.length > 0,
        bodyText,
        bodyHtml,
        attachments,
        replyTo: parsed.replyTo
          ? parsed.replyTo.value.map((a) => ({
              name: a.name ?? undefined,
              address: a.address ?? "",
            }))
          : undefined,
        inReplyTo: parsed.inReplyTo ?? undefined,
        references: parsed.references
          ? Array.isArray(parsed.references)
            ? parsed.references
            : [parsed.references]
          : undefined,
      };
    } finally {
      lock.release();
    }
  } finally {
    await client.logout();
  }
}

export type SearchCriteria = {
  subject?: string;
  from?: string;
  to?: string;
  body?: string;
  since?: string; // ISO date string
  before?: string;
  seen?: boolean;
  flagged?: boolean;
  hasAttachment?: boolean;
};

/** Search messages in a mailbox and return summaries (paginated). */
export async function searchMessages(
  cfg: ImapConfig,
  mailbox: string,
  criteria: SearchCriteria,
  limit: number = DEFAULT_LIMIT,
  offset: number = 0
): Promise<PaginatedMessages> {
  const client = makeClient(cfg);
  await client.connect();
  try {
    const lock = await client.getMailboxLock(mailbox);
    try {
      // Build imapflow search query
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const query: Record<string, any> = {};

      if (criteria.subject) query.subject = criteria.subject;
      if (criteria.from) query.from = criteria.from;
      if (criteria.to) query.to = criteria.to;
      if (criteria.body) query.body = criteria.body;
      if (criteria.since) query.since = new Date(criteria.since);
      if (criteria.before) query.before = new Date(criteria.before);
      if (criteria.seen === true) query.seen = true;
      if (criteria.seen === false) query.unseen = true;
      if (criteria.flagged === true) query.flagged = true;
      if (criteria.flagged === false) query.unflagged = true;

      // imapflow returns UIDs sorted ascending
      const uids = await client.search(query, { uid: true });

      if (!uids || uids.length === 0) {
        return { total: 0, count: 0, offset, messages: [], has_more: false };
      }

      // Reverse for newest-first (highest UIDs last)
      const allUids = [...uids].reverse();
      const total = allUids.length;
      const pageUids = allUids.slice(offset, offset + limit);

      if (pageUids.length === 0) {
        return { total, count: 0, offset, messages: [], has_more: false };
      }

      const uidRange = pageUids.join(",");
      const messages: MessageSummary[] = [];

      for await (const msg of client.fetch(uidRange, {
        uid: true,
        flags: true,
        envelope: true,
        size: true,
      }, { uid: true })) {
        messages.push(toMessageSummary(msg));
      }

      // Re-sort to match pageUids ordering
      const uidOrder = new Map(pageUids.map((u, i) => [u, i]));
      messages.sort((a, b) => (uidOrder.get(a.uid) ?? 0) - (uidOrder.get(b.uid) ?? 0));

      const has_more = offset + messages.length < total;
      return {
        total,
        count: messages.length,
        offset,
        messages,
        has_more,
        ...(has_more ? { next_offset: offset + messages.length } : {}),
      };
    } finally {
      lock.release();
    }
  } finally {
    await client.logout();
  }
}

/** Move a message to another mailbox. */
export async function moveMessage(
  cfg: ImapConfig,
  mailbox: string,
  uid: number,
  destination: string
): Promise<void> {
  const client = makeClient(cfg);
  await client.connect();
  try {
    const lock = await client.getMailboxLock(mailbox);
    try {
      await client.messageMove({ uid }, destination, { uid: true });
    } finally {
      lock.release();
    }
  } finally {
    await client.logout();
  }
}

/** Copy a message to another mailbox. */
export async function copyMessage(
  cfg: ImapConfig,
  mailbox: string,
  uid: number,
  destination: string
): Promise<void> {
  const client = makeClient(cfg);
  await client.connect();
  try {
    const lock = await client.getMailboxLock(mailbox);
    try {
      await client.messageCopy({ uid }, destination, { uid: true });
    } finally {
      lock.release();
    }
  } finally {
    await client.logout();
  }
}

/** Delete a message (moves to Trash; if already in Trash, expunges). */
export async function deleteMessage(
  cfg: ImapConfig,
  mailbox: string,
  uid: number
): Promise<void> {
  const client = makeClient(cfg);
  await client.connect();
  try {
    const lock = await client.getMailboxLock(mailbox);
    try {
      await client.messageDelete({ uid }, { uid: true });
    } finally {
      lock.release();
    }
  } finally {
    await client.logout();
  }
}

export type FlagOperation = "add" | "remove";
export type MessageFlag = "\\Seen" | "\\Flagged" | "\\Answered" | "\\Draft" | "\\Deleted";

/** Add or remove standard IMAP flags on a message. */
export async function setMessageFlags(
  cfg: ImapConfig,
  mailbox: string,
  uid: number,
  flags: MessageFlag[],
  operation: FlagOperation
): Promise<void> {
  const client = makeClient(cfg);
  await client.connect();
  try {
    const lock = await client.getMailboxLock(mailbox);
    try {
      if (operation === "add") {
        await client.messageFlagsAdd({ uid }, flags, { uid: true });
      } else {
        await client.messageFlagsRemove({ uid }, flags, { uid: true });
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout();
  }
}

/** Fetch raw source of a message (useful for forwarding). */
export async function getMessageRaw(
  cfg: ImapConfig,
  mailbox: string,
  uid: number
): Promise<Buffer> {
  const client = makeClient(cfg);
  await client.connect();
  try {
    const lock = await client.getMailboxLock(mailbox);
    try {
      let raw: Buffer | null = null;
      for await (const msg of client.fetch(
        { uid },
        { source: true },
        { uid: true }
      )) {
        if (msg.source) raw = msg.source;
      }
      if (!raw) throw new Error(`Message UID ${uid} not found in ${mailbox}`);
      return raw;
    } finally {
      lock.release();
    }
  } finally {
    await client.logout();
  }
}
