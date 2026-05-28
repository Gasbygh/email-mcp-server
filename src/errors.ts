/**
 * Centralised error-to-string conversion.
 * Returns a human-readable, actionable message rather than exposing internals.
 */
export function formatError(error: unknown): string {
  if (error instanceof Error) {
    const msg = error.message;

    // Authentication failures
    if (/authenti|login|credentials|password|user.*not.*found/i.test(msg)) {
      return `Authentication failed: ${msg}. Check IMAP_USER and IMAP_PASSWORD environment variables.`;
    }

    // Connection / network
    if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|connect/i.test(msg)) {
      return `Connection error: ${msg}. Verify IMAP_HOST / SMTP_HOST and port settings.`;
    }

    // Mailbox not found
    if (/mailbox.*not.*exist|no such mailbox|NONEXISTENT/i.test(msg)) {
      return `Mailbox not found: ${msg}. Use email_list_mailboxes to get valid folder paths.`;
    }

    // UID not found
    if (/UID.*not.*found|message.*not.*found/i.test(msg)) {
      return `Message not found. The UID may no longer exist — use email_list_messages to refresh.`;
    }

    // TLS / certificate
    if (/certificate|TLS|SSL|SELF_SIGNED/i.test(msg)) {
      return `TLS error: ${msg}. Set IMAP_SECURE=false or fix server certificate.`;
    }

    return `Error: ${msg}`;
  }
  return `Unexpected error: ${String(error)}`;
}

/**
 * Wraps a tool handler; catches any thrown error and returns it as an MCP
 * tool error response so the agent can read the message.
 */
export function toolError(error: unknown): {
  isError: true;
  content: [{ type: "text"; text: string }];
} {
  return {
    isError: true,
    content: [{ type: "text", text: formatError(error) }],
  };
}
