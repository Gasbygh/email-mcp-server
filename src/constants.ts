// Maximum characters in a single tool response
export const CHARACTER_LIMIT = 25_000;

// Default pagination
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

// IMAP connection timeout (ms)
export const IMAP_TIMEOUT = 30_000;

// SMTP connection timeout (ms)
export const SMTP_TIMEOUT = 30_000;

// Maximum attachment size to include inline (bytes) — 100 KB
export const MAX_INLINE_ATTACHMENT = 100_000;

// Envelope fields fetched for list operations (lightweight)
export const ENVELOPE_FIELDS = "FLAGS ENVELOPE UID RFC822.SIZE";

// Full fields for get-message (body + metadata)
export const FULL_FETCH_FIELDS = "FLAGS ENVELOPE UID RFC822.SIZE BODYSTRUCTURE BODY.PEEK[]";
