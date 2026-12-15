#!/usr/bin/env python3
"""Check that everyone in a pull request has signed the KRNL OS contributor licence agreement.

`.github/workflows/cla.yml` runs this on `pull_request_target` (a pull request opened, pushed to
or reopened) and on `issue_comment` (someone comments the signing sentence, or `recheck`).

Who has to sign: the pull request's author and the GitHub account behind every commit in it.
Accounts in CLA_ALLOWLIST (the owner and bots) never have to. A commit whose email is not linked
to any GitHub account cannot be matched to a signature, so it fails the check, unless an
allowlisted maintainer opened the pull request and so answers for it.

Signatures live in one JSON file on their own branch (CLA_BRANCH, CLA_PATH), never on main. The
script makes the branch, with no history, the first time someone signs. Each signature keeps the
account's id and login, the time of the signing comment, the comment's id and the pull request.

When the check passes after a signing comment, it re-runs the pull request's failed CLA run, so the
check on the pull request's head commit turns green.

This never checks out or runs the pull request's code. It only reads the pull request through the
API, which is what makes `pull_request_target`, with its write token, safe here.
"""

import base64
import json
import os
import re
import sys
import urllib.error
import urllib.request

SIGN_SENTENCE = "I have read the KRNL OS Contributor Licence Agreement and I sign it."
RECHECK = "recheck"
MARKER = "<!-- krnl-cla -->"
# GitHub's own committer for commits made in its web interface, and its anonymous author.
NOT_PEOPLE = {"web-flow", "github"}
API = "https://api.github.com"


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(f"GitHub answered {status}: {message}")
        self.status = status


class GitHub:
    """A few calls to GitHub's REST API with the workflow's token."""

    def __init__(self, token, repository):
        self.token = token
        self.repo = f"{API}/repos/{repository}"

    def request(self, method, path, body=None):
        url = path if path.startswith("https://") else f"{self.repo}{path}"
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(url, data=data, method=method, headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {self.token}",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "krnl-os-cla-check",
        })
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                text = response.read().decode()
        except urllib.error.HTTPError as error:
            raise ApiError(error.code, error.read().decode(errors="replace")[:300]) from None
        return json.loads(text) if text else None

    def get(self, path):
        return self.request("GET", path)

    def post(self, path, body=None):
        return self.request("POST", path, body if body is not None else {})

    def put(self, path, body):
        return self.request("PUT", path, body)

    def patch(self, path, body):
        return self.request("PATCH", path, body)


def normalise(text):
    """Fold case and runs of spaces, and drop markdown quoting and a trailing full stop."""
    text = " ".join((text or "").replace(">", " ").split()).lower()
    return text.rstrip(".").strip()


def is_signature(body):
    return normalise(body) == normalise(SIGN_SENTENCE)


def is_recheck(body):
    return normalise(body) == RECHECK


def allowlisted(login, allowlist):
    """Match a login against the allowlist, where `*` is the only wildcard (so `*[bot]` means bots)."""
    login = (login or "").lower()
    patterns = (pattern.strip().lower() for pattern in allowlist)
    return any(re.fullmatch(re.escape(pattern).replace(r"\*", ".*"), login) for pattern in patterns if pattern)


def contributors(pull, commits):
    """Return (people who must sign as {id: login}, commits with no linked account)."""
    people = {pull["user"]["id"]: pull["user"]["login"]}
    unlinked = []
    for commit in commits:
        author = commit.get("author")
        if author and author.get("login") and author["login"].lower() not in NOT_PEOPLE:
            people[author["id"]] = author["login"]
        elif not author:
            details = commit["commit"]["author"]
            unlinked.append({"sha": commit["sha"], "name": details.get("name", "")})
    return people, unlinked


def unsigned(people, signatures, allowlist):
    signed = {entry["id"] for entry in signatures}
    return sorted((login for person, login in people.items()
                   if person not in signed and not allowlisted(login, allowlist)), key=str.lower)


def report(missing, unlinked, cla_url):
    """The text of the one comment this check keeps on a pull request."""
    if not missing and not unlinked:
        return f"{MARKER}\nEveryone in this pull request has signed the [contributor licence agreement]({cla_url}). Thank you."
    lines = [MARKER, f"Thank you for your pull request. Before we can merge it, everyone in it needs to sign the "
             f"[KRNL OS contributor licence agreement]({cla_url}). You keep the copyright in your work."]
    if missing:
        names = ", ".join(f"@{login}" for login in missing)
        lines += ["", f"Still to sign: {names}.", "",
                  "To sign, read the agreement, then post this comment on this pull request, exactly as written:",
                  "", "```text", SIGN_SENTENCE, "```", "",
                  "You only sign once. Later pull requests from your account pass straight away."]
    if unlinked:
        shas = ", ".join(entry["sha"][:7] for entry in unlinked)
        lines += ["", f"Commits {shas} use an email address that is not linked to a GitHub account, so we cannot "
                  "tell who wrote them. Add that address to your GitHub account, or rewrite the commits with "
                  "one that is, and push again."]
    lines += ["", f"If this looks wrong, comment `{RECHECK}`."]
    return "\n".join(lines)


def load_signatures(gh, branch, path):
    """Return (signatures, file sha or None, whether the branch exists)."""
    try:
        found = gh.get(f"/contents/{path}?ref={branch}")
    except ApiError as error:
        if error.status != 404:
            raise
        try:
            gh.get(f"/git/ref/heads/{branch}")
        except ApiError as missing:
            if missing.status != 404:
                raise
            return [], None, False
        return [], None, True
    data = json.loads(base64.b64decode(found["content"]).decode())
    return data["signatures"], found["sha"], True


def file_text(signatures):
    return json.dumps({"signatures": signatures}, indent=2, sort_keys=True) + "\n"


def save_signature(gh, branch, path, entry, attempts=3):
    """Add one signature to the file on the signatures branch, retrying when another run wrote first."""
    for attempt in range(attempts):
        signatures, sha, branch_exists = load_signatures(gh, branch, path)
        if any(existing["id"] == entry["id"] for existing in signatures):
            return signatures
        signatures = signatures + [entry]
        message = f"CLA signed by {entry['login']} in #{entry['pull_request']}"
        try:
            if not branch_exists:
                tree = gh.post("/git/trees", {"tree": [
                    {"path": path, "mode": "100644", "type": "blob", "content": file_text(signatures)}]})
                commit = gh.post("/git/commits", {"message": message, "tree": tree["sha"], "parents": []})
                gh.post("/git/refs", {"ref": f"refs/heads/{branch}", "sha": commit["sha"]})
            else:
                body = {"message": message, "branch": branch,
                        "content": base64.b64encode(file_text(signatures).encode()).decode()}
                if sha:
                    body["sha"] = sha
                gh.put(f"/contents/{path}", body)
            return signatures
        except ApiError as error:
            # 409 and 422: the file or the branch changed under us. Read it again and retry.
            if error.status not in (409, 422) or attempt == attempts - 1:
                raise
    raise AssertionError("unreachable")


def list_commits(gh, number):
    commits = []
    for page in range(1, 4):  # GitHub lists at most 250 commits for a pull request.
        batch = gh.get(f"/pulls/{number}/commits?per_page=100&page={page}")
        commits += batch
        if len(batch) < 100:
            break
    return commits


def keep_comment(gh, number, body, create):
    comments = gh.get(f"/issues/{number}/comments?per_page=100")
    ours = next((c for c in comments if (c.get("body") or "").startswith(MARKER)
                 and (c.get("user") or {}).get("type") == "Bot"), None)
    if ours:
        if ours["body"] != body:
            gh.patch(f"/issues/comments/{ours['id']}", {"body": body})
    elif create:
        gh.post(f"/issues/{number}/comments", {"body": body})


def rerun_failed_check(gh, workflow, head_sha):
    runs = gh.get(f"/actions/workflows/{workflow}/runs?event=pull_request_target&head_sha={head_sha}&per_page=10")
    # Only the newest run decides what the pull request shows. A cancelled one blocks it as a failed one
    # does; an older failure behind a newer pass needs nothing.
    latest = next(iter(runs.get("workflow_runs", [])), None)
    if latest and latest.get("status") == "completed" and latest.get("conclusion") in ("failure", "cancelled"):
        gh.post(f"/actions/runs/{latest['id']}/rerun")
        return latest["id"]
    return None


def run(event_name, event, gh, config, out=print):
    """Return 1 when someone still has to sign on the pull request's own check, else 0.

    A comment's run belongs to the default branch's latest commit, not to the pull request, so it never
    fails: the pull request's own check is what stays red until everyone has signed."""
    if event_name == "pull_request_target":
        number = event["pull_request"]["number"]
        comment = None
    elif event_name == "issue_comment":
        if "pull_request" not in event["issue"]:
            out("Not a pull request: nothing to check.")
            return 0
        number = event["issue"]["number"]
        comment = event["comment"]
        if not (is_signature(comment.get("body")) or is_recheck(comment.get("body"))):
            out("The comment neither signs nor asks for a recheck.")
            return 0
    else:
        raise ValueError(f"unexpected event {event_name}")

    pull = gh.get(f"/pulls/{number}")
    if pull["state"] != "open":
        out(f"Pull request #{number} is closed: nothing to check.")
        return 0

    branch, path, allowlist = config["branch"], config["path"], config["allowlist"]
    signatures, _, _ = load_signatures(gh, branch, path)
    signed_now = False
    if comment and is_signature(comment.get("body")):
        user = comment["user"]
        if user.get("type") == "Bot" or allowlisted(user["login"], allowlist):
            out(f"{user['login']} does not need to sign.")
        elif all(entry["id"] != user["id"] for entry in signatures):
            entry = {"id": user["id"], "login": user["login"], "signed_at": comment["created_at"],
                     "comment_id": comment["id"], "pull_request": number, "cla_version": config["version"]}
            signatures = save_signature(gh, branch, path, entry)
            signed_now = True
            out(f"Recorded {user['login']}'s signature.")

    people, unlinked = contributors(pull, list_commits(gh, number))
    missing = unsigned(people, signatures, allowlist)
    if allowlisted(pull["user"]["login"], allowlist):
        unlinked = []
    keep_comment(gh, number, report(missing, unlinked, config["cla_url"]), create=bool(missing or unlinked))

    if missing or unlinked:
        out(f"Still to sign: {', '.join(missing) or 'none'}. Commits with no linked account: {len(unlinked)}.")
        return 0 if comment else 1
    out("Everyone has signed.")
    if comment and (signed_now or is_recheck(comment.get("body"))):
        rerun = rerun_failed_check(gh, config["workflow"], pull["head"]["sha"])
        if rerun:
            out(f"Re-ran the pull request's CLA check (run {rerun}).")
    return 0


def main():
    repository = os.environ["GITHUB_REPOSITORY"]
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repository):
        raise SystemExit(f"unexpected repository name {repository!r}")
    with open(os.environ["GITHUB_EVENT_PATH"]) as handle:
        event = json.load(handle)
    config = {
        "branch": os.environ.get("CLA_BRANCH", "cla-signatures"),
        "path": os.environ.get("CLA_PATH", "signatures/cla.json"),
        "allowlist": os.environ.get("CLA_ALLOWLIST", "").split(","),
        "version": os.environ.get("CLA_VERSION", "1.0"),
        "workflow": os.environ.get("CLA_WORKFLOW", "cla.yml"),
        "cla_url": f"https://github.com/{repository}/blob/{event['repository']['default_branch']}/CLA.md",
    }
    gh = GitHub(os.environ["GITHUB_TOKEN"], repository)
    return run(os.environ["GITHUB_EVENT_NAME"], event, gh, config)


if __name__ == "__main__":
    sys.exit(main())
