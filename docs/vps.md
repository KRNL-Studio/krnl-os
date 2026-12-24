# KRNL OS on your own server

This guide runs `krnl-serve`, the KRNL OS core, on a Linux server you control (a VPS from Hetzner,
DigitalOcean and the like), and connects the desktop app to it. It also says how to let more people and devices in with invites,
and how to move a workspace from your laptop to the server and back.

To set the server up with one command instead, see [vps-setup.md](vps-setup.md): `krnl/deploy/vps/setup.sh`
checks the server, builds the image and starts the core behind Caddy.

[fly.md](fly.md) covers the same core on Fly.io.

## What you end up with

- One `krnl-serve` in Docker, listening on the server's loopback only (`127.0.0.1:8080`).
- Caddy in front of it on ports 80 and 443, with a certificate it gets for you. The desktop app talks
  to remote servers over `https://` only.
- Sign-in by bearer tokens: static ones listed in a tokens file, and a token of its own for each
  device that joins with an invite.
- One SQLite database on a Docker volume, encrypted with a key you keep.
- Optionally, stored files and encrypted backups in any S3-compatible bucket.

One server holds one database. A database can hold several workspaces, and it has one writer: the
core that has it open.

## What you need

- A Linux server with Docker, and ports 22, 80 and 443 open. Nothing else needs to be reachable.
- A domain name, with an `A` (and `AAAA`, if the server has IPv6) record for, say,
  `krnl.example.com` pointing at the server. This guide uses `krnl.example.com` throughout.
- A checkout of this repository, to build the image.
- The KRNL OS desktop app, 0.1.0 or later.

## 1. Build the image

The image builds the UI and the core, from the repository's root. It needs BuildKit and about 5 GB of
memory and swap. Docker 23 or newer is not enough on Ubuntu's own `docker.io`: install `docker-buildx`
too, or `docker build` falls back to the legacy builder and stops at the first `RUN --mount`. On a
small server, build on another machine and copy the image over.

```sh
# in the repository's root
docker build -f krnl/Dockerfile.serve -t krnl-serve:$(git rev-parse --short HEAD) \
  --build-arg KRNL_BUILD_COMMIT=$(git rev-parse HEAD) .
docker tag krnl-serve:$(git rev-parse --short HEAD) krnl-serve:current
```

To build elsewhere and copy it:

```sh
docker save krnl-serve:current | gzip | ssh root@krnl.example.com 'gunzip | docker load'
```

Build on an `x86_64` machine for an `x86_64` server (or pass `--platform`).

## 2. Make the keys and the tokens file

Three secrets, each made once. Keep a copy of each in your password manager.

```sh
openssl rand -hex 32   # the database key: KRNL_DB_KEY_HEX
openssl rand -hex 32   # your sign-in token (keep it; it goes into the desktop app)
openssl rand -hex 32   # the admin token: KRNL_ADMIN_TOKEN
```

- **The database key** encrypts the database and every backup made from it. Without it, neither can
  be opened. Nobody can recover it for you. Keep it somewhere other than the server and the bucket.
- **A sign-in token** is how one person signs in. Make one per person.
- **The admin token** opens the server's admin routes: the fence and the move routes (section 8), and
  invites and devices (section 6). With them it can export the whole database, so guard it as you
  guard the database key. It signs no one in, so it cannot open a workspace or receive a move.

Every token is at least 32 characters of letters, digits and `- . _ ~ + /`. `openssl rand -hex 32`
gives 64.

The tokens file lists who may sign in. It can hold each token's SHA-256 instead of the token itself,
so the file holds no secret:

```sh
printf %s "$MY_TOKEN" | sha256sum   # on macOS: shasum -a 256
```

`/etc/krnl/tokens.json`:

```json
[
  { "sha256": "<64 hex digits>", "id": "me", "name": "Your Name", "email": "you@example.com", "admin": true }
]
```

| Field | What it does |
|---|---|
| `token` or `sha256` | Exactly one of the two. `token` is the token itself; `sha256` is its hash |
| `id` | Who this is, as letters, digits and `. _ - @ +`. They sign in as `token|<id>`. Moves use it (section 8). Defaults to `email` |
| `name`, `email` | Shown in the app |
| `admin` | `true` lets this token use the admin routes, the fence included |
| `workspaceId` | Optional. Limits the token to one workspace |

The core reads the file once, when it starts. To add or remove a person, edit it and restart the
container. Unknown fields are refused, so a typo stops the start rather than being ignored. To let
someone in without editing the file, send them an invite instead (section 6). With the admin token
set, the file may even be empty (`[]`), and everyone joins by invite.

## 3. The settings file

`/etc/krnl/krnl.env`, readable by root only (`chmod 600`). Docker reads it as it is: no quotes.

```sh
KRNL_LISTEN=127.0.0.1:8080
KRNL_TRUST_PROXY=1
KRNL_PUBLIC_ORIGIN=https://krnl.example.com
KRNL_ALLOWED_HOSTS=krnl.example.com
KRNL_TOKENS_FILE=/etc/krnl/tokens.json
KRNL_DB_KEY_HEX=<the database key>
KRNL_ADMIN_TOKEN=<the admin token>
```

What each does:

| Setting (flag) | Why |
|---|---|
| `KRNL_LISTEN` (`--listen`) | The core listens on the server's loopback only. With `--network host` (below), nothing outside the server reaches it except through Caddy |
| `KRNL_TRUST_PROXY=1` (`--trust-proxy`) | The core limits sign-ins and realtime sockets per caller. Behind Caddy every request comes from `127.0.0.1`, so the core reads the caller's address from Caddy's `X-Forwarded-For` instead. It does so only for a loopback peer. Never set it while the port is reachable from anywhere but Caddy |
| `KRNL_PUBLIC_ORIGIN` (`--public-origin`) | The `https://` address people use, with no path. Links to files are built from it, and the browser session cookie gets its `__Host-` and `Secure` form only with an `https://` origin |
| `KRNL_ALLOWED_HOSTS` (`--allowed-host`, repeatable) | Host names the core answers for, comma separated. Any other `Host` gets 403 `Wrong host`. `GET /healthz` answers any host. Without it, the core answers every host name |
| `KRNL_TOKENS_FILE` (`--tokens-file`) | The tokens file. `KRNL_AUTH_TOKENS` (the same JSON in a variable) works too |
| `KRNL_DB_KEY_HEX` (`--key-hex`) | The database key |
| `KRNL_ADMIN_TOKEN` (no flag) | The admin token |

The image already sets `KRNL_AUTH_MODE=token` (`--auth-mode token`), `KRNL_DB=/data/krnl.db` and
`KRNL_UI_DIR=/srv/ui`. Keep them. `--auth-mode local` refuses any address but loopback, since its
single launch token signs in whoever holds it.

`docker inspect` shows these values to anyone who can run Docker on the server. That is root, in
practice.

## 4. First start

A hosted core refuses to start on an empty volume rather than make an empty workspace by mistake
(a volume that was not mounted, say). Choose one:

- **A new, empty workspace:** start once with `KRNL_INIT=1`, as below.
- **Your laptop's workspaces:** skip this section and do the move in section 8 first. Then start
  the container as in "Run it for good".

```sh
docker volume create krnl-data
docker run -d --name krnl --network host \
  -v krnl-data:/data -v /etc/krnl/tokens.json:/etc/krnl/tokens.json:ro \
  --env-file /etc/krnl/krnl.env -e KRNL_INIT=1 \
  krnl-serve:current
docker logs krnl   # one line of JSON: {"url":"https://krnl.example.com","mode":"hosted",...}
```

Then take `KRNL_INIT` away, so a lost volume can never come back as an empty workspace:

### Run it for good

```sh
docker stop -t 30 krnl && docker rm krnl
docker run -d --name krnl --restart unless-stopped --network host \
  -v krnl-data:/data -v /etc/krnl/tokens.json:/etc/krnl/tokens.json:ro \
  --env-file /etc/krnl/krnl.env \
  krnl-serve:current
curl -s http://127.0.0.1:8080/healthz   # {"ok":true,"ready":true,...}
```

The container starts as root only to give `/data` to the `krnl` user (uid 10001), then runs the
core as that user. `docker stop` sends SIGTERM: the core answers the requests in flight (20 seconds
in this image) and folds its write-ahead log into the database. Give `docker stop -t` more than that.

`--network host` keeps callers' own addresses for the per-address limits. Without it,
`-p 127.0.0.1:8080:8080` works too, with `KRNL_LISTEN=0.0.0.0:8080` and without `KRNL_TRUST_PROXY`,
but then every caller shares one address and one share of those limits.

## 5. TLS with Caddy

Install Caddy from its own package repository (caddyserver.com/docs/install), then
`/etc/caddy/Caddyfile`:

```
krnl.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

```sh
systemctl reload caddy
curl -s https://krnl.example.com/healthz
```

Caddy gets and renews the certificate itself, passes the `Host` header through unchanged (which
`KRNL_ALLOWED_HOSTS` checks), sets `X-Forwarded-For`, and carries the realtime WebSocket without
more settings. Any other TLS proxy works if it does the same.

Never publish port 8080 to the internet. The core speaks plain HTTP, and tokens and session cookies
would cross the network in clear.

## 6. Add the server to the desktop app

1. On first run, choose **Connect to a server**. Later, open the workspace menu, then
   **Add a remote home**.
2. **Name**: anything, such as `My server`. **Host type**, if the app shows it: VPS (self-hosted).
3. **Server URL**: `https://krnl.example.com`, with no path. The app refuses `http://` except for
   `127.0.0.1`, `localhost` and `[::1]`.
4. **Invite or token**: an invite link or code (below), or your sign-in token. The app keeps the token
   in the system keychain, never in its own storage, and sends it to that server only. An invite is
   traded for a token of this device's own when you add the home, and works only once.
5. **Test connection**, then **Add home**.

The home menu then shows the server beside **Local**. One home is open at a time, and switching
reloads the app.

### Invite another person or device

An invite lets one computer sign in to the server with a token of its own, so nobody edits the tokens
file to let a new laptop in, and each device can be signed out on its own. An invite works once and
runs out after an hour, a day or seven days (a day unless you say otherwise).

**From the app.** Open the server's home as an admin, then **Settings → Devices**. **Invite a device**
makes an invite for another device of yours, or for someone else (a new person, by name and email,
and an admin of the server if you tick it). Copy the link it shows: it is shown only once. The person
pastes it into **Add a remote home**, which fills the server's address in from it. The same page lists
the devices signed in with an invite, with **Revoke** to sign one out at once, and the invites not
yet used, with **Withdraw**.

Opening the link in a browser shows instructions for the desktop app. A new person starts with
no workspaces. Give them a separate code from **Settings → Invite codes → New code** to join yours.
Choose the whole workspace or a project.

**From the server's command line**, with the admin token. `krnl-serve invite` and `krnl-serve devices`
call the running core:

```sh
# in the container, which already has KRNL_ADMIN_TOKEN and KRNL_LISTEN from the settings file
docker exec krnl krnl-serve invite create --email ana@example.com --name Ana
docker exec krnl krnl-serve invite create --id me            # another device of a person in the tokens file
docker exec krnl krnl-serve invite list
docker exec krnl krnl-serve invite withdraw inv_0123456789abcdef
docker exec krnl krnl-serve devices list
docker exec krnl krnl-serve devices revoke dev_0123456789abcdef
```

`invite create` takes `--email` or `--id` for the person, and optionally `--name`, `--admin`,
`--note TEXT` and `--expires-in-secs N` (3600 to 604800). It prints the invite's code once, and its link
(`https://krnl.example.com/auth/invite#<code>`) when `KRNL_PUBLIC_ORIGIN` is set. With the one-command
setup ([vps-setup.md](vps-setup.md)) run the same commands as
`docker compose --project-directory /srv/krnl exec krnl krnl-serve ...`. From another machine, pass
`--server https://krnl.example.com` with `KRNL_ADMIN_TOKEN` in the environment; the command refuses to
send the token over plain `http://` to anything but this machine.

The routes underneath, for scripts, all with `Authorization: Bearer <admin token>` (or an admin's own
sign-in):

| Route | What it does |
|---|---|
| `POST /api/admin/invites` | Makes an invite: `{ "forSelf": true }` for another device of the caller's own, or `{ "id", "name", "email", "admin" }` for someone else, with `expiresInSecs` and `note`. Answers `code` and `link` once |
| `GET /api/admin/invites` | The invites not yet used and not run out |
| `DELETE /api/admin/invites/{id}` | Withdraws an invite |
| `GET /api/admin/devices` | The device tokens: device name, person, when made, when last used |
| `DELETE /api/admin/devices/{id}` | Revokes a device token: its next request is refused |

What to know:

- The server keeps only a hash of each code and token, never the secret, and logs neither.
- A device signs in as the person its invite named. If the tokens file names that person, the device
  has the rights the file gives them now (take `admin` away there, restart, and their devices follow).
  Someone only ever invited keeps the rights the invite gave until their devices are revoked.
- Revoking a device also withdraws the invites it made that nobody has used, so a lost admin laptop
  leaves no invite behind.
- A device token works with the API and the desktop app only. It does not sign a browser in.
- Admin changes are limited to 30 a minute per admin, and failed invite codes to 10 a minute per
  address.

## 7. Signing in from a browser

Open `https://krnl.example.com`, a saved workspace link or a connection request from an
[MCP client](remote-mcp.md). If you are signed out, enter your static sign-in token from
the tokens file or `KRNL_AUTH_TOKENS`. The server sets an HttpOnly session cookie and
returns you to the page or request you opened.

A browser stays signed in until 30 days after it was last used, and through a restart. Changing or
removing a token signs out the browsers that used it when the core next starts, and the same form asks
for the new one. Desktop devices keep their own tokens.

You can also sign in at `https://krnl.example.com/auth/sign-in`. Scripts and agents send
the token itself as `Authorization: Bearer <token>`.

## 8. Move your laptop's workspaces to the server

A move copies the **whole local database**: every workspace in the desktop app's **Local** home, with
their files, history and members. There is no merge.

**The desktop app can do it for you.** Add the server as a home (section 6), signed in as one of its
admins with your own token or an invite, not the admin token. Then, in the Local home, open
**Settings → Your data → Move this home** (or **Move this workspace to…** in the workspace menu) and
choose the server. The app pauses changes on both sides, sends a copy, checks it against the original, and
marks the laptop's copy as moved: it stays read-only from then on. It moves only to a server that holds
no workspace yet, so nothing there is overwritten, and it can bring the home back the same way. If a
move is cut short, Settings shows **A move did not finish** with **Resume**.

The rest of this section does the same by hand, from the command line. A command-line import replaces
whatever the destination held.

### Only one copy may be written to

After a move there are two copies: the one you moved from and the one you moved to. Nothing keeps
them in step. Write to the copy you moved to, and nothing else. Anything written to the old copy
afterwards stays there. A later move in either direction replaces the destination whole, so whatever
was written only there is gone from the live copy (the import keeps the replaced database beside it,
as a file only).

So, for laptop to server: from the moment you export, do not open those workspaces in the Local home
again. Use the server's home.

### What you need on the laptop

`krnl-serve` is not part of the desktop app. Build it from this repository:

```sh
cd krnl && cargo build --release --locked -p krnl-api --bin krnl-serve
# the binary is krnl/target/release/krnl-serve
```

The desktop app's database is `krnl.db` in its data folder:

| System | Database |
|---|---|
| macOS | `~/Library/Application Support/studio.krnl.os/krnl.db` |
| Linux | `~/.local/share/studio.krnl.os/krnl.db` |
| Windows | `%APPDATA%\studio.krnl.os\krnl.db` |

Its key is in the system keychain under the profile `default`, which `--keychain default` reads. On
macOS the keychain may ask whether `krnl-serve` may use the "KRNL OS" item: allow it. On a Linux
desktop with no Secret Service (no GNOME Keyring or KWallet), the app keeps the key in a systemd
credential beside the database instead, and `krnl-serve` cannot read that yet.

### Laptop to server

1. **Quit KRNL OS** (on macOS, Cmd-Q, not only closing the window). Nothing must write to the
   database after the export.
2. **Make a one-off move key.** The export is encrypted with it, so the file is safe to copy and
   neither machine's database key leaves it:

   ```sh
   export KRNL_SNAPSHOT_KEY_HEX=$(openssl rand -hex 32)
   ```

3. **Export.** The commands here use the macOS path; on Linux or Windows use the one from the table.

   ```sh
   krnl-serve snapshot export \
     --db "$HOME/Library/Application Support/studio.krnl.os/krnl.db" --keychain default \
     --out ~/move.krnl
   ```

   It prints one line of JSON with the file's size and SHA-256.
4. **Copy it to the server**, readable by the container's user:

   ```sh
   scp ~/move.krnl root@krnl.example.com:/root/move.krnl
   ssh root@krnl.example.com chmod 644 /root/move.krnl
   ```

5. **Stop the server** if it is running (`docker stop -t 30 krnl && docker rm krnl`). An import
   refuses a database a running core has open.
6. **Import on the server**, giving the owner the server's sign-in. `token|me` is `token|` plus the
   `id` of your entry in the tokens file:

   ```sh
   export KRNL_SNAPSHOT_KEY_HEX=<the move key>
   docker run --rm -v krnl-data:/data -v /root/move.krnl:/move.krnl:ro \
     --env-file /etc/krnl/krnl.env -e KRNL_SNAPSHOT_KEY_HEX \
     krnl-serve:current \
     krnl-serve snapshot import --in /move.krnl --db /data/krnl.db --rebind-owner 'auto:token|me'
   ```

   Quote `'auto:token|me'`: unquoted, the shell takes `|` as a pipe. `auto` finds the laptop's
   sign-in (`local|...`) on its own; if it finds more than one, it names them, and you pass the one
   to move instead of `auto`. The import checks the whole file before it touches `/data/krnl.db`.
   If the volume already held a database, add `--force`: the old one is kept beside it as
   `krnl.db.replaced-...`.
7. **Start the server** as in "Run it for good" (no `KRNL_INIT`), and add it in the desktop app
   (section 6).
8. **Delete the move file** on both machines once the workspaces open on the server.

### Server back to the laptop

1. **Fence the server.** It turns read-only, and stays so across restarts until you take the fence
   down:

   ```sh
   curl -s -H "Authorization: Bearer $KRNL_ADMIN_TOKEN" -d '{"readOnly":true}' \
     https://krnl.example.com/api/admin/fence
   # {"ok":true,"readOnly":true,...}
   ```

   Anyone still using it now sees "This workspace is read-only while it moves to another server."
2. **Export on the server**, with a new move key, while it serves (an export reads one consistent
   moment and needs no stop):

   ```sh
   export KRNL_SNAPSHOT_KEY_HEX=$(openssl rand -hex 32)
   docker exec -u krnl -e KRNL_SNAPSHOT_KEY_HEX="$KRNL_SNAPSHOT_KEY_HEX" krnl \
     krnl-serve snapshot export --db /data/krnl.db --out /data/back.krnl
   docker cp krnl:/data/back.krnl /root/back.krnl
   docker exec -u krnl krnl rm /data/back.krnl
   ```

3. **Stop the server**, or leave it fenced. Do not take the fence down while the laptop is the
   copy in use.
4. **Quit KRNL OS on the laptop**, copy the file down, and import it over the local database. This
   **replaces everything in the Local home**, including any workspace you made there after the first
   move. The replaced database is kept beside it as `krnl.db.replaced-...`.

   ```sh
   scp root@krnl.example.com:/root/back.krnl ~/back.krnl
   export KRNL_SNAPSHOT_KEY_HEX=<the move key>
   krnl-serve snapshot import --in ~/back.krnl \
     --db "$HOME/Library/Application Support/studio.krnl.os/krnl.db" --keychain default \
     --force --rebind-owner 'token|me:local'
   ```

   `local` means this database's own desktop sign-in. Name the server sign-in (`token|me`) rather
   than `auto` here, since a server with more than one person has more than one.
5. **Open KRNL OS.** The workspaces are in the Local home, as the server last had them.

Settings → Export in the app makes a ZIP of one workspace. **Settings → Export → Import a workspace
export**, on any KRNL OS, makes a new workspace from it with you as its owner. That is a copy, not a
move: the other members come in as former members, and keys, codes, connections and other secrets stay
out. The desktop app cannot import into a server's home: open the server in a browser to do that.

## 9. Backups to an S3-compatible bucket

Without a bucket, use [snapshot export and import](#10-upgrades) with your database key.
Both `backup list` and `backup restore` require an S3 backend.

The core can back the database up to any bucket that speaks the S3 API with path-style addresses
and Signature Version 4: Cloudflare R2 (what the Fly.io pilot uses), AWS S3, Backblaze B2, Hetzner
Object Storage, MinIO. Add to `/etc/krnl/krnl.env`:

```sh
KRNL_BLOB_BACKEND=s3
KRNL_S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com
KRNL_S3_REGION=auto
KRNL_S3_BUCKET=krnl-backups
KRNL_S3_PREFIX=workspaces/main
KRNL_S3_ACCESS_KEY_ID=<key id>
KRNL_S3_SECRET_ACCESS_KEY=<secret>
KRNL_BACKUP_INTERVAL_SECS=3600
KRNL_BACKUP_RETAIN=24
```

- For AWS, the endpoint is `https://s3.<region>.amazonaws.com` and `KRNL_S3_REGION` is that region.
  R2 takes `auto`, the default.
- Turning the bucket on also moves stored files' bytes there. From then on the bucket holds your
  files, not only backups, so keep it as long as the workspace.
- Every interval, the core makes a backup if anything changed, other than when a connected device was
  last seen (or if the last one is 24 hours old). It encrypts the backup with the database key,
  uploads it to `<prefix>/backups/`, reads it back and checks it. It keeps the newest
  `KRNL_BACKUP_RETAIN` (24).
- `KRNL_BLOB_DELETE_GRACE_SECS` (7 days by default) must be at least interval × (retain + 1). The
  core refuses to start otherwise. The defaults above fit.
- Give the key access to this bucket only. Use a prefix of its own for each server.

Restart the container to pick the settings up. Then, to list the verified backups:

```sh
docker run --rm --env-file /etc/krnl/krnl.env krnl-serve:current krnl-serve backup list
```

### Restore

Onto the same server, with the core stopped:

```sh
docker stop -t 30 krnl && docker rm krnl
docker run --rm -v krnl-data:/data --env-file /etc/krnl/krnl.env krnl-serve:current \
  krnl-serve backup restore --db /data/krnl.db --force
```

It takes the newest backup that passes every check, or the one `--backup-key` names from
`backup list`. `--force` keeps the replaced database beside it. Then start as in "Run it for good".

Onto a new server with an empty volume: start once with `-e KRNL_RESTORE=1` in place of
`KRNL_INIT=1`, then without it. You need the same database key, bucket and prefix.

## 10. Upgrades

1. Build and load the new image (section 1), tagged by its commit.
2. Take a copy first. The copy uses the server's own key:

   ```sh
   docker exec -u krnl krnl krnl-serve snapshot export --db /data/krnl.db --out /data/pre-upgrade.krnl
   ```

3. Swap the container:

   ```sh
   docker tag krnl-serve:<new commit> krnl-serve:current
   docker stop -t 30 krnl && docker rm krnl
   # then the "Run it for good" command
   docker logs krnl && curl -s https://krnl.example.com/healthz
   ```

The new core updates the database's tables when it opens it, and an older core refuses a database
a newer one has opened. So going back needs the old image **and** the copy from step 2, put on a
volume of its own:

```sh
docker stop -t 30 krnl && docker rm krnl
docker volume create krnl-data-rollback
docker run --rm -v krnl-data:/old:ro -v krnl-data-rollback:/data --env-file /etc/krnl/krnl.env \
  krnl-serve:<old commit> \
  krnl-serve snapshot import --in /old/pre-upgrade.krnl --db /data/krnl.db
# then "Run it for good" with -v krnl-data-rollback:/data and krnl-serve:<old commit>
```

Anything written since the upgrade is lost that way. Delete the copy once the new version has run
for a while.

Upgrade the desktop app too: a much newer server may expect a UI the app does not have.

## Reference

`krnl-serve` takes each setting as a flag or from the environment. The ones this guide uses:

| Flag | Environment | Meaning |
|---|---|---|
| `--db PATH` | `KRNL_DB` | The database file |
| `--key-hex HEX` | `KRNL_DB_KEY_HEX` | The database key, 64 hex digits |
| `--keychain PROFILE` | `KRNL_KEYCHAIN_PROFILE` | Take the key from the system keychain instead (the desktop app's is `default`) |
| `--listen HOST:PORT` | `KRNL_LISTEN` | Where to listen |
| `--auth-mode token` | `KRNL_AUTH_MODE` | Static tokens. `local` is the desktop's mode; `workos` is KRNL Cloud's |
| `--tokens-file FILE` | `KRNL_TOKENS_FILE`, or `KRNL_AUTH_TOKENS` (the JSON itself) | Who may sign in |
| `--public-origin ORIGIN` | `KRNL_PUBLIC_ORIGIN` | The `https://` address people use |
| `--allowed-host HOST` | `KRNL_ALLOWED_HOSTS` (comma separated) | Host names to answer for |
| `--trust-proxy` | `KRNL_TRUST_PROXY=1` | Read callers' addresses from a proxy on loopback |
| `--init` | `KRNL_INIT=1` | Make a new workspace on an empty volume. First start only |
| `--restore` | `KRNL_RESTORE=1` | Restore the newest backup onto an empty volume, then serve. First start only |
| `--backup-interval-secs N` | `KRNL_BACKUP_INTERVAL_SECS` | Back up every N seconds (60 or more). Needs the bucket |
| `--backup-retain N` | `KRNL_BACKUP_RETAIN` | Backups kept (24) |
| `--changes-interval-secs N` | `KRNL_CHANGES_INTERVAL_SECS` | Between backups, send what changed every N seconds (30). `0` sends none |
| `--with-changes` | `KRNL_BACKUP_CHANGES=1` | With `--backup-key`: also restore what changed after that backup |
| (none) | `KRNL_ADMIN_TOKEN` | The admin token |
| (none) | `KRNL_BLOB_BACKEND=s3`, `KRNL_S3_*` | The bucket |
| `--snapshot-key-hex HEX` | `KRNL_SNAPSHOT_KEY_HEX` | `snapshot export` / `import`: the move key |
| `--rebind-owner FROM:TO` | `KRNL_REBIND_OWNER` | `snapshot import`: give the owner their sign-in on this machine |
| `--server URL` | `KRNL_SERVER_URL` | `invite`, `devices`: the running server to call (this machine at `KRNL_LISTEN` by default) |

Commands: `serve` (the default), `snapshot export`, `snapshot import`, `backup list`,
`backup restore`, `auth sign-ins` (who signs in as what), `auth rebind-owner`, `invite create`,
`invite list`, `invite withdraw`, `devices list`, `devices revoke`. The comment at the top
of `krnl/crates/krnl-api/src/bin/krnl-serve.rs` lists every one. `krnl-serve` has no `--help`: run
with `--help`, it starts a server.
