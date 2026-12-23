# One AI, one Inbox, every space

A person connects an AI once and it works in all their spaces. One Inbox shows what needs them from every
space. This page is the contract. Where the code differs, one of them is wrong.

A **space** is one workspace as one person sees it: their Personal space, a team's, or one they are a guest in
(Shared with me). Each space keeps its own data and makes its own decisions. Nothing here widens them.

## Addresses

| Where the spaces are | The address an AI is given | Who runs its sign-in |
|---|---|---|
| KRNL Cloud | `https://app.<base>/api/mcp` | The control plane |
| One core with several workspaces | `<core>/api/mcp`, as today | That core |

A new connection to either covers all the person's spaces. A connection made earlier, or at a workspace's own
address on Cloud, stays in its one workspace until the person presses **Use it in all my spaces**. Its address
and its sign-in stay the same. On Cloud its token hashes move from the core to the control plane, which from
then on answers that connection at the old address too. For the moment between the two it answers "try again",
so no app loses its sign-in. A move that stops half way is finished by itself.

On Cloud a person agrees on a page of the control plane, `https://app.<base>/connect/mcp`. It names the app,
says which of the big ones it is or that KRNL cannot check who made it, shows where the app sends them back to,
and lists the spaces it will reach.

## The signed statement

The control plane sends each call to the core of the space it is about, on the private host, with
`x-krnl-cloud-statement: <payload>.<tag>`. The payload is base64url JSON:

| Field | Meaning |
|---|---|
| `aud` | The workspace id. A core accepts only its own |
| `sub`, `rev` | The person's sign-in and the revision of their admission |
| `ai` | The AI connection: id, turn, client, name, `read` or `write`, and what its person had made stricter where it was made. Absent when the person asks from the app |
| `about` | The same, for one of the person's AIs that they are looking at or changing in the app. It is not asking |
| `iat`, `exp`, `jti` | It lives 30 seconds and works once |
| `dig` | SHA-256 of the method, path and body it was made for |

The tag is an HMAC. Its key comes from the hash of that core's own admin token, which no other core has. The
core checks the tag, the audience, the clock, the digest and that `jti` is new. Then it finds the member and
the connection's row in its own store and runs the call through the same checks as any other: role, guest
level, Allow, Ask me or Off, approvals and audit. A statement says who is asking. It never says what is
allowed.

`turn` goes up when a person switches a space back on for an AI. A connection row that was ended in a space
stays ended for its turn, so an old statement cannot revive it.

## The tool argument

Every tool of an all-spaces connection takes an optional `space`: a space's name or id.

1. A thing named by its id or its address is in its own space. If `space` says another one, the call is refused.
   If no space says it holds the id, nothing runs and the AI is asked to send it again with `space`.
2. Anything else goes to `space`.
3. With neither, and more than one space, nothing runs. The answer lists the spaces and asks for one.

Three reads do not ask. `brief` gives About me once, the list of spaces, then the space it was asked about.
`about_me` and `about_me_write` use the person's home space: their Personal space, or else the first team they
are in, or else the first space they have. `search` looks in every space that is awake, names the space of each result and says which it did not
search. It never wakes one.

## What decides whether an AI may enter

All three must say yes. Each is checked again for every call.

- **The person.** A switch per space for each AI, on by default.
- **The team.** An owner or admin can stop members' and guests' own AIs from entering the space. Allowed by
  default. It pauses connections and does not delete them.
- **The space.** The person is a member or guest there now, with the level they have there.

## The joined Inbox

The app reads each space on its own and joins the rows on the screen. Nothing is copied between spaces.

- `GET /api/spaces` on any of the person's workspace addresses (or `spaces:list` on one core) gives, for each
  space, its id, name, kind (`personal`, `team`, `shared`), role, address, `state`, and for one that sleeps the
  last known `count` and its time. It asks no core, so it is quick and wakes nothing.
- `POST /api/spaces/<id>/rpc` with `{calls, about?}` runs up to eight calls in that space, as the person. The
  core holds the list of names it takes, and any other gets "Could not find public function". They are the
  Inbox's lists and answers, the names of the projects and channels the person has there, and what an AI may do.
  A thread, an issue or a board can be read, answered or reviewed only while something in the person's Inbox there
  is about it. `$space` and `$ai` in the arguments stand for that space's own id and for the AI named in `about`.
  The answer is `{state: "ready", results, closed}`, or `{state, sent}` for a space that did not answer. `sent`
  says it may have been asked, so a change may have been made.
- The app shows the open space from what it already has, then adds each space as it answers.
- Two things of a space are kept outside it: its name, so that a person and their AI use the same one, and a
  count for each person, two numbers taken as the space goes to sleep. No words from inside it are.

A read never wakes a space and never keeps one awake. Opening an item in one that sleeps wakes it, because the
app then opens that space.

The page of a person's AIs works the same way, on the same addresses:

- `GET /api/spaces/ais` gives the address to connect at, the id of the space that was asked, and each all-spaces
  connection with the spaces it is off in. The ones that have ended come last and say so.
- `POST /api/spaces/ais` takes `{action: "switch", ai, space, on}` or `{action: "end", ai}`.
- "Use it in all my spaces" for a connection of the open space goes to `widen`, which that answer also gives. It
  is a page of the account's own address, and only a press there does it. A workspace's page can let an AI in to
  that one workspace, so it must not be able to give it the others.

The page of one AI has a switch for each space. Choosing a space shows what the AI may do there, read from that
space. One that sleeps is not asked: the page says that it is asleep and gives the way to it. It can still be
switched off there.

A switch or an end stops the calls under way at once, and the core of each space hears of it next. Until it
has, the control plane passes nothing on.

## What each failure looks like

| `state` or code | When | An AI is told | The Inbox row says |
|---|---|---|---|
| `asleep` | It is not running | Nothing. The call wakes it | Asleep, with its last count |
| `slow` | No answer in time | Try again, and that a write may have happened | Not answering |
| `full`, `suspended` | Storage is full or the plan is paused | Why, and who can fix it | The same |
| `update` | Its core is older than this feature | It needs an update | The same |
| `off` | One of the three switches says no | Which one | It has no row there |
| `gone` | No longer a member, or deleted | There is no such space | No row |

One space's failure is its own. The others answer as if it were not there.

## A Personal space with a Team seat

Whoever has a seat in a paid team can have a Personal space with it. `KRNL_CLOUD_SEAT_SPACE` turns this on, and it
is on in KRNL Cloud. It is an ordinary workspace of their own, so everything above holds for it. When the seat ends
they keep it for 30 days and are asked. See [cloud.md](cloud.md#the-personal-space-of-a-team-seat).

## Speed

A tool call through the control plane adds at most 30 ms to the core's own time on one machine. The joined
Inbox shows its first rows within 100 ms from what the app already has, and never waits for the slowest space.
`how_long_the_way_through_takes` in krnl-cloud measures the first.

## Threats

| Attack | Why it fails |
|---|---|
| A statement stolen from one core is sent to another | Another key and another `aud` |
| It is sent again to the same core | `jti` is spent. A core that restarted refuses statements made before it started |
| It is used for another call or another AI | `dig` and `ai` are under the tag |
| A visitor sends the statement header or private path | The gateway drops both. The core serves the path only on its private host |
| Someone is removed while a call runs | The gateway cuts the call, and the core checks the member in each transaction |
| An AI's token is stolen | It lives 15 minutes. Using an old refresh token ends the connection everywhere |
| A name in one space tricks an AI into writing to another | Every write names its space or a thing in it, and each space still asks before deletes and runs |
| A guess at ids shows what exists elsewhere | Only the person's own spaces are asked, and what they cannot see is "not found" |
| Script in one space's page reaches another space | The path needs the session, the page's own origin and JSON, and takes only the calls above. The page of one space cannot call another in any other way. If someone did take over the app in one space, they would have what the person has on the Inbox and Your AIs pages, for every space. They could read the joined Inbox and the threads, issues and board comments it names. They could answer there, decide approvals and run requests, and mark things done. They could change what an AI the person connected for all their spaces may do in another space, switch a space back on for it, and end it. They could not read a channel, a page or an issue that is not in that Inbox, or see or change another space's own connections. They could let an AI of their own in to the space they took over, but not in to the others: a new AI for every space, and "Use it in all my spaces" for an older one, are each agreed to on a page of the account's own address |
| The control plane is taken over | It could speak for people, as it already can today. It holds no content to steal |

The control plane stores connections, token hashes, switches, names and counts. It never stores or logs a call, its
arguments or its answer.
