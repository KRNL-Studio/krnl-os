# Hosting KRNL OS

The desktop, a server you run and the hosted app use the same Rust core. On a server,
`krnl-serve` serves the React build, API and live updates from one origin. Each instance
needs a persistent encrypted database, its key and a backup plan.

- [Set up a Linux server](vps-setup.md) with Docker and Caddy.
- [Run the server by hand](vps.md) or move a workspace between machines.
- [Deploy on Fly.io](fly.md) with a volume, R2 file storage and encrypted backups.
- [Run a local development instance](../CONTRIBUTING.md#build-and-run) with a test identity.

Keep test builds on loopback. Use the production build and HTTPS for a shared server.
Keep keys separate from backups and test restoration on a fresh volume.
