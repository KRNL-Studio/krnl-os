# Move day: a saved workspace comes back

This page brings a saved export back as a free workspace on KRNL Cloud. Follow it line by line.
[The bring-in runbook](cloud.md#bring-an-existing-workspace-into-krnl-cloud) says why each step is there.
To move a workspace that is still running, use [the other page](cloud-move-server.md).

**What it takes.** In practice 3,560 rows took 22 seconds from the grant to the owner's first page. That was
on one laptop, with stand-ins for the providers and a script typing. Real machines take longer to make
and start. Allow 30 minutes with the owner at hand. Nobody can lose writes, because nobody is using
the saved copy.

**What they get back.** Every row and file in the export, under the same workspace ID, authors and
dates. Their AI agents are there and keep their names and keys. What they must do once is in
[step 7](#7-tell-the-owner).

## Before the day

- The export: `workspace.jsonl.gz`. The private inbox, if it was saved: `inbox.jsonl.gz`.
- The owner's email **in the export**, and the email they sign in to KRNL Cloud with. They may differ.
- The address they want. It cannot be used again if this copy is deleted, so rehearse under another one.
- No deploy and no restart of the dashboard while the move runs. If one happens, see
  [when something stops](#when-something-stops).

Open one terminal at the root of this repository and keep it for the whole move. The placeholders
are yours to fill in. Keep the values out of tickets and chat.

```sh
OP=your-name                    # who is doing this, for the audit. No spaces
SLUG=their-address              # the part before .krnlcloud.app
CLOUD_EMAIL=owner@example.com   # how they sign in to KRNL Cloud
EMAIL=owner@example.com         # the owner's email inside the export
EXPORT=/path/to/workspace.jsonl.gz
INBOX=/path/to/inbox.jsonl.gz   # leave out if there is none

cloud()    { fly ssh console --config fly.cloud.toml --pty=false -C "setpriv --reuid=krnl --regid=krnl --init-groups $*"; }
bring_in() { cloud "krnl-cloud bring-in $OP $ID $*"; }
SHA=$(sha256sum "$EXPORT" | cut -d' ' -f1)
INBOX_SHA=$(sha256sum "$INBOX" | cut -d' ' -f1)
```

On a Mac write `shasum -a 256` for `sha256sum`.

## 1. Give them the free workspace

```sh
cloud "krnl-cloud comp grant --email $CLOUD_EMAIL --plan solo --forever"
```

Prints the grant's ID. For a team, use `--plan team --seats N`.
**Check:** `cloud "krnl-cloud comp list"` shows the email, `solo`, `forever` and `available`.
**Go back:** `cloud "krnl-cloud comp revoke GRANT_ID"`.

## 2. The owner reserves, and stops there

Ask the owner to sign in at `https://app.krnlcloud.app` with that email. The form says **You have a
free workspace waiting**. They enter a name and the address, choose **Reserve workspace**, then
**Review checkout**, and send you the page's address. **They must not press Start free workspace yet.**
A workspace that has started is too late for a move. The reservation lasts one hour.

```sh
ID=the-uuid-in-that-address
bring_in status
```

**Check:** one line of JSON with your `slug`, `"access":"pending_checkout"`, `"bringIn":0` and the right
`buyerEmail`. It also has a `buyer` like `user_01...`.

```sh
BUYER=user_01...                # from that line
bring_in hold $BUYER
```

Prints the same line, now with `"bringIn":1`.
**Go back:** the owner chooses **Cancel reservation**. The address is free again.

## 3. The owner starts it

Now the owner presses **Start free workspace**. Their page says it is being set up. It waits for you.

```sh
bring_in status
```

**Check:** repeat until `"access":"active"` and `"step":"machine"`, with `"source":null` and `"review":null`.
This is the part the practice could not time, because it makes real
resources. Allow a few minutes.

## 4. Copy the export to the control machine

```sh
cloud "sh -c 'umask 077; mkdir -p /tmp/move; cat > /tmp/move/workspace.jsonl.gz'" < "$EXPORT"
cloud "sh -c 'umask 077; cat > /tmp/move/inbox.jsonl.gz'" < "$INBOX"
cloud "sha256sum /tmp/move/workspace.jsonl.gz /tmp/move/inbox.jsonl.gz"
echo $SHA $INBOX_SHA
```

**Check:** the two digests match yours. Nothing else is printed. Nobody but `krnl` can read the files.

## 5. Read it, then bring it in

Leave out `--inbox` and its two values if there is no inbox archive. Give it both times or not at all.

```sh
bring_in inventory export $BUYER $SLUG $EMAIL /tmp/move/workspace.jsonl.gz $SHA --keep \
  --inbox /tmp/move/inbox.jsonl.gz $INBOX_SHA
```

Prints `{"inventory":{...},"reviewSha256":"..."}`. Nothing has been changed yet. **Check:**

- `sourceOwner`, `sourceName`, `slug` and `buyer` are the right ones.
- `rows` and `files` match the rehearsal. `tables` has the count for each table.
- `loseSignIn` lists every person but the owner. They keep their records and can be
  [invited back](cloud.md#bringing-people-back-after-a-move). It is `[]` for a workspace of one.
- `deadLinks`, if it is there, counts links to pages that were already gone before the export.
  They stay as they were written.
- `inbox` says how many notices came along.

```sh
REVIEW=the-reviewSha256
FLAG=--confirm                  # if loseSignIn is not [], use --accept-human-access-loss once the owner agrees
bring_in export $BUYER $SLUG $EMAIL /tmp/move/workspace.jsonl.gz $SHA $FLAG $REVIEW \
  --inbox /tmp/move/inbox.jsonl.gz $INBOX_SHA
```

Prints `Using the kept copy.`, then the same inventory again.

```sh
bring_in status
```

**Check:** repeat until `"step":"open"` with a `verifiedBackup`, `"review":null`, `"released":0` and `"routed":0`.
The workspace is running, read-only, and nobody can reach it. It took 7 seconds in practice.
**Go back:** do nothing. The saved export is as it was. To give up for good, the owner deletes the
workspace, which also uses up the address and the grant.

## 6. Open it

```sh
bring_in open $BUYER $SLUG $SHA
bring_in status
```

**Check:** repeat until `"step":"complete"` and `"routed":1`. It took 2 seconds in practice.
Then delete the copies and look for alerts:

```sh
cloud "rm -rf /tmp/move"
cloud "krnl-cloud ops-status"
```

**Go back:** once it is open the owner may write, so there is no way back that keeps those writes.
Use [ordinary suspension and restore](cloud.md#retry-and-undo). The saved export still has everything
from before.

## 7. Tell the owner

With the owner, open `https://SLUG.krnlcloud.app` and check a page, a file, the chat history, **About me**
and **Decisions**. Then tell them what to do once:

> Your workspace is back at `https://SLUG.krnlcloud.app`, free for good.
> - Links inside your pages work, old addresses too.
> - Claude, ChatGPT and other apps you had connected: remove the old connection there and add it again
>   under **Your AIs**. Then look at what each AI may do. Everything starts at the default.
> - An agent that runs on your own computer: change its address to the new one. Its old key still works
>   if you kept it. If not, make a new one.
> - Forms you had published keep their links, at the new address.

An export never holds a key itself, only its fingerprint. A key nobody kept cannot be recovered.

## When something stops

Every command can be run again as it is. Start with `bring_in status`.

| What you see | What to do |
| --- | --- |
| The terminal or the connection closed | Run the same command again. It clears what the last one left |
| `workspace busy` | The first one is still going. Wait for it, then look at `status` |
| `inventory refused while ...` | Nothing was changed. The words after it say what to look at. Fix that and start step 5 again |
| `status` does not move after a restart of the dashboard | Wait 90 seconds. The worker takes its job back when the old lease ends |
| `"review":"provider create is unresolved ..."` or `"... its creation is unproved"` | The dashboard stopped in the second it was asking for something new. A retry cannot settle that. The export is untouched. The owner deletes this workspace. Start again at step 1 with a new grant and another address |
| Any other `review` | [Provisioning review](cloud.md#when-provisioning-needs-review), then `krnl-cloud ops-review retry` |
