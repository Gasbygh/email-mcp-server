# email-mcp-server

MCP server exposing **IMAP (read/manage)** and **SMTP (send)** email tools for any standard mail server — Gmail, Outlook, Fastmail, iCloud, self-hosted, etc.

---

## Tools

| Tool | Description |
|------|-------------|
| `email_list_mailboxes` | List all folders (INBOX, Sent, Drafts, …) with message counts |
| `email_list_messages` | List messages most-recent-first with pagination |
| `email_get_message` | Fetch full message content (headers + body + attachment list) |
| `email_get_headers` | Fetch only metadata — faster when body not needed |
| `email_search_messages` | Server-side IMAP SEARCH by subject/from/date/seen/flagged/body |
| `email_set_flags` | Mark as read/unread, star/unstar, etc. |
| `email_move_message` | Move message to another folder |
| `email_copy_message` | Copy message to another folder |
| `email_delete_message` | Trash or expunge a message |
| `email_send_message` | Compose and send a new email |
| `email_reply` | Reply (or reply-all) to a message with correct threading headers |
| `email_forward` | Forward a message with an optional note |

---

## Setup

### 1 — Install & Build

```bash
cd email-mcp-server
npm install
npm run build
```

### 2 — Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `IMAP_HOST` | ✅ | — | IMAP server hostname (e.g. `imap.gmail.com`) |
| `IMAP_USER` | ✅ | — | IMAP username / email address |
| `IMAP_PASSWORD` | ✅ | — | IMAP password or app password |
| `SMTP_HOST` | ✅ | — | SMTP server hostname (e.g. `smtp.gmail.com`) |
| `IMAP_PORT` | | `993` | IMAP port |
| `IMAP_SECURE` | | `true` | `false` to disable TLS |
| `SMTP_PORT` | | `465` | SMTP port |
| `SMTP_SECURE` | | `true` | `false` to disable TLS |
| `SMTP_USER` | | `IMAP_USER` | SMTP username if different |
| `SMTP_PASSWORD` | | `IMAP_PASSWORD` | SMTP password if different |
| `TRANSPORT` | | `stdio` | `http` for streamable HTTP mode |
| `PORT` | | `3000` | HTTP port (only when `TRANSPORT=http`) |

### 3 — Add to Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "email": {
      "command": "node",
      "args": ["/absolute/path/to/email-mcp-server/dist/index.js"],
      "env": {
        "IMAP_HOST": "imap.gmail.com",
        "IMAP_USER": "you@gmail.com",
        "IMAP_PASSWORD": "your-app-password",
        "SMTP_HOST": "smtp.gmail.com"
      }
    }
  }
}
```

---

## Common Configurations

### Gmail

```
IMAP_HOST=imap.gmail.com   IMAP_PORT=993  IMAP_SECURE=true
SMTP_HOST=smtp.gmail.com   SMTP_PORT=465  SMTP_SECURE=true
```

> Use an **App Password** (Google Account → Security → 2-Step Verification → App passwords).

### Outlook / Hotmail

```
IMAP_HOST=outlook.office365.com  IMAP_PORT=993  IMAP_SECURE=true
SMTP_HOST=smtp.office365.com     SMTP_PORT=587  SMTP_SECURE=false
```

### Fastmail

```
IMAP_HOST=imap.fastmail.com  IMAP_PORT=993  IMAP_SECURE=true
SMTP_HOST=smtp.fastmail.com  SMTP_PORT=465  SMTP_SECURE=true
```

---

## Usage Examples

```
"Show my unread emails"
→ email_list_messages mailbox="INBOX", seen=false

"Find emails from alice about the project"
→ email_search_messages from="alice", subject="project"

"Read the email with UID 4521"
→ email_get_message mailbox="INBOX", uid=4521

"Reply to UID 4521 saying thanks"
→ email_reply mailbox="INBOX", uid=4521, from="me@example.com", text="Thanks!"

"Forward UID 4521 to bob with a note"
→ email_forward uid=4521, to=[{address:"bob@example.com"}], note="See below"

"Star UID 4521"
→ email_set_flags mailbox="INBOX", uid=4521, flags=["\\Flagged"], operation="add"

"Move UID 4521 to Archive"
→ email_move_message mailbox="INBOX", uid=4521, destination="Archive"
```

---

## Security Notes

- Credentials are read from environment variables only — never hard-coded.
- TLS is enabled by default. Only set `IMAP_SECURE=false` for local/dev servers.
- For Gmail/Outlook, use App Passwords, not your main account password.
