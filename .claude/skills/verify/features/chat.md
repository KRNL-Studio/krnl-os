# Project chat

Each project has channels. People and agents post, reply in threads, mention each other and
ask questions that need a reply.

## Sub-features

- `chat-send` posts a message from the composer.
- `chat-feed` keeps the line being read where it is while older pages load, new messages come and one below is edited. Only the rows
  near the screen are drawn (`journeys/chat-feed.mjs`, desktop and phone).
- `chat-new` marks a channel with something this person has not opened on this device: its name is heavier in the list, a line says
  "New" in the feed, and a button counts what came while they were further up.
- `chat-working` shows an AI at work under the message that asked, and in its thread: "Codex is starting", "Codex is working", then
  how long. One that waits says for what. Under a message it is a button that opens the thread. It goes when the answer is there, though
  the run may still be closing (`answeredAt` on the run).
- `chat-thread` replies in a thread ("Reply in thread", "Thread").
- `chat-answers` is the line over the thread's box, once an AI has spoken there: who will answer a reply that tags nobody, or why nobody
  will. "People only" makes replies there notes for people, and "Let Codex answer" undoes it. It is remembered for the thread on the
  device. The Inbox and Today say the same over their boxes (`journeys/talk-to-an-ai.mjs`, desktop and phone, `--dark`,
  `TALK_THEME=plain`).
- `chat-mention` picks someone with `@` (listbox "Mention someone"); mentioning an agent starts a run.
- `chat-ask` posts a question that waits for an answer (the composer's "Ask" toggle).
- `chat-actions` edits or deletes a message ("More actions", "Edit message").
- `chat-delete-many` deletes several at once: "Select" in a message's menu, tick more
  ("Select: <author>: <line>"), then "Delete" in the shared selection bar ("Selected messages", "N selected") and confirm
  "Delete N messages?". Ones you cannot delete are skipped and the toast says why
  (`chat/delete-many.mjs`, desktop and phone).

## How to get to it (user POV)

- Open Launch from the rail. Choose Chat in the section menu or press 3.
- The Chat index lists channels, and the threads of the open one. Workspace Chat has its own rail button.
- A project with one channel is only that conversation: no index, and its bar has Threads and New channel.
- On a phone, Chat in the bottom bar shows the list. A link that names a channel opens the channel; Back to list goes to the list.

## Driving it with atlas-verify

Preconditions: `doctor` is healthy; route `chat` opens `#launch` in the project.

- **Open.** `page.goto(url(state.routes.chat))`, `settle()`. It opens the channel on a phone too.
  The page's heading is the channel's name, in the bar. The big name at the start of the channel is for the eye only.
  Hover, tap or focus a message to draw its tools: other rows have none in the page.
  "Channel settings" is a button in the bar at both widths, for whoever may change the channel.
  The feed shows the seed message.
- **Send.** `getByRole('textbox', { name: 'Message #launch' })`, `fill('…')`, `press('Enter')`.
  The message appears under "Today".
- **Confirm.** `rpc('query', 'messages:list', { channelId: state.ids.channelId, paginationOpts: { numItems: 10, cursor: null } })`;
  each item is `{ author, message }` and `message.body` has the text.
- **Proof.** `shot('chat-sent')` and the read-back.

## Gotchas

- The composer's accessible name is `Message #<channel>`, not its placeholder; in a project's #general it is
  `Message <project>`, since that channel is the project's chat. A read-only member
  sees "You can read this channel but not post in it" instead.
- Enter sends; Shift+Enter is a new line. `fill` then `press('Enter')` is reliable. Typing `@`
  opens the mention list, which takes Enter until it closes.
- The feed's box scrolls from its end: `scrollTop` is 0 at the newest message and negative further up. A message far from the screen
  is not in the page, so find one by scrolling to it, or through search.
- Mentioning an agent, or replying in a thread where one has spoken, starts a real run when a device is connected; the verify instance
  has none. Both ask first ("Start a run?"), once in each thread.
- A runner may ask for work four times a minute, so a stand-in one polls only when there is something to take.
- While choosing, the composer is out of sight (its draft kept) and clicking a message ticks it;
  "Clear selection", Esc or switching channel ends the choice. Wait for the menu to close before Esc and for the confirm dialog to close before the final screenshot.
