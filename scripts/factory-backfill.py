"""Read-only Forgejo extraction. Stream a minimal event projection to private staging."""
import argparse
from datetime import datetime, timezone
import json
import re
import subprocess
from urllib.parse import urlencode


def pages(path, **params):
    seen = set()
    page = 1
    while True:
        url = path + "?" + urlencode(dict(params, page=page, limit=50))
        result = json.loads(subprocess.check_output(["tea", "api", url], timeout=90))
        rows = result["workflow_runs"] if isinstance(result, dict) else result
        if not rows:
            return
        ids = {row["id"] for row in rows}
        if not ids - seen:
            raise RuntimeError("Pagination did not advance")
        seen.update(ids)
        yield rows
        page += 1


def instant(value):
    stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("UTC offset required")
    return stamp.astimezone(timezone.utc)


def extract(repo, since, until):
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo) or set(repo.split("/")) & {".", ".."}:
        raise ValueError("Expected owner/repository")
    base = "repos/" + repo
    for group in pages(base + "/actions/runs"):
        for run in group:
            if since <= instant(run["created"]) < until:
                yield dict(kind="action", id=run["id"], repo=repo, at=run["created"],
                           state=run["status"], number=run["index_in_repo"], workflow=run["workflow_id"])
    for group in pages(base + "/issues", state="all", type="issues", since=since.isoformat()):
        for item in group:
            if not item.get("pull_request") and since <= instant(item["created_at"]) < until:
                yield dict(kind="issue", id=item["id"], repo=repo, at=item["created_at"], number=item["number"])
    # A review can arrive on a PR opened before the reporting window.
    for group in pages(base + "/pulls", state="all", sort="recentupdate"):
        for pr in group:
            if instant(pr["created_at"]) >= until or max(instant(pr["created_at"]), instant(pr["updated_at"])) < since:
                continue
            n = pr["number"]
            yield dict(kind="pr", id=pr["id"], repo=repo, number=n, at=pr["created_at"],
                       actor=(pr.get("user") or {}).get("login"))
            for reviews in pages(f"{base}/pulls/{n}/reviews"):
                for review in reviews:
                    if review["state"] not in ("APPROVED", "REQUEST_CHANGES", "CHANGES_REQUESTED"):
                        continue
                    # Preserve earlier verdicts for incremental replay. SQL clips the cohort.
                    if instant(review["submitted_at"]) < until:
                        yield dict(kind="review", id=review["id"], repo=repo, number=n,
                                   at=review["submitted_at"], actor=(review.get("user") or {}).get("login"),
                                   sha=review.get("commit_id"), state=review["state"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--since", type=instant, required=True)
    parser.add_argument("--until", type=instant, required=True)
    parser.add_argument("repos", nargs="+")
    args = parser.parse_args()
    if args.since >= args.until:
        parser.error("Empty interval")
    captured = datetime.now(timezone.utc).isoformat()
    for repository in args.repos:
        for event in extract(repository, args.since, args.until):
            print(json.dumps(dict(event, captured=captured)))
