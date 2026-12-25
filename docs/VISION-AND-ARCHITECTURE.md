# KRNL OS — Formal Master Vision, Architecture & Execution Spec

*Formalized 24 Nov 2026 · Canonical north star for all post-v0.1.0 / post-PR #418 work.*

> **North Star:** **KRNL is the kernel, not the apps.**  
> One fast, inspectable Rust engine (`krnl-serve` + `krnl-desktop`) holding structured records, docs, issues, and live agent state — connected to all your AI agents through **One MCP** (`krnl-mcp`), rendered through a **Two-Tier Intelligent UI**, powered by your own machines/subscriptions (`krnld`), and deployable anywhere along your trust/budget ladder (**Local Laptop → Self-Hosted VPS → KRNL Cloud**).

---

## 1. Locked Decisions

| Axis | Locked Decision |
|---|---|
| **Deployment Model** | **Single writer per workspace.** One workspace lives in one home: **Local Laptop** (free, offline SQLCipher), **Self-Hosted VPS** (free, 24/7 headless `krnl-serve`), or **KRNL Cloud** (paid, isolated single-tenant `krnl-serve`). One sidebar in `krnl-desktop` switches cleanly across mixed Local + VPS + Cloud workspaces. |
| **Privacy & Trust** | **Local & VPS:** absolute zero-trust privacy (keys & DB never leave user hardware). **KRNL Cloud:** isolated single-tenant `krnl-serve` + encrypted-at-rest SQLite DB + 1-click `.krnl` eject back to Laptop/VPS anytime (never overpromised as zero-knowledge E2EE). |
| **Cloud Infra (v1 = Bucket A + C)** | **Bucket A (`krnl-serve`):** Fly.io Machines (beta velocity) → packed Hetzner NVMe + Docker + Caddy (flat-bill scale), ~256 MB RAM & 0.5–2 GB hot SSD per workspace (~$1–$2.50/user/mo).<br>**Bucket C (Files & Backups):** Cloudflare R2 (`$0.015/GB/mo`, `$0` egress) for all attachments, Dev Mode screenshots, exports, and continuous encrypted SQLite backups.<br>**Agent Execution (BYO Hardware):** User's own Mac/Linux/VPS via `krnld` using their own Claude/ChatGPT subscriptions ($0 compute cost to KRNL). **Bucket B (`boat.dev` cloud sandboxes)** deferred as an optional future runner add-on. |
| **Source & Licensing** | **Source available (`FSL-1.1-ALv2`)** for Rust core & app (free for any use except a competing product or service; each version becomes Apache 2.0 after two years; contributors sign a CLA) · **MIT** for SDKs, Connector SDK, Templates & Widget Specs · **Proprietary (`ee/` + Cloud Control Plane)** for multi-tenant provisioning, managed OAuth broker, billing, SSO/RBAC/audit logs + Trademark on KRNL OS. |
| **Monetization** | **Solo Cloud ($15–$25/mo):** Always-on isolated `krnl-serve` + R2 storage/backups + 24/7 One MCP + webhooks + 1-click OAuth connectors + mobile access (~85–93% gross margin).<br>**Team Seats ($20–$30/seat/mo):** Shared rooms, Mission Control, Dev Mode, RBAC/SSO, audit logs.<br>**Billing:** Merchant of Record (Paddle / LemonSqueezy / Dodo Payments) for global USD + tax/GST from India. |
| **Authentication** | **Local:** OS keychain / Touch ID (no login). **Self-Hosted VPS:** static admin bearer token + invite tokens (zero external dependency). **KRNL Cloud:** **WorkOS AuthKit** (verified via JWKS JWT inside `krnl-serve` — enterprise SAML/SSO, SCIM, MFA, Google/GitHub login without rolling custom auth). |
| **Intelligent UI** | **Two-Tier (Standalone App Pages + Embedded Widgets):**<br>• **Tier 1 (Default — 90%):** Declarative Kernel Catalog — versioned JSON layout specs (`ui_spec_version: 1`) composed of native Kernel blocks bound by stable `database_id` + `property_id`.<br>• **Tier 2 (Escape Hatch — 10%):** Sandboxed Custom Widgets — strict-CSP iframe bundles (`sandbox="allow-scripts"`, `connect-src 'none'`) talking only through a scoped `krnlWidget` `postMessage` bridge and inheriting Kernel CSS tokens.<br>• Works **both** as standalone pinnable App Pages in Knowledge AND as embedded widgets inside regular docs/views. |
| **Connectors & One MCP** | **Sidecar TypeScript/Node Connector Runner (`packages/connectors`, MIT):** Separate crash-isolated TS/Node process talking to `krnl-serve` strictly over its public HTTP / One MCP API (zero Rust bloat, full npm SDK ecosystem). Ships **Top 5 Built-in Connectors** (`GitHub`, `Gmail`, `Calendar`, `Stripe`, `Webhooks` — 1-click OAuth on Cloud, BYO keys on Local/VPS) + open Connector SDK. **Hard per-workspace auth boundary**; secrets never enter LLM context. |
| **First 100 Payers** | **Solo founders & agent-heavy devs** (Mission Control + Issues + custom agent-built ops trackers like Burn, CRM, Ops). Personal/health trackers emerge cleanly as templates on the same engine. |

---

## 2. Language & Codebase Boundary (Be Smart About Rust)

- **Rust (`krnl/crates/`):** Owns the **single-writer core engine** (`krnl-core`, `krnl-store`, `krnl-docs`, `krnl-api` / `krnl-serve`, `krnl-mcp`, `krnl-keys`, `krnl-desktop`, `krnld`).
  - **Why Rust wins here:** ~15–40 MB idle RAM per workspace, millisecond startup, single static binary for Laptop/VPS/Cloud, encrypted SQLCipher at rest, 85–93% cloud margins.
  - Local, VPS and hosted installations share one Rust core. The web app uses its RPC and live update protocols.
- **TypeScript / React (`hub/src/` + SDKs):** Owns **fast-iterating presentation & glue** — the Kernel UI, Tier 1 Declarative Layout Renderer, Tier 2 Sandboxed Widget Host, Template definitions, and Connector/MCP SDK plugins.

---

## 3. Formal Component Map (Real Repo Crates)

| Binary / Module | Path | Role in the New Architecture |
|---|---|---|
| `krnl-serve` | `krnl/crates/krnl-api/src/bin/krnl-serve.rs` | **Bucket A** — Headless workspace server (SQLCipher + `/api/rpc` + `/api/agent` + WebSockets + UI + R2 blob storage). Runs identically on VPS and KRNL Cloud. |
| `krnl-desktop` | `krnl/crates/krnl-desktop/` | Tauri desktop client. Runs embedded local core for Local workspaces AND connects over HTTPS to remote `krnl-serve` URLs (VPS / KRNL Cloud) in the same sidebar. |
| `krnld` | `krnl/crates/krnld/` | **User Machine Runner** — Runs Claude Code / Codex sessions on user's Mac/Linux/VPS, claims runs from Bucket A, streams live terminal/status back to Bucket A. |
| `krnl-mcp` | `krnl/crates/krnl-mcp/` | **One MCP** — Single scoped MCP gateway with capability discovery (`db_*`, `ui_*`, `issue_*`, `doc_*`, `connector_*`). Enforces strict per-workspace grants. |
| `hub/src/` | `hub/src/` | React + Kernel design system UI, including **Tier 1 Declarative Page Renderer** and **Tier 2 Sandboxed Widget Host (`<iframe>` + `krnlWidget` bridge)**. |

---

## 4. Formal Phase-by-Phase Execution Plan

### Phase 0 — Clean Slate (In Progress Now)
- **Deliverables:**
  1. Run CI on our own workstations for $0, with Blacksmith removed (done).
  2. Complete 6 manual Mac window checks and publish `v0.1.0` standalone desktop app.
  3. Keep all v0.2 P2P sync branches parked (zero active sync workers).
- **Exit Gate:** CI costs $0/push; `v0.1.0` is shipped; main branch is clean.

### Phase 1 — Multi-Home Runtime (`krnl-serve` Production + Mixed Sidebar)
- **Deliverables:**
  1. **Productionize `krnl-serve`:**
     - Bind configurable host/port (`--listen 0.0.0.0:PORT`), `/healthz`, graceful shutdown.
     - Multi-user authentication support (WorkOS / bearer tokens) + per-workspace token scoping.
     - **Cloudflare R2 (S3-compatible) blob adapter** in `krnl-api` so attachments & screenshots bypass local SSD when configured.
     - Automated encrypted SQLite snapshot backup (`VACUUM INTO` → R2) + **1-click `.krnl` workspace export/import** (with writer fencing so moving Laptop ↔ VPS ↔ Cloud is lossless).
     - Official `Dockerfile` + 1-command self-hosted VPS deploy guide.
  2. **Multi-Home Sidebar in `krnl-desktop` & Web UI:**
     - Workspace registry storing `{ id, name, hostType: "local" | "vps" | "cloud", endpointUrl, authRef }`.
     - Clicking any workspace routes `/api/rpc` and WebSockets cleanly to that workspace's `krnl-serve` (local loopback or remote HTTPS).
- **Exit Gate:** The owner runs `Work` headless on his ROG/VPS (with R2 storage) and `Personal` locally on his MacBook **side by side in one KRNL OS sidebar**, and transfers a test workspace Local → VPS → Local with zero data loss.

### Phase 2 — Two-Tier Intelligent UI Engine
- **Deliverables:**
  1. **Data Model (`krnl-store` + `krnl-api`):**
     - Add `uiPages` table (versioned JSON layout document: `specVersion`, `layout`, `bindings[]` keyed by stable `databaseId` + `propertyId`) and `uiWidgets` table (versioned sandboxed widget bundles + declared read/action manifest).
     - Add agent/MCP tools in `krnl-mcp`: `ui_page_create`, `ui_page_update`, `ui_page_get`, `ui_widget_save`, `template_install`, and `ui_guide`, which an agent reads first: every block with its fields, the drawings, a worked example and the templates.
  2. **Tier 1 Renderer (`hub/src/`):**
     - Declarative Kernel Catalog components: `Grid`, `Stack`, `Section`, `Tabs`, `FilterGroup`, `KpiCard`, `ChartBlock`, `DataTable`, `ListView`, `GalleryView`, `BoardView`, `CalendarView`, `TimeView`, `LogBlock`, `FactorsBlock`, `ActionButton`.
     - One table of blocks (`hub/shared/uiBlocks.json`) says what each block takes. The renderer's checks, the core's and the guide agents read all follow it, so a new field is written once.
     - Blocks say what they show and the person's theme says how it looks. A page asks the core for its figures in one question (`uiData:ask`), so a table of any size sends back only what is drawn.
     - An app has a cover (a colour, a drawing and a headline worked out from its data). A project can hold many apps, listed under Apps with their covers.
     - Schema-drift resilience: column renames reflect live; deleted properties render an inline **"Repair binding"** card instead of crashing.
  3. **Tier 2 Sandboxed Widget Host (`hub/src/`):**
     - Strict-CSP `<iframe sandbox="allow-scripts">` with `connect-src 'none'` by default.
     - `krnlWidget` `postMessage` bridge: manifest-checked data reads, core-validated typed actions (with user confirmation gates for sensitive mutations), automatic Kernel CSS variable injection (light + dark mode).
- **Exit Gate:** From a single agent prompt via `krnl-mcp`, an agent creates a typed Database + Tier 1 dashboard + 1 Tier 2 custom widget that looks 100% native in light/dark mode and survives renaming or deleting a column cleanly.

### Phase 3 — Connectors + Dogfood #1 (`burn-tracker@v2`)
- **Deliverables:**
  1. **MIT Node/TS Connector Sidecar (`packages/connectors`, per §1's locked decision):**
     - A separate, crash-isolated Node/TS process that talks to `krnl-serve` only over its public HTTP / One MCP agent API (`db_rows_add`, `db_rows_update`, `db_query`, `post`, `checkin`, `template_install`); no connector code runs inside `krnl-serve`.
     - Scheduled job & webhook runner for always-on hosts (catch-up polling on Local laptop).
     - Encrypted per-workspace connector credential storage in the sidecar (secrets never exposed to MCP/LLM context).
     - **Top 5 Built-in Connectors:** `GitHub` (Actions billing + PRs), `Gmail` (read-only receipt/invoice/overage scanner), `Calendar`, `Stripe`, `Webhooks` — plus **MIT Connector SDK** for external/community connectors.
     - What `krnl-serve` gives the sidecar: rows keyed by `Sync key` (`db_rows_add` with `key_property`, so a replay updates instead of duplicating), idempotent alerts (`post` with a `dedupe_key`, answered `{ id, deduped: true }` on a retry, one per workspace, caller, channel and key), and optimistic updates (`db_rows_update` edits with an `expect` precondition, refused with `conflict` and nothing written when a row changed; an `expect` naming no property, a computed one or a hidden relation is refused with `bad_request`/`forbidden`).
  2. **Dogfood Template #1 — `burn-tracker@v2`** (over a `burn-tracker@v1` install it upgrades in place, keeping every id, row and rename):
     - Databases: `Expenses` (the ledger every connector writes), `Fixed Subscriptions` (Work/Personal, `₹`/`$`, amortized monthly, renewal date, Keep/Audit/Cancel) + `Metered Infra` (GitHub, Vercel, Supabase, etc., MTD spend, EOM projection, Hard Cap status) — named so the sidecar binds all three on first boot from `template_install`.
     - Tier 1 Views: Burn Summary KPIs, Renewal Calendar, Audit Board, Master Table.
     - Tier 2 Widget: Monthly Burn Breakdown & Hard-Cap Runway Gauge.
     - Standing Alerts: 3-day renewal warnings, untracked charge detection, and daily infra spend-spike alerts posted straight to KRNL OS Inbox.
- **Exit Gate:** The owner's own ~25 subscriptions + live GitHub/Vercel/Supabase burn auto-sync daily into his live KRNL OS workspace with zero manual upkeep.

### Phase 4 — KRNL Cloud Beta & Revenue
- **Deliverables:**
  1. **Cloud Control Plane:** Sign-up, WorkOS auth, workspace provisioning API on Fly.io Machines, `*.krnlcloud.app` routed by the control plane's own gateway (dashboard and gateway also on Fly.io, core images in Fly's registry), R2 bucket prefix per workspace, managed OAuth broker for Top 5 connectors.
  2. **Billing:** Merchant of Record integration (Paddle / LemonSqueezy / Dodo Payments) for `$19/mo` Solo Cloud + `$25/seat/mo` Team plans.
  3. **Hosted core (complete):** Since 19 December 2026, `os.krnl.studio` runs `krnl-serve` on Fly.io.
  4. **License update:** Apply `FSL-1.1-ALv2` to core repo + `MIT` to SDKs/templates + proprietary header to Cloud Control Plane & `ee/`.
- **Exit Gate:** First external paying user signs up, gets an isolated `*.krnlcloud.app` `krnl-serve` in <10 seconds, connects Gmail/GitHub in 1 click, connects their local `krnld` runner, and can export their `.krnl` snapshot back to their laptop at any time.

---

## 5. Frozen / Parked Scope (Do Not Touch Until Phase 4 Ships)
- **v0.2 P2P multi-writer CRDT sync (`krnl-sync`)** — parked on branches.
- **Bucket B (`boat.dev` Cloud Agent Sandboxes)** — runner protocol stays compatible; defer product launch until users ask.
- **Canvas Boards** — maintenance only.
- **Companion apps (`what changed?`, `what's true?`)** — keep existing hooks; zero new feature cycles.
- **Hardware Enclave / TEE Cloud** — future Enterprise tier only.
