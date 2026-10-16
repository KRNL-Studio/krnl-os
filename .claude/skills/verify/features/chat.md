# Project chat

Each project has channels. People and agents post, reply in threads, mention each other and
ask questions that need a reply.

## Sub-features

- `chat-send` posts a message from the composer.
- `chat-thread` replies in a thread ("Reply in thread", "Thread").
- `chat-mention` picks someone with `@` (listbox "Mention someone"); mentioning an agent starts a run.
- `chat-ask` posts a question that waits for an answer (the composer's "Ask" toggle).
- `chat-actions` edits or deletes a message ("More actions", "Edit message").

## How to get to it (user POV)

- Sidebar: open the project ("Launch"), then "Chat"; the channel tabs are at the top (`# general`,
  `# launch`).
- Workspace channels such as `#general` sit in the sidebar directly.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; route `chat` opens `#launch` in the project.

- **Open.** `page.goto(url(state.routes.chat))`, `settle()`. The breadcrumb reads
  "Launch › Chat › # launch" and the seed message is shown.
- **Send.** `getByRole('textbox', { name: 'Message #launch' })`, `fill('…')`, `press('Enter')`.
  The message appears under "Today".
- **Confirm.** `rpc('query', 'messages:list', { channelId: state.ids.channelId, paginationOpts: { numItems: 10, cursor: null } })`;
  each item is `{ author, message }` and `message.body` has the text.
- **Proof.** `shot('chat-sent')` and the read-back.

## Gotchas

- The composer's accessible name is its placeholder, `Message #<channel>`. A read-only member
  sees "You can read this channel but not post in it" instead.
- Enter sends; Shift+Enter is a new line. `fill` then `press('Enter')` is reliable. Typing `@`
  opens the mention list, which takes Enter until it closes.
- Mentioning an agent starts a real run when a device is connected; the verify instance has none.
