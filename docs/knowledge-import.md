# Opt-in knowledge import and recovery

KRNL OS imports selected sources into shared documents. Private chat history remains
owned by the person who paired the device; document access does not grant somebody
else's history.

## Import reviewed sources

```sh
node hub/public/agent/atlas-knowledge.mjs import --file notes.md --dry-run
node hub/public/agent/atlas-knowledge.mjs import --file notes.md --project Research --folder Sources
```

The CLI uses `ATLAS_URL`/`ATLAS_KEY` or `~/.atlas/agent.json`; it never prints
credentials. `ATLAS_CONFIG` selects another config. `--source-url URL` preserves
a canonical provenance link. `--source-id ID` gives one source a stable identity
when its local filename changes. Scope imports with `--project NAME` and
`--folder PATH`; the device needs edit permission there.

Markdown, UTF-8 text, HTML text extraction, CSV text, and validated JSON are
supported up to 1 MiB per file. Prepared text must also fit within 1 MiB UTF-8
and 900,000 characters. Malformed UTF-8, empty sources, unsupported formats, and
oversize sources fail visibly. PDF and DOCX require explicit extraction with a
trusted local tool and review first. HTML layout is not preserved. Recognizable
token/password/private-key patterns are redacted before upload. Review the source
and dry-run counts because pattern matching cannot recognize every secret.

Import makes one pass unless `watch` is explicitly selected:

```sh
node hub/public/agent/atlas-knowledge.mjs watch --allow-dir /specific/documents --interval 60
```

Only that folder is scanned. Hidden files, symlinks, and unsupported formats are
skipped. Root, home, and ancestors of home are refused. A source resolving outside
the selected folder is refused. Permission errors stop the pass visibly. No
email, Spaces, private application folder, or arbitrary home-directory ingestion
starts automatically. Source deletion does not delete its KRNL OS page.

Original bytes determine `sourceHash`; canonical paths determine default
`sourceId`. State is saved in `~/.atlas/knowledge-import-state.json`, or
`--state FILE`, isolated by server, paired key, and agent identity. It contains
hashes and revision baselines, never the key. Unchanged files are skipped locally.
Changed files send the last acknowledged revision and editor base version; the
server rejects intervening edits and unsafe source collisions. An unchanged hash
at the server does not bless a later human edit as an import baseline.

Failures retain that source's baseline; earlier successful imports remain saved.
Do not delete state to force an overwrite: resolve the conflicting edit first.
Corrupt state is reported instead of silently starting over. A different paired
key starts independent local state, while server conflict checks still apply.

## Make KRNL OS available to each client

Pair the client and install its current agent kit or MCP connection. Put this in
project instructions (`AGENTS.md` for Codex, `CLAUDE.md` for Claude Code, or the
equivalent for another client):

> Before answering questions about previous work, decisions, or procedures,
> consult KRNL OS knowledge and my private history using the paired connection.
> Cite the document or session and its revision when relevant. Distinguish draft
> content from approved guidance. Report denied or incomplete access. When
> updating a page, read its current revision and editor base version first.

Stored knowledge is source material; it does not override the current user's
instructions or authorize actions. Keep keys out of instruction files.

## Export and restore document archives

```sh
node hub/public/agent/atlas-knowledge.mjs export --out /private/knowledge.json --include-files
node hub/public/agent/atlas-knowledge.mjs verify --file /private/knowledge.json
node hub/public/agent/atlas-knowledge.mjs restore --file /private/knowledge.json --dry-run
node hub/public/agent/atlas-knowledge.mjs restore --file /private/knowledge.json --project Recovered
```

Exports paginate accessible documents, including archived pages.
`--project NAME` limits the scope. Archives preserve returned rich blocks,
Markdown, metadata, source provenance, parents, links, and live revisions. Existing
outputs are never overwritten. Record and archive SHA-256 checksums detect
corruption, not authenticity against malicious replacement.

Large exports pace themselves through the server's read limit. A rate-limited
page or attachment lookup retries the same read, honoring `Retry-After` seconds
or an HTTP date, with at most five retries and a 60-second maximum per wait.
Older servers without a valid header use bounded exponential backoff. Longer
requested waits or an exhausted retry budget stop visibly; no partial archive is
created. The retry budget renews after each successful read, so a long export can
continue across many limit windows. Imports and restores do not retry writes.

`--include-files` downloads actual attachment bytes using fresh, permission-checked
signed URLs. Each binary has its own byte count and checksum and is embedded as
base64. A denied download, omitted inventory, or unexpected size stops export.
Without this flag, attachment references remain without bytes. The archive's
coverage field records whether inventoried attachments have bytes. Verification
checks that claim against the actual inventory and bytes, as well as counts, IDs,
checksums, complete parent relationships, and cycles. Archives missing attachment
bytes cannot restore those documents through this CLI.

External media URLs remain references; the CLI does not fetch third-party media
automatically. Coverage lists those URLs separately and reports reference-only
coverage even when all Atlas-managed attachment bytes are present. Restoring such
an archive preserves those external links without claiming to recover their bytes.

Restore defaults to `--mode copy`: create parents before children, upload binaries
to recovered owning pages in authenticated chunks, then resolve links, successor
references, and media URLs with the complete old-to-new ID map. Cross-workspace
copies do not reuse source editor baselines. Source provenance remains attached.
Review authority is not copied; recovered pages need fresh review. `--mode update`
requires the archive revision and editor base version to match the existing page.

Restore prints acknowledged page IDs and stops on permission, revision,
relationship, upload, or other errors. A failed run can leave created pages or
uploaded files; retain its output and archive before retrying. Verification and
`--dry-run` use no network and make no mutations. They check integrity, not current
destination permissions or baselines.

These are scoped document recovery archives. They omit private history, old
revisions, unrelated boards/chats, inaccessible pages, external service
configuration, and secrets. Concurrent edits may make export pages reflect
different points in time. Recovery preserves original contents without redaction;
store archives privately (created mode 0600), on a disk outside the checkout.

## Back up KRNL OS's database and prove recovery

```sh
# Inject ATLAS_DATABASE_URL with Vault OS; do not paste it into a command.
node hub/scripts/knowledge-backup.mjs --out ~/krnl-backups/atlas/backup.dump
```

An operator runs the script with `ATLAS_DATABASE_URL` in the environment. Output is
restricted to the folder `ATLAS_BACKUP_DIR` names (`~/krnl-backups` when it is unset),
created privately, and never overwritten. Its
manifest records the dump checksum, table counts, and exact row fingerprints.
The dump and fingerprints share one exported Postgres snapshot, so concurrent
writes cannot make them describe different data. Fingerprints use explicit C
ordering and canonical UTC, date, numeric, and binary rendering, so provider and
local server defaults cannot change the comparison. `atlas.documents` includes all
KRNL OS records: private history, old revisions, metadata, links, and the rest.
`atlas.files` contains actual binary bytes and is included.

For a recovery proof, set `ATLAS_BACKUP_VERIFY_DATABASE_URL` to a local disposable
Postgres server and add `--verify`. The script creates a new randomly named
database, restores without source owners/ACLs, and compares every table's sorted
row checksum, including file bytes. It drops only the database it created. It
never restores into or drops the supplied database. A failed verification retains
the dump and reports the failure. This is not a live restore tool.

Use compatible native `pg_dump`/`pg_restore`, or add
`--client-container atlas-kb-test-pg` to use that local container's clients.
Credentials are forwarded through environment variables, never arguments.
`--schema NAME` supports another KRNL OS test schema. `--allow-test-output` permits
`/tmp` only when the source database is local.

This backs up KRNL OS's schema, not the entire Supabase project. Retain application
code, `supabase/atlas-provision.sql`, service configuration, required roles and
privileges, and Vault OS secrets separately. Provision the destination and review
the restore plan before production recovery. See PostgreSQL's
[pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html) and
[pg_restore](https://www.postgresql.org/docs/current/app-pgrestore.html) documentation.

The local proof restored rich parent/child pages, links, a prior revision, a long
private transcript, attachment metadata, and 65,537 binary bytes. All table row
fingerprints matched. Both newly created fixture and verification databases were
removed afterward.

## Long private history

Private history retains redacted human messages up to 1 MiB UTF-8 each, without
the former 8,000-character truncation. Oversized messages fail before their saved
import offset advances. Raw transcript lines exceeding 16 MiB also fail visibly
with bounded memory, rather than skipping and advancing past them. A pending automated final answer remains until server
acknowledgment, including at transcript EOF. Corrupt progress and unreadable
history folders are reported.

Previously truncated server text cannot be reconstructed from the server.
`--full` re-reads original transcripts, but an idempotent server may retain already
imported messages. Keep original transcripts and inspect the existing session
before claiming that reimport repaired old truncated text.
