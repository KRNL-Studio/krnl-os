import base64
import json
import runpy
import unittest
from pathlib import Path

cla = runpy.run_path(str(Path(__file__).with_name("cla.py")))
ApiError = cla["ApiError"]
run = cla["run"]
SIGN = cla["SIGN_SENTENCE"]
MARKER = cla["MARKER"]

CONFIG = {"branch": "cla-signatures", "path": "signatures/cla.json", "allowlist": ["rohit3a", "*[bot]"],
          "version": "1.0", "workflow": "cla.yml", "cla_url": "https://github.com/o/r/blob/main/CLA.md"}
OWNER = {"login": "rohit3a", "id": 1, "type": "User"}
ALICE = {"login": "alice", "id": 2, "type": "User"}
BOB = {"login": "bob", "id": 3, "type": "User"}


def commit(sha, user=None, name="Someone"):
    return {"sha": sha, "author": user, "commit": {"author": {"name": name, "email": "x@example.com"}}}


class FakeGitHub:
    """Holds one pull request, its comments, the signatures branch and the CLA workflow's runs."""

    def __init__(self, author, commits, signatures=None, branch=True, runs=()):
        self.pull = {"number": 7, "state": "open", "user": author, "head": {"sha": "abc123"}}
        self.commits = commits
        self.branch = branch or signatures is not None
        self.file = None if signatures is None else {"signatures": signatures}
        self.file_sha = 0
        self.comments = []
        self.runs = list(runs)
        self.reruns = []
        self.conflicts = 0
        self.calls = []

    def get(self, path):
        self.calls.append(("GET", path))
        if path == "/pulls/7":
            return self.pull
        if path.startswith("/pulls/7/commits"):
            return self.commits if "page=1" in path else []
        if path.startswith("/contents/signatures/cla.json"):
            if not self.branch or self.file is None:
                raise ApiError(404, "Not Found")
            text = json.dumps(self.file).encode()
            return {"content": base64.b64encode(text).decode(), "sha": str(self.file_sha)}
        if path == "/git/ref/heads/cla-signatures":
            if not self.branch:
                raise ApiError(404, "Not Found")
            return {"object": {"sha": "branch"}}
        if path.startswith("/issues/7/comments"):
            return self.comments
        if path.startswith("/actions/workflows/cla.yml/runs"):
            assert "head_sha=abc123" in path and "event=pull_request_target" in path
            return {"workflow_runs": self.runs}
        raise AssertionError(f"unexpected GET {path}")

    def post(self, path, body=None):
        self.calls.append(("POST", path))
        if path == "/git/trees":
            self.pending = json.loads(body["tree"][0]["content"])
            return {"sha": "tree"}
        if path == "/git/commits":
            assert body["parents"] == []
            return {"sha": "commit"}
        if path == "/git/refs":
            assert body["ref"] == "refs/heads/cla-signatures"
            self.branch, self.file, self.file_sha = True, self.pending, 1
            return {}
        if path == "/issues/7/comments":
            self.comments.append({"id": 99, "body": body["body"], "user": {"login": "github-actions[bot]", "type": "Bot"}})
            return {}
        if path.startswith("/actions/runs/") and path.endswith("/rerun"):
            self.reruns.append(int(path.split("/")[3]))
            return None
        raise AssertionError(f"unexpected POST {path}")

    def put(self, path, body):
        self.calls.append(("PUT", path))
        assert path == "/contents/signatures/cla.json" and body["branch"] == "cla-signatures"
        if self.conflicts:
            self.conflicts -= 1
            self.file_sha += 1
            raise ApiError(409, "sha does not match")
        assert body.get("sha") == (str(self.file_sha) if self.file is not None else None)
        self.file = json.loads(base64.b64decode(body["content"]))
        self.file_sha += 1
        return {}

    def patch(self, path, body):
        self.calls.append(("PATCH", path))
        comment = next(c for c in self.comments if path == f"/issues/comments/{c['id']}")
        comment["body"] = body["body"]
        return {}

    def signed(self):
        return [entry["login"] for entry in (self.file or {}).get("signatures", [])]


def opened():
    return "pull_request_target", {"pull_request": {"number": 7}}


def commented(user, body):
    return "issue_comment", {"issue": {"number": 7, "pull_request": {}},
                             "comment": {"id": 55, "body": body, "user": user, "created_at": "2026-12-11T05:00:00Z"}}


def check(gh, event):
    lines = []
    return run(*event, gh, CONFIG, out=lines.append), lines


class ClaTests(unittest.TestCase):
    def test_unsigned_contributor_fails_and_is_told_how_to_sign(self):
        gh = FakeGitHub(ALICE, [commit("a1", ALICE)], branch=False)
        code, _ = check(gh, opened())
        self.assertEqual(code, 1)
        self.assertEqual(len(gh.comments), 1)
        self.assertTrue(gh.comments[0]["body"].startswith(MARKER))
        self.assertIn("@alice", gh.comments[0]["body"])
        self.assertIn(SIGN, gh.comments[0]["body"])
        self.assertFalse([call for call in gh.calls if call[0] in ("PUT",) or call[1].startswith("/git/")
                          and call[0] == "POST"], "a plain check must not write signatures")

    def test_signing_creates_the_branch_records_and_reruns_the_failed_check(self):
        gh = FakeGitHub(ALICE, [commit("a1", ALICE)], branch=False,
                        runs=[{"id": 41, "status": "completed", "conclusion": "failure"}])
        check(gh, opened())
        code, _ = check(gh, commented(ALICE, f"> {SIGN.upper()}  "))
        self.assertEqual(code, 0)
        self.assertEqual(gh.signed(), ["alice"])
        entry = gh.file["signatures"][0]
        self.assertEqual((entry["id"], entry["pull_request"], entry["comment_id"], entry["cla_version"]), (2, 7, 55, "1.0"))
        self.assertEqual(gh.reruns, [41])
        self.assertIn("has signed", gh.comments[0]["body"])

    def test_signed_contributor_passes_without_comment_or_write(self):
        gh = FakeGitHub(ALICE, [commit("a1", ALICE)], signatures=[{"id": 2, "login": "old-name"}])
        code, _ = check(gh, opened())
        self.assertEqual(code, 0)
        self.assertEqual(gh.comments, [])
        self.assertFalse([call for call in gh.calls if call[0] != "GET"])

    def test_every_commit_author_must_sign(self):
        gh = FakeGitHub(ALICE, [commit("a1", ALICE), commit("b1", BOB)], signatures=[])
        check(gh, commented(ALICE, SIGN))
        code, _ = check(gh, opened())
        self.assertEqual(code, 1)
        self.assertIn("@bob", gh.comments[0]["body"])
        self.assertNotIn("@alice", gh.comments[0]["body"])

    def test_allowlisted_owner_and_bots_do_not_sign(self):
        bot = {"login": "dependabot[bot]", "id": 9, "type": "Bot"}
        gh = FakeGitHub(OWNER, [commit("a1", OWNER), commit("b1", bot)], branch=False)
        self.assertEqual(check(gh, opened())[0], 0)
        code, _ = check(gh, commented(OWNER, SIGN))
        self.assertEqual(code, 0)
        self.assertEqual(gh.signed(), [])

    def test_allowlist_wildcard_is_only_a_star(self):
        allowed = cla["allowlisted"]
        for login in ("dependabot[bot]", "Claude[bot]", "ROHIT3A"):
            self.assertTrue(allowed(login, CONFIG["allowlist"]), login)
        for login in ("bob", "robot", "rohit3a-fake", "b", "[bot]x"):
            self.assertFalse(allowed(login, CONFIG["allowlist"]), login)

    def test_unlinked_commit_fails_unless_a_maintainer_opened_the_pull_request(self):
        gh = FakeGitHub(ALICE, [commit("deadbeef1", None)], signatures=[{"id": 2, "login": "alice"}])
        code, _ = check(gh, opened())
        self.assertEqual(code, 1)
        self.assertIn("deadbee", gh.comments[0]["body"])
        gh = FakeGitHub(OWNER, [commit("deadbeef1", None, name="Claude")], branch=False)
        self.assertEqual(check(gh, opened())[0], 0)

    def test_web_flow_is_not_a_person(self):
        web = {"login": "web-flow", "id": 19864447, "type": "User"}
        gh = FakeGitHub(ALICE, [commit("a1", web)], signatures=[{"id": 2, "login": "alice"}])
        self.assertEqual(check(gh, opened())[0], 0)

    def test_other_comments_and_issues_do_nothing(self):
        gh = FakeGitHub(ALICE, [commit("a1", ALICE)], branch=False)
        self.assertEqual(check(gh, commented(ALICE, f"Sure. {SIGN} Later maybe."))[0], 0)
        event = ("issue_comment", {"issue": {"number": 7}, "comment": {"body": SIGN, "user": ALICE}})
        self.assertEqual(check(gh, event)[0], 0)
        self.assertEqual(gh.calls, [])

    def test_a_concurrent_write_is_retried(self):
        gh = FakeGitHub(ALICE, [commit("a1", ALICE)], signatures=[{"id": 3, "login": "bob"}])
        gh.conflicts = 1
        self.assertEqual(check(gh, commented(ALICE, SIGN))[0], 0)
        self.assertEqual(gh.signed(), ["bob", "alice"])

    def test_signing_twice_records_once_and_the_comment_is_updated_not_duplicated(self):
        gh = FakeGitHub(ALICE, [commit("a1", ALICE)], branch=False)
        check(gh, opened())
        check(gh, commented(ALICE, SIGN))
        check(gh, commented(ALICE, SIGN))
        self.assertEqual(gh.signed(), ["alice"])
        self.assertEqual(len(gh.comments), 1)

    def test_a_comment_signs_only_for_its_own_author(self):
        # Bob cannot sign for Alice by commenting on her pull request: only Bob is recorded.
        gh = FakeGitHub(ALICE, [commit("a1", ALICE)], branch=False)
        check(gh, commented(BOB, SIGN))
        self.assertEqual(gh.signed(), ["bob"])
        self.assertEqual(check(gh, opened())[0], 1)
        self.assertIn("@alice", gh.comments[0]["body"])

    def test_a_comment_run_never_fails_on_the_default_branch(self):
        gh = FakeGitHub(ALICE, [commit("a1", ALICE), commit("b1", BOB)], branch=False)
        code, lines = check(gh, commented(ALICE, SIGN))
        self.assertEqual(code, 0)
        self.assertIn("Still to sign: bob", lines[-1])
        self.assertEqual(check(gh, opened())[0], 1)

    def test_only_the_newest_check_is_run_again_and_a_cancelled_one_counts(self):
        # GitHub lists the newest run first.
        for runs, reruns in (
            ([{"id": 42, "status": "completed", "conclusion": "cancelled"},
              {"id": 40, "status": "completed", "conclusion": "failure"}], [42]),
            ([{"id": 43, "status": "completed", "conclusion": "success"},
              {"id": 42, "status": "completed", "conclusion": "cancelled"}], []),
            ([{"id": 44, "status": "in_progress", "conclusion": None},
              {"id": 42, "status": "completed", "conclusion": "failure"}], []),
        ):
            with self.subTest(runs=runs):
                gh = FakeGitHub(ALICE, [commit("a1", ALICE)], branch=False, runs=runs)
                check(gh, commented(ALICE, SIGN))
                self.assertEqual(gh.reruns, reruns)

    def test_closed_pull_request_is_not_checked(self):
        gh = FakeGitHub(ALICE, [commit("a1", ALICE)], branch=False)
        gh.pull["state"] = "closed"
        self.assertEqual(check(gh, commented(ALICE, SIGN))[0], 0)
        self.assertEqual(gh.signed(), [])


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        import yaml
        self.workflow = yaml.load((Path(__file__).parents[1] / "workflows" / "cla.yml").read_text(),
                                  Loader=yaml.BaseLoader)

    def test_never_checks_out_or_runs_the_pull_requests_code(self):
        text = json.dumps(self.workflow)
        for head in ("head.sha", "head.ref", "head_ref", "refs/pull", "merge"):
            self.assertNotIn(head, text)
        steps = self.workflow["jobs"]["cla"]["steps"]
        checkout = steps[0]
        self.assertTrue(checkout["uses"].startswith("actions/checkout@"))
        self.assertNotIn("ref", checkout["with"])
        self.assertEqual(checkout["with"]["persist-credentials"], "false")
        self.assertEqual([step.get("run") for step in steps[1:]], ["python3 -I -B .github/ci/cla.py"])

    def test_only_runs_that_do_something_queue_and_only_per_pull_request(self):
        self.assertNotIn("concurrency", self.workflow)
        concurrency = self.workflow["jobs"]["cla"]["concurrency"]
        self.assertEqual(concurrency["group"],
                         "cla-${{ github.event.pull_request.number || github.event.issue.number }}")
        self.assertEqual(concurrency["cancel-in-progress"], "false")

    def test_allowlist_matches_the_job_gate(self):
        job = self.workflow["jobs"]["cla"]
        allowlist = job["steps"][1]["env"]["CLA_ALLOWLIST"].split(",")
        self.assertEqual(allowlist, ["rohit3a", "*[bot]"])
        self.assertIn("user.login != 'rohit3a'", job["if"])
        gate = "I have read the KRNL OS Contributor Licence Agreement"
        self.assertTrue(SIGN.startswith(gate))
        self.assertIn(f"contains(github.event.comment.body, '{gate}')", job["if"])


if __name__ == "__main__":
    unittest.main()
