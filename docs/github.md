# GitHub in KRNL OS

A project can have its GitHub repositories connected. On the hosted service, work on GitHub then
shows up where the work is tracked in KRNL OS: on the issue it is for, in the project's changelog, and in what agents know.

## Sign in on the desktop

A workspace owner or admin can open **GitHub** from a project's changelog or settings and choose
**Sign in to GitHub**. Choose **Open GitHub** to open the default browser at
`https://github.com/login/device`, enter the code shown in KRNL OS and approve the KRNL OS GitHub
App. Back in KRNL OS, check the GitHub username and choose **Use this account** to finish.
Choose **Cancel sign-in** to discard the pending approval. A code expires after up to 15 minutes.

The desktop saves one account's expiring access and refresh tokens together in the system keychain
for this local profile. The entry is tied to the database's canonical path. A database opened at a
new path needs a new sign-in. You may be prompted to unlock the keychain or allow access. On Linux
this requires Secret Service. **Disconnect account** removes the local sign-in for every project in this
profile. The connected repositories and previously imported issues stay. To change accounts,
disconnect the current one first. You can also revoke the authorisation in GitHub under
**Settings → Applications → Authorized GitHub Apps**.

After signing in, select **Install or manage the app on GitHub** if the App is missing or needs
access to more repositories. Choose **Only select repositories**, then return to KRNL OS and select
**Refresh repositories**. Only the repositories both GitHub and your account allow appear. Select
**Connect** beside a repository to link it to the project. KRNL OS looks for merges from the last
30 days that may finish an issue. **Import open issues** copies issues once and skips ones already
imported. If GitHub revokes access before the app can save a link or an imported page, that write
stops. An organisation owner may need to grant access to the installation or to a private repository.

The desktop build takes the App's public **Client ID** from `KRNL_GITHUB_APP_CLIENT_ID` at compile time.
For release builds, set that name as a GitHub Actions repository variable. The App owner must enable
**Device Flow** in **GitHub App settings → General**. The desktop uses device authorisation and
requests expiring tokens. GitHub activity polling and multi-device GitHub writes are pending.
[GitHub Device Flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token)
· [Refreshing user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)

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
