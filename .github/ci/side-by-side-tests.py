#!/usr/bin/env python3
"""Run krnl-api's lib tests that the test-identities feature can change, with the feature on.

Core CI runs all of krnl-api's lib tests without the feature first. With it on, only a few things
differ (lib.rs `SERVES_TEST_PEOPLE` and the side_by_side route): a request naming a person with the
x-krnl-person header, the health answer, and the jobs route. A test that does none of those runs the
same code either way, so running all 2,491 again cost 23 minutes and checked nothing new.

So this runs every test in a module whose source mentions one of those things (MARKERS): the whole
module, not only the tests that name a marker, since tests share helpers within a module. A file
whose own code checks the header brings the tests in its directory too (foo.rs, foo/tests.rs). A new
test that names the header or the feature is picked up without a change here. The side-by-side
workflow still runs the feature build end to end against the TypeScript backend.

Run from krnl/. Extra arguments go to cargo before `--`, e.g. --locked. `--all` runs every test.
"""
import pathlib
import re
import subprocess
import sys

CRATE = pathlib.Path("crates/krnl-api/src")
CARGO = ["cargo", "test", "-p", "krnl-api", "--lib", "--features", "test-identities"]
# What the feature changes, as the source names it. PERSON is lib.rs's name for x-krnl-person.
MARKERS = re.compile(r"test-identities|SERVES_TEST_PEOPLE|x-krnl-person|\bPERSON\b|JOBS_PATH|/api/health")
TEST_FN = re.compile(r"#\[(?:tokio::)?test[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)")
SNAPSHOT_HEALTH_TEST = "snapshot::tests::a_fenced_workspace_moves_whole_and_takes_no_writes_meanwhile"


def listed(extra):
    out = subprocess.run([*CARGO, *extra, "--", "--list", "--format", "terse"], check=True,
                         stdout=subprocess.PIPE, text=True).stdout
    return [line[: -len(": test")] for line in out.splitlines() if line.endswith(": test")]


def chosen(names):
    by_fn = {}
    for name in names:
        by_fn.setdefault(name.rsplit("::", 1)[-1], []).append(name)
    modules, exact, files = set(), set(), []
    for path in sorted(CRATE.rglob("*.rs")):
        text = path.read_text()
        markers = MARKERS.findall(text)
        if not markers:
            continue
        # This direct health request belongs to one test. If more feature markers appear
        # in the file, select the whole module again so shared helpers are covered.
        if (path.relative_to(CRATE).as_posix() == "snapshot/tests.rs"
                and markers == ["/api/health"] and SNAPSHOT_HEALTH_TEST in names):
            health = text.index('"/api/health"') if '"/api/health"' in text else -1
            preceding = list(TEST_FN.finditer(text, 0, health))
            if preceding and preceding[-1].group(1) == SNAPSHOT_HEALTH_TEST.rsplit("::", 1)[-1]:
                exact.add(SNAPSHOT_HEALTH_TEST)
                files.append("snapshot/tests.rs (1 test)")
                continue
        # Code that checks the header is tested from its own module's files too (foo.rs, foo/tests.rs).
        own = [path] if path.name == "lib.rs" else [path, *sorted(path.with_suffix("").rglob("*.rs"))]
        fns = [f for p in own for f in TEST_FN.findall(p.read_text())]
        found = {name.rsplit("::", 1)[0] for f in fns for name in by_fn.get(f, [])}
        if fns and not found:
            # The file has tests but none was listed, so the matching above is wrong: fail, never skip.
            sys.exit(f"side-by-side-tests: none of {path}'s tests are in the list")
        modules |= found
        files.append(f"{path.relative_to(CRATE)} ({len(fns)} tests)")
    picked = [n for n in names if n in exact or any(n.startswith(m + "::") for m in modules)]
    print("side-by-side-tests: files that touch the feature:", *files, sep="\n  ")
    print(f"side-by-side-tests: {len(picked)} of {len(names)} tests, in {len(modules)} modules", flush=True)
    return picked


def main(argv):
    extra = [a for a in argv if a != "--all"]
    names = listed(extra)
    if not names:
        sys.exit("side-by-side-tests: cargo listed no tests")
    if "--all" in argv:
        return subprocess.call([*CARGO, *extra])
    return subprocess.call([*CARGO, *extra, "--", "--exact", *chosen(names)])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
