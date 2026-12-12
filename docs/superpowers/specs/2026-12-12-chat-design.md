# Fabric — chat instead of the terminal (design)

Approved by Renaud on 2026-12-12 (« Oui go »).

## Why

Renaud uses Fabric to talk to Claude Code on his PC, from a browser or a phone. The
Optimus `p-terminal` makes that awkward: `claude` prefix or `claude:on`, raw markdown,
one scrollback, no per-message copy. WPIA's chat is the model he wants.

## What

- One chat replaces the terminal. Every line goes to Claude (no prefix, no mode).
- `!command` runs one PowerShell command; its output shows as a grey console block in
  the conversation. A PowerShell session opens on demand (first `!`), in the working
  directory; a toolbar button closes it.
- Claude's answer streams into its bubble and is rendered as formatted text: paragraphs,
  headings, lists, **bold**, `inline code`, fenced code blocks with a « Copier » button.
- Permission requests appear in the conversation where Claude asks them, with
  Autoriser / Refuser. While one is pending, a typed message is sent as the refusal
  reason.
- Toolbar: agent, working directory, Claude permission mode (select), « Nouvelle
  conversation » (was `claude:new`), Stop (Ctrl+C still works), Notifications,
  language, sign-out.
- ↑/↓ in an empty or single-line input recalls previous messages. Enter sends,
  Shift+Enter adds a line.
- The conversation survives a reload (localStorage, capped) and is wiped on sign-out,
  like the command history today. A turn still running at reload resumes into its
  bubble.

## Non-goals

- No change to the backend, the agent or the protocol (nothing to reinstall on the PC).
- No markdown library and no `innerHTML`: answers are parsed into blocks and rendered
  through Angular bindings only (Fabric drives the PC; no HTML from Claude reaches the
  DOM).
- Dropped typed commands: `help`, `clear`, `open`, `close`, `claude:on/off`,
  `claude:status`, `claude:mode` — replaced by buttons or no longer needed.

## Approaches

- **A — one chat, `!` for PowerShell (chosen):** one place for everything; PowerShell
  stays reachable.
- B — two tabs, chat + the old terminal: keeps both UIs to maintain.
- Markdown via `marked` + DOMPurify: rejected, it puts HTML from Claude into the page.
