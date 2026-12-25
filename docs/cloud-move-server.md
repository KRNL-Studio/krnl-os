# Move day: a running workspace moves to KRNL Cloud

This page moves a workspace from a server you run to KRNL Cloud. Follow it line by line.
[The bring-in runbook](cloud.md#bring-an-existing-workspace-into-krnl-cloud) says why each step is there.
For a saved export that nobody is using, use [the other page](cloud-move-saved-workspace.md).

**How long nobody can write.** From step 4 to step 7. People already signed in can read all that time.
Nobody new can sign in to the old server.

| Practised on one laptop | Rows | Database | No writes |
| --- | --- | --- | --- |
| Small | 4,410 | 33 MB | 28 seconds |
| Company size, after [the prune](#a-few-days-before-make-it-smaller) | 198,503 | 972 MB | 8 minutes 40 seconds |

That is with a script typing and stand-ins for the providers. The machines on KRNL Cloud share a
processor and can be slower than a laptop. Tell people an hour for a workspace of company size. **Two minutes
holds for a small workspace, not for a large one.** Most of the time goes on checking the whole
database again at each step.

## A few days before: make it smaller

An old server keeps a log of every change ever made. Pruning it cut the practice database from
1,561 MB to 972 MB. Without it, a workspace of that size does not fit its new volume, and
`inventory` refuses it.

Follow [Reclaim space from the old sync log](fly.md#reclaim-space-from-the-old-sync-log) on the old
server at a quiet hour. It has to stop twice. In practice the first stop was 20 seconds and the
second two and a half minutes.

Then rehearse this whole page at full size, away from production, and keep the inventory it prints.

On the day before:

- Resolve account deletions that are waiting. Revoke keys nobody should hold.
- Check each person's email on the old server. Buy a seat for every admin and member.
- Tell people the time. Tell them to connect their AIs again afterwards ([step 8](#8-tell-people)).
- No deploy and no restart of the dashboard while the move runs.
- The control machine needs free scratch space of twice the database: `cloud "df -h /tmp"`.

## Set up the terminal

Open one terminal at the root of this repository and keep it for the whole move. The placeholders
are yours to fill in. The keys come from VaultOS into this terminal only.

```sh
OP=your-name                          # who is doing this, for the audit. No spaces
SLUG=their-address                    # the part before .krnlcloud.app
OLD=https://old.example.com           # the old server
# From VaultOS, exported: OLD_ADMIN_TOKEN, KRNL_DB_KEY_HEX and the old server's KRNL_S3_* settings

on_old()   { fly ssh console --app OLD_APP --pty=false -C "$*"; }    # or ssh, wherever the old server runs
old()      { printf 'Authorization: Bearer %s' "$OLD_ADMIN_TOKEN" |
             curl -sS -H @- -H 'Content-Type: application/json' "$OLD$1" ${2:+-d "$2"}; echo; }
cloud()    { fly ssh console --config fly.cloud.toml --pty=false -C "setpriv --reuid=krnl --regid=krnl --init-groups $*"; }
bring_in() { cloud "krnl-cloud bring-in $OP $ID $*"; }
field()    { python3 -c 'import json,sys; v=json.load(sys.stdin)
for k in sys.argv[1].split("."): v=v[k]
print(v)' "$1"; }
source_settings() {
  python3 -c 'import json, os, sys; json.dump(dict(KRNL_BLOB_BACKEND="s3", **{k:os.environ[k] for k in (
    "KRNL_DB_KEY_HEX", "KRNL_S3_ENDPOINT", "KRNL_S3_BUCKET", "KRNL_S3_PREFIX",
    "KRNL_S3_REGION", "KRNL_S3_ACCESS_KEY_ID", "KRNL_S3_SECRET_ACCESS_KEY",
    "KRNL_S3_LEGACY_BUCKET") if k in os.environ}), sys.stdout)'
}
```

**Check:** `old /api/admin/fence` prints `{"ok":true,"readOnly":false}`.

## 1. The owner reserves, and stops there

The owner signs in at `https://app.krnlcloud.app`, chooses **Team**, the seats and the address, then
**Start with a plan**, or **Reserve workspace** if that is the only button. **Not Start free trial**: that
starts an empty workspace at once, and a workspace that has started is too late for a move. They open
**Review checkout**, send you that page's address, and stop. The reservation lasts one hour.

With a [comp grant](cloud.md#comp-workspaces) the form offers the free workspace and no trial.

```sh
ID=the-uuid-in-that-address
bring_in status
```

**Check:** your `slug`, `"access":"pending_checkout"`, `"bringIn":0` and the owner's `buyerEmail`.

```sh
BUYER=user_01...                      # from that line
bring_in hold $BUYER
```

Prints the same line, now with `"bringIn":1`.
**Go back:** the owner chooses **Cancel reservation**. The address is free again.

## 2. The owner completes checkout

Their page says the workspace is being set up. It waits for you. This can be done hours before the move.

```sh
bring_in status
```

**Check:** repeat until `"access":"active"` and `"step":"machine"`, with `"source":null` and `"review":null`.

## 3. Last look

`FROM` is the owner's WorkOS ID **on the old server**. It is the same as `BUYER` if both use the same
WorkOS project.

```sh
FROM=user_01...
cloud "krnl-cloud ops-status"         # no alerts
```

Stop runners and anything that posts to the old server. Ask people to stop writing.

## 4. No more writes

```sh
date; old /api/admin/fence '{"readOnly":true}'
```

Prints `{"ok":true,"readOnly":true,"checkpoint":{...}}`. Everyone signed in can still read. A write is
refused with "This workspace is read-only while it moves to another server", and nothing is lost: apps
and agents are told, not left hanging.

**Go back, from here until step 7:** `old /api/admin/fence '{"readOnly":false}'`. That one line makes
the old server the live one again. The copy on KRNL Cloud is not open to anyone. Leave it, or have the
owner delete it. Deleting uses up its address.

## 5. Take the copy

As the user who owns the database, with the server's own environment:

```sh
BACKUP=$(on_old "krnl-serve backup fenced --db /data/krnl.db" | tail -1); echo "$BACKUP"
OBJECT=$(echo "$BACKUP" | field object); SHA=$(echo "$BACKUP" | field sha256)
```

Prints `{"object":"backups/...krnl-db.zenc","format":2,"bytes":...,"sha256":"...",...}`. (40 seconds at company
size.)

```sh
source_settings | bring_in inventory backup $BUYER $SLUG $FROM $OBJECT $SHA --keep | tee inventory.json |
  python3 -c 'import json,sys; i=json.load(sys.stdin); v=i["inventory"]; t=v.pop("tables"); print(json.dumps(v,indent=1)); print(len(t),"tables")'
REVIEW=$(field reviewSha256 < inventory.json)
```

(1 minute.) Nothing has been changed yet. `inventory.json` has names in it: keep it private and delete it
afterwards. **Check:**

- `sourceOwner`, `sourceName`, `slug` and `buyer` are the right ones, and `sourceSha256` is `$SHA`.
- `rows` and `files` are the rehearsal's, or a little more. Fewer rows of any table needs a reason.
- `loseSignIn` lists every person but the owner. You invite them back in step 8.

## 6. Bring it in

`--accept-human-access-loss` says the owner has agreed to that list. If it is empty use `--confirm`.

```sh
source_settings | bring_in backup $BUYER $SLUG $FROM $OBJECT $SHA --accept-human-access-loss $REVIEW > /dev/null
bring_in status
```

Prints `Using the kept copy.` (3 minutes.) Then the new workspace starts, read-only, and makes a backup.
**Check:** repeat `bring_in status` until `"step":"open"` with a `verifiedBackup`, `"review":null`,
`"released":0`, `"routed":0`, and `source` equal to `$SHA`. (2 minutes 40 seconds.)

## 7. Open it

This is the last moment to go back with one line. Check that the old server is still read-only.

```sh
old /api/admin/fence                  # must print "readOnly":true
bring_in open $BUYER $SLUG $SHA
bring_in status
```

**Check:** repeat until `"step":"complete"` and `"routed":1`. (1 minute 20 seconds.) People can write now, at
`https://SLUG.krnlcloud.app`.

With the owner, check: they are the owner, a page, a file, chat history, a canvas, a form, **About me**,
**Decisions**, one agent's check-in, and a new message. `cloud "krnl-cloud ops-status"` shows no alerts.

**Go back now** loses whatever was written at the new address since it opened. If nobody has written,
lift the old fence as in step 4 and have the owner suspend the new workspace. If anyone has, use
[ordinary suspension and restore](cloud.md#retry-and-undo).

## 8. Tell people

Only when the owner says it is right, tell the old server where the workspace went. This cannot be
undone, and the old server stays read-only from now on.

```sh
old /api/admin/move/mark "{\"movedTo\":{\"url\":\"https://$SLUG.krnlcloud.app\",\"name\":\"KRNL Cloud\"}}"
```

Prints `{"ok":true,"movedTo":{...}}`. Leave the old server running for a month. An old link, a form link
or a sign-in there now shows **This workspace moved**, with a link to the same page at the new address.
Someone still signed in there sees the same.
The policies, prices, guides and download stay as they were. On os.krnl.studio the home page stays too, and
its **Sign in** goes to KRNL Cloud. Open the home page and one old link and look at both.
Every AI and app that calls it is told the same.

Invite people back under **Settings > Members > People**, in **Without Cloud access**, with **Invite
back** on their own record. Do not send an ordinary invitation: that makes a second person. A guest who
could see the whole workspace needs projects chosen first.

Then send this:

> We moved to `https://SLUG.krnlcloud.app`. Accept the invitation in your email. Everything you had is there.
> - Claude, ChatGPT and other apps you had connected: remove the old connection there and add it again
>   at the new address. Then look at what each AI may do. Everything starts at the default.
> - An agent on your own computer: change its address to the new one. Its key still works.
> - Forms and links: the old ones lead to the new address.

On each device that runs agents, change the address as in
[access and addresses](cloud.md#access-and-addresses), and check one before the rest.

Last: `rm inventory.json`, close this terminal, and delete the old server and its bucket after the month.

## When something stops

Every command can be run again as it is. Start with `bring_in status`.

| What you see | What to do |
| --- | --- |
| The terminal or the connection closed | Set up the terminal again and run the same command. It clears what the last one left |
| `workspace busy` | The first command is still going. Wait for it, then look at `status` |
| `inventory refused while checking its size` | [Prune and vacuum](#a-few-days-before-make-it-smaller) first. Lift the old fence and choose another day |
| `inventory refused while ...` | Nothing was changed. The words after it say what to look at |
| `Reading the source.` in step 6 | The kept copy was gone or did not match. It is read again, which takes as long as step 5 |
| `status` does not move after a restart of the dashboard | Wait 90 seconds. The worker takes its job back when the old lease ends |
| `"review":"provider create is unresolved ..."` or `"... its creation is unproved"` | The dashboard stopped in the second it was asking for something new. A retry cannot settle that. Lift the old fence first. The owner deletes this workspace. Start again at step 1 with another address |
| Any other `review` | [Provisioning review](cloud.md#when-provisioning-needs-review), then `krnl-cloud ops-review retry` |
