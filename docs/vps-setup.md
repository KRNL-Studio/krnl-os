# KRNL OS on your own server, in one command

One command puts KRNL OS on a fresh Linux server, with TLS: `krnl/deploy/vps/setup.sh`. This page says
what the server needs first, what the script does, and how to update, back up and move it.

To do each step by hand instead, or to move a workspace from your laptop to the server, see
[vps.md](vps.md). For Fly.io, see [fly.md](fly.md).

## What the server needs

- **Linux on x86-64 with Docker and Docker Compose v2.** On Ubuntu 24.04 or Debian:

  ```
  sudo apt-get install -y docker.io docker-compose-v2 git curl
  ```

- **A few hundred MB of memory.** The script fetches the finished image of the release, so nothing is
  compiled on your server. To build it yourself instead, see [Building it yourself](#building-it-yourself).
- **For the bundled Caddy**, point a domain at the server and open ports 80 and 443. Caddy gets
  the certificate on the first start. For a private server see [Tailscale Serve](#tailscale-serve).

The script checks Docker, Compose and curl. When it has to build, it also checks BuildKit and memory.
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

Then it fetches the release's image, starts a new workspace once with `KRNL_INIT=1`, starts it
again without it, waits for `/healthz` to answer ready, and starts Caddy. It installs nothing and prints
no secret.

Options: `--no-caddy` when the server's own proxy already terminates TLS (point it at `127.0.0.1:8080`),
`--image` to run another image, `--build` to compile this checkout, `-h` for the rest.

## Building it yourself

The finished images are `ghcr.io/krnl-studio/krnl-os-server:<version>`, built from the release's commit
by the last job of `.github/workflows/krnl-release.yml`, about half an hour after the desktop app is out.
Compile it on your server when you want to run your own changes, or on ARM, which has no finished image yet:

```
sudo apt-get install -y docker-buildx
sudo krnl/deploy/vps/setup.sh --domain krnl.example.com --build
```

- **It needs about 5 GiB of memory and swap together.** Compiling peaks at about 3.1 GB, and the system
  needs room beside it. With too little, the whole server can stop answering, so the script checks first.
  Add swap, or build on another machine, push the image to a registry and pass `--image`:

  ```
  sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
  ```
- **It needs BuildKit.** Ubuntu's `docker.io` does not bring it, so install `docker-buildx`. With Docker's own
  packages, the names are `docker-buildx-plugin` and `docker-compose-plugin`.

The script also builds when it cannot fetch the finished image, and says so. A server that already runs an
image built there keeps building on later runs. To change it to the finished one, pass `--image` with its name.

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

You can bookmark a workspace page directly. A browser stays signed in until 30 days after it was last
used, and through restarts and updates. To sign out every browser that used a token, change that token in
`krnl.env` and run `docker compose --project-directory /srv/krnl up -d krnl`.

If the address answers `Wrong host`, the name in it is not the one the server was set up with. Run
`setup.sh` again with `--domain` and the name you use. Behind your own proxy, check that it passes on the
`Host` header.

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

The run fetches the new release's image, and keeps `krnl.env` and the existing workspace. Repeat any
proxy options. If you use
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
