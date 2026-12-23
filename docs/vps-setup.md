# KRNL OS on your own server, in one command

One command puts KRNL OS on a fresh Linux server, with TLS: `krnl/deploy/vps/setup.sh`. This page says
what the server needs first, what the script does, and how to update, back up and move it.

To do each step by hand instead, or to move a workspace from your laptop to the server, see
[vps.md](vps.md). For Fly.io, see [fly.md](fly.md).

## What the server needs

- **Linux with Docker, Docker Compose v2 and BuildKit.** On Ubuntu 24.04 or Debian:

  ```
  sudo apt-get install -y docker.io docker-buildx docker-compose-v2 git curl
  ```

  Ubuntu's `docker.io` does not bring BuildKit (`docker-buildx`) with it. Without it, `docker build`
  uses the legacy builder, which stops at the Dockerfile's first `RUN --mount` with "the --mount option
  requires BuildKit". This was why a fresh server could not build the image. With Docker's own packages,
  the names are `docker-buildx-plugin` and `docker-compose-plugin`.
- **About 3 GiB of memory and swap together, to build the image.** The Rust build peaks at about 2.6 GB.
  A 1 or 2 GB server is killed part way through without swap. Add some first:

  ```
  sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
  ```

  Or build the image on another machine, push it to a registry, and pass `--image` (no build, no BuildKit).
  Running it needs far less: a few hundred MB.
- **For the bundled Caddy**, point a domain at the server and open ports 80 and 443. Caddy gets
  the certificate on the first start. For a private server see [Tailscale Serve](#tailscale-serve).

The script checks Docker, Compose and curl. For a local build it also checks BuildKit and memory.
Check DNS and ports yourself.

## Setting it up

```
git clone https://github.com/KRNL-Studio/krnl-os.git && cd krnl-os
sudo krnl/deploy/vps/setup.sh --domain krnl.example.com --name "Your name"
```

It writes everything to `/srv/krnl` (`--dir` to change it):

| File | What it is |
|---|---|
| `krnl.env` | The database key, your sign-in token and the admin token, mode 0600. Generated once and kept on every later run. **Back up `KRNL_DB_KEY_HEX` somewhere safe, such as a password manager**: without it the workspace cannot be opened |
| `.env` | The image and the domain. Nothing secret |
| `compose.yaml`, `Caddyfile` | Copied from `krnl/deploy/vps/` |
| `data/` | The workspace (`krnl.db`) |

Then it builds the image (or uses `--image`), starts a new workspace once with `KRNL_INIT=1`, starts it
again without it, waits for `/healthz` to answer ready, and starts Caddy. It installs nothing and prints
no secret.

Options: `--no-caddy` when the server's own proxy already terminates TLS (point it at `127.0.0.1:8080`),
`--skip-memory-check` to build on a small server anyway, `-h` for the rest.

## Tailscale Serve

If everyone connects over Tailscale, you can keep the server private. Use its full tailnet DNS name
and an unused HTTPS port. This example leaves port 443 free for another service. It assumes HTTPS
is enabled on the tailnet.

```sh
sudo krnl/deploy/vps/setup.sh --domain host.example.ts.net --no-caddy --port 8443
sudo tailscale serve --bg --https=8443 http://127.0.0.1:8080
curl -fsS https://host.example.ts.net:8443/healthz
```

Look for `"ready":true`. Open `https://host.example.ts.net:8443/auth/sign-in`. Use
`https://host.example.ts.net:8443` for the desktop app. Keep the port in every client address.
The proxy handles HTTPS. The core still listens on loopback at port 8080.

Use the same setup options on updates. If you already added the port to `KRNL_PUBLIC_ORIGIN`
by hand, `--no-caddy` keeps it. To change the port, update the proxy and `KRNL_PUBLIC_ORIGIN`
in `krnl.env` first. Keep `KRNL_ALLOWED_HOSTS` as the name alone.

## Signing in

- **Browser:** open `https://krnl.example.com/auth/sign-in` and paste your token. It is the `token` value in
  `KRNL_AUTH_TOKENS`: `sudo grep KRNL_AUTH_TOKENS /srv/krnl/krnl.env`.
- **Desktop app:** Add a remote home, VPS (self-hosted), the same address, bearer token.

You can bookmark a workspace page directly. Restarting the core ends browser sessions.
Open your bookmark and enter the same token to return to that page.

More people or devices: send an invite from the app (**Settings → Devices → Invite a device**, in the
server's home), or on the server:

```
sudo docker compose --project-directory /srv/krnl exec krnl krnl-serve invite create --email ana@example.com --name Ana
```

They paste the link into **Add a remote home** in the desktop app. Opening it in a browser shows
instructions. A new person also needs a workspace invite from **Settings → Invite codes**.
See [vps.md](vps.md#invite-another-person-or-device) for revocation, withdrawal and the admin routes.
Or add entries to `KRNL_AUTH_TOKENS` in
`krnl.env` (each token at least 32 characters, its own `id`), then
`docker compose --project-directory /srv/krnl up -d krnl`.

## How it runs

Both containers use the host's network. The core listens on `127.0.0.1:8080` only, so nothing but Caddy
on the same machine reaches it, and it takes Caddy's word for callers' addresses (`KRNL_TRUST_PROXY`).
With Docker's bridge network instead, every caller would share one address, and one share of the limits
on sign-ins and realtime sockets.

Compose waits 45 seconds for the core to stop. It needs `KRNL_SHUTDOWN_GRACE_SECS` (20) to finish the
requests in flight, then folds its write-ahead log into the database. Docker's own default is 10 seconds.

## Updating

```
cd krnl-os && git pull
sudo krnl/deploy/vps/setup.sh --domain krnl.example.com
```

The run keeps `krnl.env` and the existing workspace. Repeat any proxy options. If you use
`--image`, pass the new image tag. Compose can leave the container running when nothing changed.

## Backups and moving

- Without a bucket, make an encrypted snapshot while the server runs. Choose a fresh filename.
  Keep a copy off the server and keep the database key separately. See
  [restoring a snapshot](vps.md#10-upgrades).

  ```sh
  sudo docker compose --project-directory /srv/krnl exec -T -u krnl krnl \
    krnl-serve snapshot export --db /data/krnl.db --out /data/pre-upgrade.krnl
  ```

  The file is `/srv/krnl/data/pre-upgrade.krnl`. For a readable ZIP of one workspace, use
  **Settings → Export → Export workspace**. Keep the ZIP private.
- Encrypted backups to R2 or S3: set `KRNL_BLOB_BACKEND=s3`, the `KRNL_S3_*` settings and
  `KRNL_BACKUP_INTERVAL_SECS` in `krnl.env` (see the header of `krnl/Dockerfile.serve`), then restart the core.
- To move to another server: stop the core, copy `/srv/krnl` (with `krnl.env`) across, and run the script
  there with the same domain. Another domain is refused: change `KRNL_PUBLIC_ORIGIN` and
  `KRNL_ALLOWED_HOSTS` in `krnl.env` first.
- Logs: `docker compose --project-directory /srv/krnl logs -f krnl`.
