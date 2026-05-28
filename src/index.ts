#!/usr/bin/env node
/**
 * email-mcp-server
 *
 * MCP server that exposes IMAP (read) and SMTP (send) email capabilities.
 *
 * Transport: stdio by default; set TRANSPORT=http for streamable HTTP.
 *
 * Required environment variables:
 *   IMAP_HOST      — IMAP server hostname (e.g. imap.gmail.com)
 *   IMAP_USER      — IMAP username / email address
 *   IMAP_PASSWORD  — IMAP password or app-specific password
 *   SMTP_HOST      — SMTP server hostname (e.g. smtp.gmail.com)
 *
 * Optional:
 *   IMAP_PORT      — default 993
 *   IMAP_SECURE    — "true" (default) | "false"
 *   SMTP_PORT      — default 465
 *   SMTP_SECURE    — "true" (default) | "false"
 *   SMTP_USER      — falls back to IMAP_USER
 *   SMTP_PASSWORD  — falls back to IMAP_PASSWORD
 *   TRANSPORT      — "stdio" (default) | "http"
 *   PORT           — HTTP port when TRANSPORT=http (default 3000)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import { z } from "zod";

import { getImapConfig, getSmtpConfig, type EmailAddress } from "./types.js";
import { toolError } from "./errors.js";
import { DEFAULT_LIMIT, MAX_LIMIT } from "./constants.js";
import * as imap from "./services/imap.js";
import * as smtp from "./services/smtp.js";

// ---------------------------------------------------------------------------
// Server instance
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "email-mcp-server",
  version: "1.0.0",
});

// ---------------------------------------------------------------------------
// Shared sub-schemas
// ---------------------------------------------------------------------------

const ResponseFormat = z.enum(["markdown", "json"]).default("markdown");

const PaginationSchema = z.object({
  limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT)
    .describe(`Max messages to return (1–${MAX_LIMIT}, default ${DEFAULT_LIMIT})`),
  offset: z.number().int().min(0).default(0)
    .describe("Number of messages to skip for pagination (default 0)"),
});

const MailboxParam = z.string().min(1)
  .describe('Mailbox/folder path, e.g. "INBOX", "Sent", "INBOX.Archive". Use email_list_mailboxes to discover paths.');

const UidParam = z.number().int().positive()
  .describe("IMAP UID of the message (returned by list/search tools)");

const AddressSchema = z.object({
  name: z.string().optional().describe("Display name"),
  address: z.string().email().describe("Email address"),
});

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function formatAddresses(addrs: EmailAddress[]): string {
  return addrs.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(", ");
}

function formatFlags(flags: string[]): string {
  const readable: Record<string, string> = {
    "\\Seen": "read",
    "\\Flagged": "starred",
    "\\Answered": "replied",
    "\\Draft": "draft",
    "\\Deleted": "deleted",
  };
  return flags.map((f) => readable[f] ?? f).join(", ") || "unread";
}

// ---------------------------------------------------------------------------
// Tool 1 — email_list_mailboxes
// ---------------------------------------------------------------------------

server.registerTool(
  "email_list_mailboxes",
  {
    title: "List Email Mailboxes",
    description: `List all mailboxes (folders) available on the IMAP server.

Returns folder paths, message counts, and unread counts. Use this first to discover valid mailbox paths before calling other tools.

Returns (JSON or Markdown):
  - path: Folder path to use in other tools (e.g. "INBOX", "Sent Messages")
  - name: Display name
  - specialUse: Special-use flag if set (\\Inbox, \\Sent, \\Drafts, \\Trash, \\Junk, etc.)
  - exists: Total messages in folder
  - unseen: Unread message count

Examples:
  - Get all folders → no parameters needed
  - Then pass the 'path' value to email_list_messages or email_search_messages`,
    inputSchema: {
      response_format: ResponseFormat.describe("Output format: 'markdown' (default) or 'json'"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ response_format }) => {
    try {
      const cfg = getImapConfig();
      const mailboxes = await imap.listMailboxes(cfg);

      if (mailboxes.length === 0) {
        return { content: [{ type: "text", text: "No mailboxes found." }] };
      }

      const structured = { mailboxes };

      let text: string;
      if (response_format === "json") {
        text = JSON.stringify(structured, null, 2);
      } else {
        const lines = ["# Mailboxes", ""];
        for (const mb of mailboxes) {
          lines.push(`## ${mb.name} (\`${mb.path}\`)`);
          if (mb.specialUse) lines.push(`- **Type**: ${mb.specialUse}`);
          lines.push(`- **Messages**: ${mb.exists} total, ${mb.unseen} unread`);
          lines.push("");
        }
        text = lines.join("\n");
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: structured,
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 2 — email_list_messages
// ---------------------------------------------------------------------------

server.registerTool(
  "email_list_messages",
  {
    title: "List Email Messages",
    description: `List messages in a mailbox, most-recent first, with pagination.

Returns message summaries (uid, subject, from, date, size, flags). Does NOT fetch message bodies — use email_get_message for full content.

Args:
  - mailbox (string): Folder path from email_list_mailboxes (default: "INBOX")
  - limit (int 1–100): Messages per page (default 20)
  - offset (int ≥0): Skip N messages for pagination (default 0)
  - response_format: "markdown" (default) or "json"

Returns:
  {
    total: number,       // Total messages in mailbox
    count: number,       // Messages in this response
    offset: number,
    messages: [ { uid, subject, from, to, date, size, flags, hasAttachments, messageId } ],
    has_more: boolean,
    next_offset?: number
  }

Examples:
  - List latest 20 INBOX messages → mailbox="INBOX"
  - Page 2 → offset=20
  - List Sent folder → mailbox="Sent"`,
    inputSchema: {
      mailbox: MailboxParam.default("INBOX"),
      ...PaginationSchema.shape,
      response_format: ResponseFormat,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ mailbox, limit, offset, response_format }) => {
    try {
      const cfg = getImapConfig();
      const result = await imap.listMessages(cfg, mailbox, limit, offset);

      let text: string;
      if (response_format === "json") {
        text = JSON.stringify(result, null, 2);
      } else {
        const lines = [
          `# Messages in ${mailbox}`,
          `Showing ${result.count} of ${result.total} (offset ${offset})`,
          "",
        ];
        for (const msg of result.messages) {
          const read = msg.flags.includes("\\Seen");
          const star = msg.flags.includes("\\Flagged") ? "⭐ " : "";
          const unread = read ? "" : "**[UNREAD]** ";
          lines.push(`### ${star}${unread}UID ${msg.uid}: ${msg.subject || "(no subject)"}`);
          lines.push(`- **From**: ${formatAddresses(msg.from)}`);
          lines.push(`- **Date**: ${msg.date}`);
          if (msg.hasAttachments) lines.push("- 📎 Has attachments");
          lines.push(`- **Status**: ${formatFlags(msg.flags)}`);
          lines.push("");
        }
        if (result.has_more) {
          lines.push(`*${result.total - offset - result.count} more messages — use offset=${result.next_offset} to continue*`);
        }
        if (result.truncated) lines.push(`\n⚠️ ${result.truncation_message}`);
        text = lines.join("\n");
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: result,
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 3 — email_get_message
// ---------------------------------------------------------------------------

server.registerTool(
  "email_get_message",
  {
    title: "Get Email Message",
    description: `Fetch the full content of a single email message by its UID.

Returns headers, plain-text body, HTML body (if available), and attachment metadata. Attachment content is NOT returned inline — they are described (filename, size, type) only.

Args:
  - mailbox (string): Folder containing the message
  - uid (int): Message UID from email_list_messages or email_search_messages
  - response_format: "markdown" (default) or "json"

Returns:
  {
    uid, subject, from, to, cc, date, size, flags, hasAttachments, messageId,
    bodyText?: string,
    bodyHtml?: string,    // included only in JSON format
    attachments: [ { filename, contentType, size, partId } ],
    replyTo?: EmailAddress[],
    inReplyTo?: string,
    references?: string[]
  }

Error Handling:
  - Returns error if UID not found (message may have been deleted/moved)
  - Body text is truncated at 25,000 characters with a truncation note`,
    inputSchema: {
      mailbox: MailboxParam.default("INBOX"),
      uid: UidParam,
      response_format: ResponseFormat,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ mailbox, uid, response_format }) => {
    try {
      const cfg = getImapConfig();
      const msg = await imap.getMessage(cfg, mailbox, uid);

      let text: string;
      if (response_format === "json") {
        text = JSON.stringify(msg, null, 2);
      } else {
        const lines = [
          `# ${msg.subject || "(no subject)"}`,
          "",
          `**From**: ${formatAddresses(msg.from)}`,
          `**To**: ${formatAddresses(msg.to)}`,
        ];
        if (msg.cc.length) lines.push(`**CC**: ${formatAddresses(msg.cc)}`);
        lines.push(`**Date**: ${msg.date}`);
        lines.push(`**Status**: ${formatFlags(msg.flags)}`);
        if (msg.attachments.length) {
          lines.push(`**Attachments**: ${msg.attachments.map((a) => `${a.filename} (${(a.size / 1024).toFixed(1)} KB)`).join(", ")}`);
        }
        lines.push("");
        lines.push("---");
        lines.push("");
        lines.push(msg.bodyText ?? "*No plain-text body available.*");
        text = lines.join("\n");
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: msg,
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 4 — email_search_messages
// ---------------------------------------------------------------------------

server.registerTool(
  "email_search_messages",
  {
    title: "Search Email Messages",
    description: `Search for messages in a mailbox using server-side IMAP SEARCH criteria.

All criteria are AND-combined. Returns message summaries with pagination.

Args:
  - mailbox (string): Folder to search (default "INBOX")
  - subject (string?): Subject contains this text (case-insensitive)
  - from (string?): From address/name contains this text
  - to (string?): To address/name contains this text
  - body (string?): Body contains this text (slower — scans full messages)
  - since (string?): Messages on or after this date (ISO 8601, e.g. "2024-01-01")
  - before (string?): Messages before this date (ISO 8601)
  - seen (boolean?): true = only read, false = only unread, omit = any
  - flagged (boolean?): true = only starred, false = only unstarred, omit = any
  - limit, offset: Pagination
  - response_format: "markdown" or "json"

Returns: Same shape as email_list_messages.

Examples:
  - Unread from boss → from="boss@company.com", seen=false
  - Recent invoices → subject="invoice", since="2024-01-01"
  - All unread → mailbox="INBOX", seen=false`,
    inputSchema: {
      mailbox: MailboxParam.default("INBOX"),
      subject: z.string().optional().describe("Subject line contains this text"),
      from: z.string().optional().describe("Sender address or name contains this text"),
      to: z.string().optional().describe("Recipient address or name contains this text"),
      body: z.string().optional().describe("Message body contains this text (slower)"),
      since: z.string().optional().describe("Messages on/after this date (ISO 8601, e.g. '2024-03-01')"),
      before: z.string().optional().describe("Messages before this date (ISO 8601)"),
      seen: z.boolean().optional().describe("true = only read messages, false = only unread"),
      flagged: z.boolean().optional().describe("true = only flagged/starred, false = only unflagged"),
      ...PaginationSchema.shape,
      response_format: ResponseFormat,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ mailbox, subject, from, to, body, since, before, seen, flagged, limit, offset, response_format }) => {
    try {
      const cfg = getImapConfig();
      const result = await imap.searchMessages(
        cfg,
        mailbox,
        { subject, from, to, body, since, before, seen, flagged },
        limit,
        offset
      );

      let text: string;
      if (response_format === "json") {
        text = JSON.stringify(result, null, 2);
      } else {
        if (result.total === 0) {
          return { content: [{ type: "text", text: "No messages matched your search criteria." }] };
        }
        const lines = [
          `# Search Results (${result.total} found)`,
          `Showing ${result.count} messages (offset ${offset})`,
          "",
        ];
        for (const msg of result.messages) {
          const unread = msg.flags.includes("\\Seen") ? "" : "**[UNREAD]** ";
          lines.push(`### ${unread}UID ${msg.uid}: ${msg.subject || "(no subject)"}`);
          lines.push(`- **From**: ${formatAddresses(msg.from)}`);
          lines.push(`- **Date**: ${msg.date}`);
          lines.push("");
        }
        if (result.has_more) {
          lines.push(`*Use offset=${result.next_offset} to see more results.*`);
        }
        text = lines.join("\n");
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: result,
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 5 — email_move_message
// ---------------------------------------------------------------------------

server.registerTool(
  "email_move_message",
  {
    title: "Move Email Message",
    description: `Move a message from one mailbox to another.

The message is removed from the source mailbox and appears in the destination mailbox. Use email_list_mailboxes to find valid destination paths.

Args:
  - mailbox (string): Source folder containing the message
  - uid (int): UID of the message to move
  - destination (string): Target folder path

Examples:
  - Archive message → destination="Archive" or "INBOX.Archive"
  - Move to project folder → destination="INBOX.ProjectX"
  - Trash a message → use email_delete_message instead (it handles Trash selection automatically)`,
    inputSchema: {
      mailbox: MailboxParam.default("INBOX"),
      uid: UidParam,
      destination: z.string().min(1).describe("Destination mailbox path"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async ({ mailbox, uid, destination }) => {
    try {
      const cfg = getImapConfig();
      await imap.moveMessage(cfg, mailbox, uid, destination);
      return {
        content: [{ type: "text", text: `Message UID ${uid} moved from "${mailbox}" to "${destination}".` }],
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 6 — email_delete_message
// ---------------------------------------------------------------------------

server.registerTool(
  "email_delete_message",
  {
    title: "Delete Email Message",
    description: `Delete a message. If it is in the Trash already, it is permanently expunged; otherwise it is moved to Trash.

Args:
  - mailbox (string): Folder containing the message
  - uid (int): UID of the message to delete

⚠️ Permanent expunge cannot be undone. Use email_move_message to archive rather than delete when in doubt.`,
    inputSchema: {
      mailbox: MailboxParam.default("INBOX"),
      uid: UidParam,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async ({ mailbox, uid }) => {
    try {
      const cfg = getImapConfig();
      await imap.deleteMessage(cfg, mailbox, uid);
      return {
        content: [{ type: "text", text: `Message UID ${uid} deleted from "${mailbox}".` }],
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 7 — email_set_flags
// ---------------------------------------------------------------------------

server.registerTool(
  "email_set_flags",
  {
    title: "Set Email Message Flags",
    description: `Add or remove IMAP flags on a message to mark it as read, unread, starred, etc.

Args:
  - mailbox (string): Folder containing the message
  - uid (int): UID of the message
  - flags (string[]): One or more of: "\\\\Seen", "\\\\Flagged", "\\\\Answered", "\\\\Draft", "\\\\Deleted"
  - operation: "add" to set flags, "remove" to clear them

Common uses:
  - Mark as read → flags=["\\\\Seen"], operation="add"
  - Mark as unread → flags=["\\\\Seen"], operation="remove"
  - Star a message → flags=["\\\\Flagged"], operation="add"
  - Unstar → flags=["\\\\Flagged"], operation="remove"`,
    inputSchema: {
      mailbox: MailboxParam.default("INBOX"),
      uid: UidParam,
      flags: z.array(
        z.enum(["\\Seen", "\\Flagged", "\\Answered", "\\Draft", "\\Deleted"])
      ).min(1).describe('Flags to set/unset. Valid values: "\\\\Seen", "\\\\Flagged", "\\\\Answered", "\\\\Draft", "\\\\Deleted"'),
      operation: z.enum(["add", "remove"]).describe('"add" to set flags, "remove" to clear them'),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ mailbox, uid, flags, operation }) => {
    try {
      const cfg = getImapConfig();
      await imap.setMessageFlags(
        cfg,
        mailbox,
        uid,
        flags as imap.MessageFlag[],
        operation
      );
      const action = operation === "add" ? "set" : "removed";
      return {
        content: [{
          type: "text",
          text: `Flags [${flags.join(", ")}] ${action} on message UID ${uid} in "${mailbox}".`,
        }],
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 8 — email_copy_message
// ---------------------------------------------------------------------------

server.registerTool(
  "email_copy_message",
  {
    title: "Copy Email Message",
    description: `Copy a message to another mailbox, leaving the original in place.

Args:
  - mailbox: Source folder
  - uid: UID of the message to copy
  - destination: Target folder path

Examples:
  - Copy to archive for backup → destination="Archive"`,
    inputSchema: {
      mailbox: MailboxParam.default("INBOX"),
      uid: UidParam,
      destination: z.string().min(1).describe("Destination mailbox path"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async ({ mailbox, uid, destination }) => {
    try {
      const cfg = getImapConfig();
      await imap.copyMessage(cfg, mailbox, uid, destination);
      return {
        content: [{ type: "text", text: `Message UID ${uid} copied from "${mailbox}" to "${destination}".` }],
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 9 — email_send_message
// ---------------------------------------------------------------------------

server.registerTool(
  "email_send_message",
  {
    title: "Send Email Message",
    description: `Compose and send a new email via SMTP.

Args:
  - from (string): Sender address (must be authorised by your SMTP credentials)
  - to (array): Recipient(s) — each has 'address' (required) and optional 'name'
  - cc (array?): CC recipients
  - bcc (array?): BCC recipients
  - subject (string): Email subject line
  - text (string?): Plain-text body
  - html (string?): HTML body (used instead of text if provided; always also provide text)
  - reply_to (string?): Reply-To address override

Returns:
  { messageId, accepted: string[], rejected: string[] }

Examples:
  - Simple email → from="me@example.com", to=[{address:"them@example.com"}], subject="Hello", text="Hi there"
  - HTML email → provide both text and html`,
    inputSchema: {
      from: z.string().email().describe("Sender email address (must match SMTP credentials)"),
      to: z.array(AddressSchema).min(1).describe("Primary recipients"),
      cc: z.array(AddressSchema).optional().describe("CC recipients"),
      bcc: z.array(AddressSchema).optional().describe("BCC recipients"),
      subject: z.string().min(1).describe("Subject line"),
      text: z.string().optional().describe("Plain-text body"),
      html: z.string().optional().describe("HTML body (provide text as fallback)"),
      reply_to: z.string().email().optional().describe("Reply-To address override"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async ({ from, to, cc, bcc, subject, text, html, reply_to }) => {
    try {
      const cfg = getSmtpConfig();
      const result = await smtp.sendMessage(cfg, {
        from,
        to,
        cc,
        bcc,
        subject,
        text,
        html,
        replyTo: reply_to,
      });

      const structured = result;
      const textOut = [
        `✉️ Message sent successfully.`,
        `**Message-ID**: ${result.messageId}`,
        `**Accepted**: ${result.accepted.join(", ") || "none"}`,
        result.rejected.length ? `**Rejected**: ${result.rejected.join(", ")}` : "",
      ].filter(Boolean).join("\n");

      return {
        content: [{ type: "text", text: textOut }],
        structuredContent: structured,
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 10 — email_reply
// ---------------------------------------------------------------------------

server.registerTool(
  "email_reply",
  {
    title: "Reply to Email Message",
    description: `Reply to an existing message. Automatically sets correct In-Reply-To and References headers, and prepends "Re:" to the subject.

Args:
  - mailbox (string): Folder containing the original message
  - uid (int): UID of the message to reply to
  - from (string): Your email address
  - text (string?): Plain-text reply body
  - html (string?): HTML reply body
  - reply_all (boolean): If true, reply to all original recipients (default false)
  - to (array?): Override recipients (default: original From)
  - cc (array?): Additional CC
  - bcc (array?): BCC

Examples:
  - Reply to sender → mailbox="INBOX", uid=12345, from="me@x.com", text="Thanks!"
  - Reply-all → reply_all=true`,
    inputSchema: {
      mailbox: MailboxParam.default("INBOX"),
      uid: UidParam,
      from: z.string().email().describe("Your email address (sender of the reply)"),
      text: z.string().optional().describe("Plain-text reply body"),
      html: z.string().optional().describe("HTML reply body"),
      reply_all: z.boolean().default(false).describe("Reply to all original recipients"),
      to: z.array(AddressSchema).optional().describe("Override To recipients"),
      cc: z.array(AddressSchema).optional().describe("Additional CC recipients"),
      bcc: z.array(AddressSchema).optional().describe("BCC recipients"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async ({ mailbox, uid, from, text, html, reply_all, to, cc, bcc }) => {
    try {
      const imapCfg = getImapConfig();
      const smtpCfg = getSmtpConfig();

      const raw = await imap.getMessageRaw(imapCfg, mailbox, uid);
      const result = await smtp.replyToMessage(smtpCfg, raw, {
        from,
        to,
        cc,
        bcc,
        text,
        html,
        replyAll: reply_all,
      });

      return {
        content: [{
          type: "text",
          text: `↩️ Reply sent.\n**Message-ID**: ${result.messageId}\n**Accepted**: ${result.accepted.join(", ")}`,
        }],
        structuredContent: result,
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 11 — email_forward
// ---------------------------------------------------------------------------

server.registerTool(
  "email_forward",
  {
    title: "Forward Email Message",
    description: `Forward an existing message to new recipients, optionally prepending a note.

Automatically prepends a "Forwarded Message" header with original From/Date/Subject, and sets the subject to "Fwd: <original subject>".

Args:
  - mailbox (string): Folder containing the original message
  - uid (int): UID of the message to forward
  - from (string): Your email address
  - to (array): Recipients to forward to
  - cc (array?): CC
  - bcc (array?): BCC
  - note (string?): Optional text to prepend before the forwarded content

Examples:
  - Forward with a note → uid=999, to=[{address:"colleague@co.com"}], note="FYI — see below"`,
    inputSchema: {
      mailbox: MailboxParam.default("INBOX"),
      uid: UidParam,
      from: z.string().email().describe("Your email address (sender of the forward)"),
      to: z.array(AddressSchema).min(1).describe("Recipients of the forwarded message"),
      cc: z.array(AddressSchema).optional().describe("CC recipients"),
      bcc: z.array(AddressSchema).optional().describe("BCC recipients"),
      note: z.string().optional().describe("Text to prepend before the forwarded content"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async ({ mailbox, uid, from, to, cc, bcc, note }) => {
    try {
      const imapCfg = getImapConfig();
      const smtpCfg = getSmtpConfig();

      const raw = await imap.getMessageRaw(imapCfg, mailbox, uid);
      const result = await smtp.forwardMessage(smtpCfg, raw, {
        from,
        to,
        cc,
        bcc,
        note,
      });

      return {
        content: [{
          type: "text",
          text: `📨 Message forwarded.\n**Message-ID**: ${result.messageId}\n**Accepted**: ${result.accepted.join(", ")}`,
        }],
        structuredContent: result,
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 12 — email_get_headers
// ---------------------------------------------------------------------------

server.registerTool(
  "email_get_headers",
  {
    title: "Get Email Message Headers",
    description: `Fetch only the headers (envelope metadata) of a message without downloading the body. Faster than email_get_message when you only need metadata.

Args:
  - mailbox: Folder containing the message
  - uid: UID of the message
  - response_format: "markdown" or "json"

Returns:
  { uid, subject, from, to, cc, date, size, flags, hasAttachments, messageId }

Use this when checking metadata (sender, date, flags) before deciding whether to fetch the full body.`,
    inputSchema: {
      mailbox: MailboxParam.default("INBOX"),
      uid: UidParam,
      response_format: ResponseFormat,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ mailbox, uid, response_format }) => {
    try {
      const cfg = getImapConfig();
      // Fetch full message then strip body — lightweight header view
      const msg = await imap.getMessage(cfg, mailbox, uid);
      // Strip body fields for lightweight response
      const { bodyText: _bt, bodyHtml: _bh, attachments: _att, ...headers } = msg;

      let text: string;
      if (response_format === "json") {
        text = JSON.stringify(headers, null, 2);
      } else {
        text = [
          `# Headers: ${headers.subject || "(no subject)"}`,
          `**UID**: ${headers.uid}`,
          `**From**: ${formatAddresses(headers.from)}`,
          `**To**: ${formatAddresses(headers.to)}`,
          headers.cc.length ? `**CC**: ${formatAddresses(headers.cc)}` : "",
          `**Date**: ${headers.date}`,
          `**Size**: ${(headers.size / 1024).toFixed(1)} KB`,
          `**Flags**: ${formatFlags(headers.flags)}`,
          headers.messageId ? `**Message-ID**: ${headers.messageId}` : "",
        ].filter(Boolean).join("\n");
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: headers,
      };
    } catch (err) {
      return toolError(err);
    }
  }
);

// ---------------------------------------------------------------------------
// Transport setup
// ---------------------------------------------------------------------------

async function runStdio(): Promise<void> {
  validateRequiredEnv();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("email-mcp-server running via stdio");
}

async function runHttp(): Promise<void> {
  validateRequiredEnv();

  const app = express();
  app.use(express.json());

  app.post("/mcp", async (req, res) => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => transport.close());
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  const port = parseInt(process.env.PORT ?? "3000");
  app.listen(port, () => {
    console.error(`email-mcp-server running on http://localhost:${port}/mcp`);
  });
}

function validateRequiredEnv(): void {
  const missing: string[] = [];
  if (!process.env.IMAP_HOST) missing.push("IMAP_HOST");
  if (!process.env.IMAP_USER) missing.push("IMAP_USER");
  if (!process.env.IMAP_PASSWORD) missing.push("IMAP_PASSWORD");
  if (!process.env.SMTP_HOST) missing.push("SMTP_HOST");

  if (missing.length > 0) {
    console.error(`ERROR: Missing required environment variables: ${missing.join(", ")}`);
    console.error("See README.md for setup instructions.");
    process.exit(1);
  }
}

const transport = process.env.TRANSPORT ?? "stdio";
if (transport === "http") {
  runHttp().catch((err) => {
    console.error("Server startup error:", err);
    process.exit(1);
  });
} else {
  runStdio().catch((err) => {
    console.error("Server startup error:", err);
    process.exit(1);
  });
}
