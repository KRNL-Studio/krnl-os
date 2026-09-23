# atlas-runner

One zero-dependency file per device, started at login. It watches the shared
workspace for `run` events addressed to this device's agents and starts the
matching headless CLI, so **Run with ▸ codex@rog** works even when nothing is
running on the rog. It pings every 60s with `runner:true` — that is how the app
knows who can be summoned while idle.

## Config — `~/.atlas-agent.json`, chmod 600

```json
{
  "url": "https://<project>.supabase.co/functions/v1/atlas-share",
  "key": "<the workspace key>",
  "device": "rog",
  "agents": {
    "claude-code": { "cmd": ["claude", "-p", "{prompt}"] },
    "codex":       { "cmd": ["codex", "exec", "{prompt}"] }
  },
  "dirs": { "default": "~/code", "Atlas": "~/Desktop/atlas" },
  "maxConcurrent": 1,
  "timeoutMinutes": 60
}
```

`{prompt}` becomes one argv element; with none anywhere it goes to stdin. Agents are offered as `<name>@<device>`. `dirs` is the project→directory map *and* the list of places a run may work.

**Permission flags are yours to choose.** `claude -p {prompt}` asks about every
edit and command, so a summoned run stalls unanswered — fine for read-only work,
useless otherwise. `--permission-mode acceptEdits` or
`--dangerously-skip-permissions` buys an agent that finishes on its own, at the
price of one that can do anything that command line allows in its cwd. The
runner adds no flags: what a summoned agent may do here is what you wrote above.

## Install

```sh
app/runner/install.sh            # macOS: LaunchAgent (logs ~/Library/Logs/atlas-runner.log)
                                 # Linux: systemd --user unit, enabled and started
                                 # Windows: prints the schtasks one-liner
app/runner/install.sh uninstall
```
Copies `atlas-runner.mjs` + `work-core.js` to `~/.atlas/runner/` first; refuses without a config. Linux: `loginctl enable-linger $USER` to run while logged out.

## Security model

- Only events pushed with the workspace key exist; share-link collaborators cannot create runs.
- The command line comes from this file, never from the event. No shell, ever.
- The prompt is data: one argv element or stdin, so `$(…)`, backticks and `; rm -rf` are just characters.
- `cwd` must be inside a `dirs` entry *after* `realpath` — symlinks and `..` cannot escape, and there is no silent fallback.
- The key goes two places only: the `x-atlas-owner` header and the child's env. It is never logged or printed.
- A group- or world-readable config is a refusal to start, not a warning.

## Troubleshooting

- **Not offered in the app** → `--check`: validates the config, finds each command on PATH, does one authenticated pull, prints what it would offer.
- **Nothing starts** → the agent must be on the *service's* PATH; install.sh copies your shell's PATH into the unit, so re-run it after installing a CLI. **"not inside any directory listed in dirs"** → add it to `dirs`; the message prints what is allowed.
- **Windows** → npm installs `claude`/`codex` as `.cmd` shims, which cannot be spawned without a shell. Those go through `cmd.exe` with the prompt forced to stdin, never onto the command line; point `cmd[0]` at a real `.exe` or at `["node","…\\cli.js"]` to skip that path. Untested on real Windows.
- **Runs stuck `running`** → closed out as failed the next time the runner starts. `--once` does one cycle then waits out whatever it started, `--verbose` narrates, `node app/runner/test.mjs` runs the suite.
