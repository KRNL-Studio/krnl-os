# GitHub in KRNL OS

A project can have its GitHub repositories connected. On the hosted service, work on GitHub then
shows up where the work is tracked in KRNL OS: on the issue it is for, in the project's changelog, and in what agents know.

## Sign in on the desktop

A workspace owner or admin opens **GitHub** from a project's changelog or settings. There are two
ways in, and both end in the same place: one credential in this computer's keychain that KRNL OS
uses to list, connect and import repositories.

**Sign in to GitHub** (release builds). Choose **Open GitHub** to open the default browser at
`https://github.com/login/device`, enter the code shown in KRNL OS and approve KRNL OS, the
KRNL-Studio organisation's OAuth App. Back in KRNL OS, check the GitHub username and choose **Use
this account** to finish. Choose **Cancel sign-in** to discard the pending approval. A code expires
after up to 15 minutes. KRNL OS asks for the `repo` scope, so it can read (and, for a merge, write)
every repository the account can, private ones included. An organisation that restricts OAuth Apps
hides its repositories until an owner approves KRNL OS: request access on the approval page, or ask
an owner to approve it in the organisation's settings, under third-party (OAuth app) access. KRNL OS asks GitHub for the repositories again as soon as its window is in front, and
**Refresh repositories** does the same at any time.

A build given a GitHub App's Client ID instead (see Build settings) reaches only that App's
installations. Its dialog adds **Install or manage the app on GitHub**: choose **Only select
repositories**, and when GitHub is done and shows the KRNL OS website, close that tab and come back.

**Use a personal access token** (every build, no KRNL OS infrastructure). Choose **Create a
fine-grained token on GitHub**: it opens GitHub's form already filled in with a name, a 90-day expiry
and read-only access to contents, issues, pull requests and metadata. Pick the repository owner and
**Only select repositories**, create the token, paste it into KRNL OS and choose **Save token**.
KRNL OS asks GitHub whose token it is before keeping it, and refuses anything that does not look
like a GitHub token without sending it anywhere. A classic token (`ghp_`) works too, but it reaches
every repository the account can, so prefer a fine-grained one. When the token expires or is
revoked, the dialog says so and asks for a new one. An organisation may need to approve a
fine-grained token before it can read private repositories.

Either way, only the repositories both GitHub and the credential allow appear. Select **Connect**
beside a repository to link it to the project. KRNL OS looks for merges from the last 30 days that
may finish an issue. **Import open issues** copies issues once and skips ones already imported. If
GitHub revokes access before the app can save a link or an imported page, that write stops. A
repository connected with one kind of sign-in is read with the same kind: after switching, disconnect
it and connect it again.

The desktop keeps one account's credential (an expiring token pair from the sign-in, or the token you pasted) in
the system keychain for this local profile, tied to the database's canonical path. A database opened
at a new path needs a new sign-in. You may be prompted to unlock the keychain or allow access. On
Linux this requires Secret Service. The credential never reaches the page's storage, the logs, MCP or
an export: the window sends it to the core once, and from then on only the core speaks to GitHub.
**Disconnect account** removes it for every project in this profile. The connected repositories and
imported issues stay. To change accounts, disconnect the current one first. You can also revoke
KRNL OS under **Settings → Applications → Authorized OAuth Apps**, or delete the token under
**Settings → Developer settings → Personal access tokens**.

The sign-in's access token lasts 8 hours. The core renews it with the refresh token a minute before
it runs out, and keeps the new pair in the keychain in place of the old (GitHub accepts a refresh
token once). No client secret is involved: GitHub does not ask for one to refresh a token that
Device Flow issued ([OAuth Apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)).
The refresh token lapses after 6 months unused; then the dialog asks for a new sign-in.

### Live updates on the desktop

A laptop has no public address, so GitHub cannot send it webhooks. Instead, while KRNL OS is open,
the core asks GitHub itself what changed in each connected repository, with the same sign-in
(`krnl/crates/krnl-api/src/functions/github_poll.rs`). It reads pull requests, new commits on the
default branch and on pull request branches, check status for the open pull requests that issues
link to, and releases. It writes each change as the webhook delivery GitHub would have sent and
hands it to the webhook's own code, so the desktop gets the same links, moves, changelog entries and
strays as the hosted app, and the **Move issues when pull requests open and merge** switch works the
same way. A repository connected on the desktop starts with it on, as on the hosted app; one
connected before the poller existed keeps it off until someone turns it on.

- **When.** About every two minutes for a repository with something going on, up to every 16
  minutes for a quiet one. **Check GitHub now** in the GitHub dialog asks at once. Connecting a
  repository or signing in does too.
- **Politely.** Every list is asked for with the ETag GitHub last gave, and GitHub does not count an
  unchanged answer against the rate limit. When GitHub says the limit is reached, or sends
  `Retry-After`, the poller waits until then; with fewer than 100 requests left in the hour it leaves
  the rest to you. When GitHub does not answer (offline, or a 5xx), it backs off from one minute to
  30. Any other refusal (a 404, a 409, a 422) is an error on that repository alone, shown on it and
  tried again in 15 minutes, while the others carry on. A new, empty repository is not an error.
  After 10 minutes with no KRNL OS window in front it checks only every 30 minutes, and it catches
  up at once when a window is back. Each check takes the repositories that have waited longest
  first, so every one comes round. One check of a repository reads up to 150 pull requests, 100
  commits and 30 releases, so only a half hour busier than that loses its oldest changes.
  It asks GitHub without holding the device's GitHub sign-in, so the GitHub dialog never waits on it.
- **Never twice.** Each change has a delivery id made from what changed, and the webhook code ignores
  one it has seen, so a poll repeated after a crash or restart changes nothing. What the poller
  remembers (ETags, the pull requests and releases it has seen, how far each pull request branch's
  commits were delivered, so a failed read is read again) stays in the database's `meta` table
  on this device and never syncs. A hosted core with the App's settings gets webhooks and has no
  poller.
- **What it reads first.** A repository's first poll reads what happened since it was connected, at
  most a day back. Pull requests merged before then stay suggestions to accept or dismiss.
- **Shown.** The GitHub dialog says when each repository was last checked, what went wrong, and why
  checking is paused.
- **Limits.** A fine-grained token cannot read the Checks API, so with a token the poller reads commit
  statuses instead (GitHub Actions results appear only through the App's sign-in). It switches only
  when GitHub says the Checks API is not accessible to the sign-in. Strays are read
  for the repositories an already connected installation or token owner reaches, the first 100 of
  them, ten per round. A push that leaves more than 100 new commits on the default branch between
  two polls links only the newest 100. A poll reads at most 150 updated pull requests: after a long
  time closed on a busy repository, older updates are skipped until that pull request changes again.
  A desktop core built before the poller still says merges will
  not move issues, and each person can dismiss that notice per project.

Multi-device GitHub writes are pending: on a device that syncs through a workspace authority, the
poller's writes are refused and the dialog says so.

**Known gap: the browser after installing a GitHub App** (a build given a GitHub App's Client ID
only; KRNL OS's own OAuth App installs nothing). The App asks for user authorisation during
installation, so GitHub always sends the browser on to the App's callback URL,
`https://os.krnl.studio/api/github/setup`. A desktop install carries no hosted setup cookie, so that
page sends the browser to the KRNL OS website. GitHub has no per-request redirect, and changing what
the hosted page answers would mean changing the frozen legacy backend that serves os.krnl.studio
until the Fly.io cutover. For now the dialog tells the person to close that tab, and the repository
list refreshes when the window comes back to the front. The fix, after the cutover: let the core's
`/api/github/setup` answer a request with no setup cookie with a short page that says the
installation is done and to go back to KRNL OS. A token sign-in never installs the App, so it never
meets this.

### Build settings

Every desktop build signs in with KRNL OS's own OAuth App, whose public Client ID is built in
(`DEFAULT_CLIENT_ID` in `krnl/crates/krnl-api/src/functions/github_device.rs`). The app is
registered on the KRNL-Studio organisation with **Enable Device Flow** ticked and **Expire user
access tokens** on. Its homepage and callback URL are `https://os.krnl.studio/`; Device Flow uses
neither. It has no client secret in use anywhere.

Releases always use that built-in app. The release workflow does not read a
`KRNL_GITHUB_APP_CLIENT_ID` repository variable, so a leftover one cannot swap it, and a test
(`krnl/tools/check-release-version.test.mjs`) fails if any workflow passes it. To sign in with
another app in your own build, set `KRNL_GITHUB_APP_CLIENT_ID` in the environment when you compile.
A GitHub App's Client ID (`Iv…`) reaches only that App's installations, and `KRNL_GITHUB_APP_SLUG`
(default `atlas-krnl`) names its install page. An OAuth App's (`Ov…`) reaches what the account can,
as KRNL OS's own does. Whichever app it is, its owner must tick **Enable Device Flow**, or every
sign-in fails with "Device Flow is turned off". A GitHub App must also be public (**Advanced → Make
public**) for anyone outside its owner account to authorise or install it.

To check the dialog against a stand-in for GitHub, build `krnl-serve` with
`--features github-stub` and start it with `--github-stub http://127.0.0.1:PORT` (and
`--github-stub-client-id ID` to offer the app's sign-in: an `Iv…` ID behaves as a GitHub App, any other as an OAuth App). It keeps the credential in memory and sends
GitHub's requests to `PORT/web` and `PORT/api`. The desktop app refuses to compile with that feature.

### Why these two ways (decided 2026-12-04)

A local app has no public address, so GitHub cannot call it back. We compared four ways in, against
GitHub's documentation on that date:

| Way in | Setup for someone who builds their own copy | Repository scope | Expiry | KRNL OS infrastructure |
|---|---|---|---|---|
| Device Flow on KRNL OS's App | None, once the App is public and Device Flow is on | The App's installation, and only the repositories chosen there | Access 8 hours, refresh 6 months, renewed by the core | The App registration (no server) |
| Fine-grained personal access token | Create one token on a pre-filled form | Exactly the repositories picked, read-only | Up to 366 days or none, as the person or their organisation chooses | None |
| The person's own App (manifest flow) | Register an App, keep its private key, install it | As an App | As an App | None, but needs a callback the laptop does not have, and a private key on the laptop |
| `gh` CLI's stored token | Install and sign in to `gh` | Everything `gh` was granted (`repo` reaches every private repository) | Until revoked | None |

- **Device Flow on KRNL OS's App stays the one-click path.** It needs only the public Client ID, no
  secret and no callback ([Device Flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token),
  [refreshing tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)).
  Its limits: it must be enabled on the App, and a private App can only be authorised by its owner
  account's members and installed on that account
  ([public or private](https://docs.github.com/en/apps/creating-github-apps/setting-up-a-github-app/making-a-github-app-public-or-private)).
  `github.com/apps/atlas-krnl` answered 404 to an anonymous visitor on 2026-12-04, which is what a
  private App does. A build without the Client ID cannot offer it at all.

**Update 2026-12-08: KRNL OS's own OAuth App.** Rohit registered an OAuth App on the KRNL-Studio
organisation for Device Flow, with expiring user tokens, and its Client ID is now built in, so every
build offers one-click sign-in with nothing to set. The trade-off against the GitHub App above: an
OAuth App cannot be limited to chosen repositories. Its `repo` scope reaches every repository the
account can, as a classic token does, and an organisation that restricts OAuth Apps must approve it.
Expiry and refresh work as for the App (8 hours, then 6 months), with no secret. A build made
outside the release workflow can still be given a GitHub App's Client ID to get per-repository installs.
- **A fine-grained token is the path that always works.** It needs nothing from KRNL OS, so a copy
  built on any computer can connect today. (A server core without the hosted App settings below still
  cannot: only the desktop has a keychain for one person's token.) It is scoped to one owner and the
  repositories picked, read-only, and GitHub can pre-fill its form
  ([personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)).
  Every call the desktop makes works with one: `/user`, `/user/repos`, and a repository's pulls,
  issues and releases ([endpoints for fine-grained tokens](https://docs.github.com/en/rest/authentication/endpoints-available-for-fine-grained-personal-access-tokens)).
  It does not list App installations, so a repository reached by token is stored under its owner's
  account: `installationId` is the owner's GitHub account id, negated. A negative id is never an App
  installation, and one owner still belongs to one workspace. A hosted or Cloud core that serves an
  exported desktop workspace skips those rows when it lists repositories, and asks for that
  repository to be connected again before importing from it. The Checks API is not open to
  fine-grained tokens; a poller should read commit statuses there, or use the App's token.
- **The manifest flow is rejected for the desktop.** It hands back a private key and a webhook secret
  the laptop would have to guard, needs a redirect to finish, and still gives no webhooks without a
  public address ([manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)).
  It suits a self-run server with a public address, which already has the hosted setup below.
- **The `gh` CLI's token is rejected.** It is another program's credential, it is usually scoped to
  every private repository, and many people do not have `gh` installed.

Neither way gives webhooks: a laptop has no public address. Live pull request status on the desktop
comes from polling with the same credential (`Device::with_credential` in
`krnl/crates/krnl-api/src/functions/github_device.rs` is the one way to it; see "Live updates on the
desktop" above). Later, KRNL Cloud's
managed OAuth broker can sign people in with the App's web flow and relay its webhooks to a desktop;
both ways here stay, for people who do not use Cloud.

## What v1 does on the hosted service

1. **Connect.** KRNL OS is a GitHub App. An owner or admin installs it on a GitHub account or
   organisation from KRNL OS (Project settings → GitHub → Connect), choosing which repositories it may
   see. Each project then picks one or more of those repositories.
2. **Link work to issues.** A pull request or commit that names an issue key (`LAU-12`) in its
   branch, title, body or message is linked to that issue. The issue shows its pull requests (state,
   checks, author, branch) and recent commits. A key only links within projects connected to that
   repository, so `LAU-12` in someone else's repository links nothing.
3. **Move issues along.** Per project, off or on, and only for the issues a pull request says it
   finishes: a key in its branch name, at the start of its title (`LAU-12: …`, `LAU-12 LAU-13 …`), or
   after "Closes", "Fixes" or "Resolves" in its title or body. Opening (or marking ready) such a pull
   request moves the issue to In progress, and merging it moves the issue to Done. "Part of LAU-12" or
   "Refs LAU-12" anywhere, and any other mention, only link it: the activity says merging will not
   close it, and its status stays. "Part of" wins over the branch, so work on a claimed issue's branch
   can still land in parts. An issue whose description has a "Done when" list goes to In review on
   merge instead of Done, since a merge does not prove the list is met; the activity names the pull
   request and asks for the list to be confirmed, and the issue's creator hears. Closing a pull
   request without a merge changes nothing. Each move is written on the issue's activity, saying it
   came from GitHub and which pull request did it. A person's later change always wins: KRNL OS never
   moves an issue back.
4. **Changelog.** A published release becomes an entry in the project's changelog: its name, tag,
   notes, and the KRNL OS issues finished by pull requests merged since the previous release (not the
   ones a pull request was only part of, or mentioned).
5. **Import issues once.** A repository's open GitHub issues can be copied into the project, each
   keeping a link to the original. Nothing is synced afterwards (see below).
6. **Agents.** `projects` and `issue` say which repositories a project has, with the
   default branch, so an agent working an issue knows where its code is.
7. **When merges move nothing (KOB-128).** In a workspace with the App installed, a project with no
   repository connected (or with moving issues off for every one) says so above its issues list and on
   each issue page: "Merges won't move these issues. Connect a repository." Owners and admins get
   Connect, and "Not a code project", which stops asking. Claiming an issue in such a project, and
   `checkin` for the issues an agent holds, tell the agent to set the status itself after the merge.
   A pull request in a repository the App can see but no project is connected to, naming an issue,
   shows on that issue's project for owners and admins: "PR #187 in rohit3a/krnl-os mentions KOB-44,
   but this repository isn't connected to KRNL OS Build", with Connect and Dismiss. When a repository
   is first connected, KRNL OS reads the pull requests it merged in the last 30 days, and each one that
   says it finishes an issue here that is still open becomes a suggestion. Nothing moves until someone
   who can edit issues accepts it; accepting links the pull request and moves the issue as the merge
   would have (Done, or In review with a "Done when" list). Dismissing drops it.

## What v1 leaves out, and why

- **Two-way issue sync.** Two trackers kept in step disagree about status, assignees, labels and
  comments, and each side's edits loop through the other. KRNL OS is where issues are tracked; GitHub
  is where code lands. The import is a one-time move.
- **Writing to GitHub** (comments, labels, closing issues). v1 only reads. The App asks for read
  permissions only, so connecting it cannot change a repository.
- **GitHub Enterprise Server.** github.com only.

## How it works

- **Connecting.** Connect sends the owner to GitHub's install page with a signed, short-lived
  `state` naming the workspace, the person and the project. GitHub signs them in during the install
  and returns to `/api/github/setup` with the installation id and a one-time code. KRNL OS checks the
  state, trades the code for a token that speaks as that person, and connects the installation only
  if GitHub lists it among theirs. Without that check, anyone could claim another account's
  installation by its id. The person's token is used once and not kept. One installation belongs
  to one workspace.
- **Webhooks** arrive at `/api/github/webhook`. KRNL OS checks the `X-Hub-Signature-256` HMAC
  against the App's webhook secret before reading anything, ignores a delivery id it has seen, and
  acts only for repositories linked to a project. Events: `pull_request`, `push`, `release`,
  `check_suite`, `installation`, `installation_repositories`.
- **Reading GitHub** (repository lists, the import, checks) uses an installation token: a ten-minute
  token GitHub issues for a JWT signed with the App's private key. Tokens are never stored.
- **Access.** Linked pull requests and commits are shown to whoever can see the issue. Connecting
  and choosing repositories needs an owner or admin.
- **Moves.** A move GitHub makes is written on the issue's activity with no member as its author,
  marked as GitHub's (`issueActivity.github`), naming the person on GitHub and linking the pull
  request. Agents read it as "priya on GitHub".

New tables: `githubInstallations`, `githubRepos` (a repository linked to a project, with its
automation switch), `githubLinks` (a pull request or commit linked to an issue), `githubDeliveries`
(seen delivery ids, kept a week), `changelogEntries`, `githubStrays` (the latest pull request from
an unconnected repository that named a project's issue) and `githubProposals` (what connecting a
repository found, waiting for a person).

## Setting it up (once, by Rohit)

1. GitHub → Settings → Developer settings → GitHub Apps → **New GitHub App**.
   - Name: `Atlas (krnl)` or similar. Homepage: `https://os.krnl.studio`.
   - Callback URL: `https://os.krnl.studio/api/github/setup`. Tick **Request user
     authorization (OAuth) during installation** (GitHub then sends people to the callback URL
     after installing, so the Setup URL is not used). Leave **Expire user authorization tokens**
     on.
   - Webhook URL: `https://os.krnl.studio/api/github/webhook`. Webhook secret: a long random
     string.
   - Repository permissions, all **Read-only**: Contents, Metadata, Pull requests, Issues, Checks.
   - Subscribe to events: Pull request, Push, Release, Check suite.
   - Where can it be installed: **Any account** (or only this account, for now).
2. After creating it, note the **App ID**, the **Client ID** and the **slug** (from its public
   URL), **generate a client secret**, and **generate a private key** (a `.pem` download).
3. Store them in Vault OS, project Atlas: `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`,
   `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY` (the whole `.pem`) and
   `GITHUB_WEBHOOK_SECRET`. Set the same six on Vercel (Production), then deploy.

Until those are set, Project settings shows GitHub as not configured, and nothing else changes.
