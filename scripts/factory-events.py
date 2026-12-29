"""Project trusted lifecycle receipts to Grafana payloads or a Prometheus textfile."""
import argparse
import collections
import datetime
import json
import re
import sys

OUTCOMES = {
    "reconcile": {"applied", "drift", "failed"},
    "cutover": {"identity", "codeowners", "rollback"},
    "factory": {"paused", "resumed"},
    "preflight": {"created", "reused", "failed"},
    "review": {"approved", "changes", "stale"},
    "recovery": {"recovered", "exhausted", "escalated"},
    "research": {"started", "completed", "partial", "failed", "denied"},
}


def project(records):
    seen = {}
    for row in records:
        event, outcome = row["kind"], row["state"]
        if outcome not in OUTCOMES.get(event, set()):
            raise ValueError("Unknown lifecycle event")
        repo, key = row["repo"], str(row["id"])
        if not re.fullmatch(r"[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+", repo) or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", key):
            raise ValueError("Expected repository and opaque event ID")
        instant = datetime.datetime.fromisoformat(row["at"].replace("Z", "+00:00"))
        if instant.tzinfo is None:
            raise ValueError("Timestamp needs an offset")
        identity = (repo, event, key)
        payload = dict(time=int(instant.timestamp() * 1000),
                       tags=["foundry", "repo:" + repo, "event:" + event, "outcome:" + outcome, "receipt:" + key],
                       text=f"{repo} {event} {outcome} ({key})")
        if identity in seen and seen[identity] != payload:
            raise ValueError("Conflicting lifecycle receipt")
        seen[identity] = payload
    return seen.values()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--metrics", action="store_true")
    args = parser.parse_args()
    events = project(json.loads(line) for line in sys.stdin if line.strip())
    if args.metrics:
        counts = collections.Counter((e["tags"][2][6:], e["tags"][3][8:]) for e in events)
        print("# TYPE foundry_factory_events_total counter")
        for kind, outcomes in OUTCOMES.items():
            for result in sorted(outcomes):
                print(f'foundry_factory_events_total{{event="{kind}",outcome="{result}"}} {counts[kind,result]}')
    else:
        for event in events:
            print(json.dumps(event))
