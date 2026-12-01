"""Read-only commit graph and ref metadata for the desktop Git Timeline."""

from __future__ import annotations

import os
import re
from concurrent.futures import ThreadPoolExecutor
from itertools import pairwise

from hermes_cli._subprocess_compat import bounded_git_probe


def _git(path: str, *args: str) -> str:
    unc = re.fullmatch(r"//(?:wsl\.localhost|wsl\$)/([^/]+)(/.*)", path.replace("\\", "/"), re.IGNORECASE)
    if os.name == "nt" and unc:
        distro, linux_path = unc.groups()
        command = ["wsl.exe", "--distribution", distro, "--exec", "env", "GIT_NO_LAZY_FETCH=1",
                   "GIT_TERMINAL_PROMPT=0", "git", "-C", linux_path]
    else:
        command = ["git", "-C", path]
    return bounded_git_probe([*command, "--no-pager", *args], timeout=15 if unc else 5)


def _repo(path: str) -> str:
    return _git(path, "rev-parse", "--show-toplevel") if os.path.isabs(path) else ""


def repositories(paths: list[str]) -> list[str]:
    # Keep the supplied checkout path, including Windows' view of WSL paths.
    candidates = list(dict.fromkeys(path for path in paths if path.strip()))[:150]
    with ThreadPoolExecutor(max_workers=8) as executor:
        return [path for path, root in zip(candidates, executor.map(_repo, candidates)) if root]


def _branch_activity(path: str, main_ref: str | None, refs: list[dict], commits: list[dict]) -> list[dict]:
    """Recover local branch creation and ref moves that leave no merge commit."""
    if not main_ref or not main_ref.startswith("refs/heads/"):
        return []

    def reflog(ref):
        return [tuple(row.partition("\t")[::2]) for row in
                _git(path, "reflog", "show", "-n", "250", "--format=%H%x09%gs", ref).splitlines()]

    parents = {commit["hash"]: commit["parents"] for commit in commits}
    created = []
    authors: dict[str, set[str]] = {}
    local_refs = [r["name"] for r in refs if r["name"].startswith("refs/heads/") and r["name"] != main_ref]
    with ThreadPoolExecutor(max_workers=8) as executor:
        for ref, rows in zip(local_refs[:64], executor.map(reflog, local_refs[:64])):
            branch = ref.removeprefix("refs/heads/")
            for sha, action in rows:
                if sha not in parents:
                    continue
                if action.startswith("branch: Created from "):
                    created.append({"branch": branch, "base": sha, "tip": sha, "kind": "created"})
                elif action.startswith("commit:"):
                    authors.setdefault(sha, set()).add(branch)

    main_rows = reflog(main_ref)
    for (tip, action), (base, _) in pairwise(main_rows):
        match = re.fullmatch(r"merge (.+): Fast-forward", action)
        if match:
            branch = match[1].removeprefix("refs/heads/").removeprefix("origin/")
            kind = "fast-forward"
        elif not action and len(authors.get(tip, ())) == 1:
            branch = next(iter(authors[tip]))
            kind = "ref-update"
        else:
            continue
        if base == tip or base not in parents or tip not in parents:
            continue

        cursor = tip
        while cursor != base and parents.get(cursor):
            cursor = parents[cursor][0]
        if cursor == base:
            created.append({"branch": branch, "base": base, "tip": tip, "kind": kind})

    return created


def history(path: str, limit: int) -> dict:
    if not _repo(path):
        raise ValueError("This repository is unavailable on the Hermes host.")

    if not _git(path, "rev-parse", "--verify", "HEAD"):
        return {"commits": [], "refs": [], "main_ref": None, "truncated": False}

    refs = []
    refs_output = _git(path, "for-each-ref", "--format=%(refname)%09%(objectname)%09%(symref)", "refs/heads", "refs/remotes")
    for row in refs_output.splitlines():
        fields = row.split("\t")
        if len(fields) >= 2 and not (len(fields) > 2 and fields[2]):
            refs.append({"name": fields[0], "hash": fields[1]})

    names = {ref["name"] for ref in refs}
    preferred = ("refs/heads/main", "refs/heads/master", _git(path, "symbolic-ref", "-q", "refs/remotes/origin/HEAD"),
                 "refs/remotes/origin/main", "refs/remotes/origin/master", _git(path, "symbolic-ref", "-q", "HEAD"))
    main_ref = next((name for name in preferred if name in names), None)

    limit = max(1, min(limit, 1000))
    # Unrelated remote tracking branches can exhaust the display limit before
    # the local branch base appears. Include remote ref labels on visible commits.
    revisions = ["HEAD", "--branches", *([main_ref] if main_ref else [])]
    output = _git(path, "log", "--date-order", *revisions, f"--max-count={limit + 1}",
                  "--no-show-signature", "--no-notes", "--no-decorate", "-z", "--format=%H%x00%P%x00%an%x00%aI%x00%s%x00%b")
    if not output:
        raise ValueError("Git could not read this repository's history.")
    fields = output.split("\0")
    commits = [
        {"hash": sha, "parents": parents.split(), "author": author[:256], "date": date,
         "subject": subject[:512], "message": body[:2048]}
        for sha, parents, author, date, subject, body in zip(*(fields[index::6] for index in range(6)))
    ]
    visible = commits[:limit]
    return {"commits": visible, "refs": refs, "main_ref": main_ref, "truncated": len(commits) > limit,
            "branch_activity": _branch_activity(path, main_ref, refs, visible)}
