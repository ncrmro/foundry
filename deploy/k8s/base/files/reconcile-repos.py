#!/usr/bin/env python3
"""Declarative Forgejo repository reconciler and interval drift auditor.

Uses only the Python 3 standard library so it can run identically on local dev
hosts, CI runners, and minimal Kubernetes Job/CronJob containers.

Modes:
  - reconcile (default): creates missing repos, remediates drift in repo
    settings, CODEOWNERS, and branch protection rules, and emits a report.
  - audit: read-only check that reports drift and exits with code 2 if any
    drift is detected (0 if fully in sync).
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any


class ForgejoError(RuntimeError):
    def __init__(self, status: int, method: str, path: str, body: str) -> None:
        super().__init__(f"Forgejo API {method} {path} failed ({status}): {body}")
        self.status = status
        self.method = method
        self.path = path
        self.body = body


class ForgejoClient:
    def __init__(self, base_url: str, token: str, timeout: float = 15.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout

    def request(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        allow_404: bool = False,
    ) -> Any:
        url = f"{self.base_url}/api/v1{path}"
        data = None
        headers = {
            "Accept": "application/json",
            "Authorization": f"token {self.token}",
        }
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"

        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8")
                if not raw:
                    return None
                return json.loads(raw)
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")
            if allow_404 and exc.code == 404:
                return None
            raise ForgejoError(exc.code, method, path, body) from exc

    def get_current_user(self) -> dict[str, Any]:
        return self.request("GET", "/user")

    def get_repo(self, owner: str, name: str) -> dict[str, Any] | None:
        return self.request(
            "GET",
            f"/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(name)}",
            allow_404=True,
        )

    def create_repo(
        self,
        owner: str,
        name: str,
        description: str,
        private: bool,
        default_branch: str,
        current_user: str,
    ) -> dict[str, Any]:
        payload = {
            "name": name,
            "description": description,
            "private": private,
            "auto_init": True,
            "default_branch": default_branch,
            "readme": "Default",
        }
        if owner == current_user:
            return self.request("POST", "/user/repos", payload)
        return self.request(
            "POST", f"/admin/users/{urllib.parse.quote(owner)}/repos", payload
        )

    def update_repo(
        self, owner: str, name: str, patch: dict[str, Any]
    ) -> dict[str, Any]:
        return self.request(
            "PATCH",
            f"/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(name)}",
            patch,
        )

    def get_file(
        self, owner: str, name: str, filepath: str, ref: str
    ) -> dict[str, Any] | None:
        encoded_path = urllib.parse.quote(filepath, safe="/")
        encoded_ref = urllib.parse.quote(ref, safe="")
        return self.request(
            "GET",
            f"/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(name)}/contents/{encoded_path}?ref={encoded_ref}",
            allow_404=True,
        )

    def put_file(
        self,
        owner: str,
        name: str,
        filepath: str,
        branch: str,
        content: str,
        message: str,
        sha: str | None = None,
    ) -> dict[str, Any]:
        encoded_path = urllib.parse.quote(filepath, safe="/")
        payload: dict[str, Any] = {
            "branch": branch,
            "content": base64.b64encode(content.encode("utf-8")).decode("ascii"),
            "message": message,
        }
        method = "POST"
        if sha is not None:
            payload["sha"] = sha
            method = "PUT"
        return self.request(
            method,
            f"/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(name)}/contents/{encoded_path}",
            payload,
        )

    def get_branch_protection(
        self, owner: str, name: str, branch: str
    ) -> dict[str, Any] | None:
        return self.request(
            "GET",
            f"/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(name)}/branch_protections/{urllib.parse.quote(branch, safe='')}",
            allow_404=True,
        )

    def create_branch_protection(
        self, owner: str, name: str, rule: dict[str, Any]
    ) -> dict[str, Any]:
        return self.request(
            "POST",
            f"/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(name)}/branch_protections",
            rule,
        )

    def update_branch_protection(
        self, owner: str, name: str, branch: str, rule: dict[str, Any]
    ) -> dict[str, Any]:
        return self.request(
            "PATCH",
            f"/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(name)}/branch_protections/{urllib.parse.quote(branch, safe='')}",
            rule,
        )


def normalize_list(val: Any) -> list[Any]:
    if val is None:
        return []
    if isinstance(val, list):
        return sorted(val)
    return [val]


def diff_branch_protection(
    existing: dict[str, Any], desired: dict[str, Any]
) -> dict[str, dict[str, Any]]:
    drift: dict[str, dict[str, Any]] = {}
    for key, want in desired.items():
        if key == "branch_name":
            continue
        actual = existing.get(key)
        if isinstance(want, list):
            if normalize_list(actual) != normalize_list(want):
                drift[key] = {"actual": actual, "desired": want}
        else:
            if actual != want:
                drift[key] = {"actual": actual, "desired": want}
    return drift


def reconcile_repo(
    client: ForgejoClient,
    spec: dict[str, Any],
    current_user: str,
    mode: str,
) -> dict[str, Any]:
    owner = spec["owner"]
    name = spec["name"]
    full_name = f"{owner}/{name}"
    default_branch = spec.get("default_branch", "main")
    description = spec.get("description", "")
    private = bool(spec.get("private", False))
    has_actions = bool(spec.get("has_actions", True))
    codeowners = spec.get("codeowners")
    bp_spec = spec.get("branch_protection")

    result: dict[str, Any] = {
        "repo": full_name,
        "actions": [],
        "drift": [],
        "status": "in_sync",
    }

    repo = client.get_repo(owner, name)
    if repo is None:
        result["drift"].append("repo_missing")
        if mode == "reconcile":
            repo = client.create_repo(
                owner=owner,
                name=name,
                description=description,
                private=private,
                default_branch=default_branch,
                current_user=current_user,
            )
            result["actions"].append("created_repo")
        else:
            result["status"] = "drift_detected"
            return result

    # 1. Reconcile repository settings
    repo_patch: dict[str, Any] = {}
    if repo.get("description", "") != description:
        repo_patch["description"] = description
    if bool(repo.get("private", False)) != private:
        repo_patch["private"] = private
    if repo.get("default_branch") != default_branch:
        repo_patch["default_branch"] = default_branch
    if bool(repo.get("has_actions", False)) != has_actions:
        repo_patch["has_actions"] = has_actions

    if repo_patch:
        result["drift"].append(f"repo_settings:{','.join(sorted(repo_patch.keys()))}")
        if mode == "reconcile":
            client.update_repo(owner, name, repo_patch)
            result["actions"].append(
                f"updated_repo_settings:{','.join(sorted(repo_patch.keys()))}"
            )

    # 2. Reconcile declarative files (CODEOWNERS + any additional files like issue templates)
    managed_files: dict[str, str] = {}
    if codeowners is not None:
        managed_files["CODEOWNERS"] = codeowners
    extra_files = spec.get("files") or {}
    if isinstance(extra_files, dict):
        for rel_path, file_content in extra_files.items():
            managed_files[rel_path] = file_content

    for rel_path, desired_content in managed_files.items():
        tag = "codeowners" if rel_path == "CODEOWNERS" else f"file:{rel_path}"
        existing_file = client.get_file(owner, name, rel_path, default_branch)
        if existing_file is None:
            result["drift"].append(f"{tag}_missing")
            if mode == "reconcile":
                client.put_file(
                    owner=owner,
                    name=name,
                    filepath=rel_path,
                    branch=default_branch,
                    content=desired_content,
                    message=f"chore: seed {rel_path} via Foundry reconciler",
                )
                result["actions"].append(f"created_{tag}")
        else:
            raw_b64 = existing_file.get("content", "")
            actual_content = base64.b64decode(raw_b64).decode("utf-8")
            if actual_content != desired_content:
                result["drift"].append(f"{tag}_drifted")
                if mode == "reconcile":
                    client.put_file(
                        owner=owner,
                        name=name,
                        filepath=rel_path,
                        branch=default_branch,
                        content=desired_content,
                        message=f"chore: reconcile {rel_path} via Foundry reconciler",
                        sha=existing_file["sha"],
                    )
                    result["actions"].append(f"updated_{tag}")

    # 3. Reconcile branch protection on target branch (default: main)
    if bp_spec is not None:
        bp_branch = bp_spec.get("branch_name", default_branch)
        bp_payload = dict(bp_spec)
        bp_payload["branch_name"] = bp_branch
        # Forgejo 17 accepts both rule_name and branch_name; keep rule_name aligned
        bp_payload.setdefault("rule_name", bp_branch)

        existing_bp = client.get_branch_protection(owner, name, bp_branch)
        if existing_bp is None:
            result["drift"].append(f"branch_protection_missing:{bp_branch}")
            if mode == "reconcile":
                client.create_branch_protection(owner, name, bp_payload)
                result["actions"].append(f"created_branch_protection:{bp_branch}")
        else:
            bp_drift = diff_branch_protection(existing_bp, bp_spec)
            if bp_drift:
                keys = ",".join(sorted(bp_drift.keys()))
                result["drift"].append(f"branch_protection_drifted:{bp_branch}:{keys}")
                if mode == "reconcile":
                    client.update_branch_protection(owner, name, bp_branch, bp_payload)
                    result["actions"].append(
                        f"updated_branch_protection:{bp_branch}:{keys}"
                    )

    if result["drift"]:
        result["status"] = "reconciled" if mode == "reconcile" else "drift_detected"

    return result


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Declaratively reconcile or audit Forgejo repositories."
    )
    parser.add_argument(
        "--spec",
        default=os.environ.get("REPOS_SPEC", "config/repos.json"),
        help="Path to declarative repos.json spec",
    )
    parser.add_argument(
        "--mode",
        choices=["reconcile", "audit"],
        default=os.environ.get("RECONCILE_MODE", "reconcile"),
        help="reconcile (apply changes) or audit (read-only drift check, exits 2 on drift)",
    )
    parser.add_argument(
        "--url",
        default=os.environ.get("FORGEJO_URL", "http://127.0.0.1:3000"),
        help="Forgejo base URL (clean API endpoint)",
    )
    parser.add_argument(
        "--token",
        default=os.environ.get("FORGEJO_TOKEN", ""),
        help="Forgejo API token (or set FORGEJO_TOKEN env var)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="json_output",
        help="Emit machine-readable JSON summary to stdout",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if not args.token:
        print("ERROR: FORGEJO_TOKEN (or --token) is required.", file=sys.stderr)
        return 1

    with open(args.spec, "r", encoding="utf-8") as f:
        spec_doc = json.load(f)

    repos = spec_doc.get("repositories", [])
    if not isinstance(repos, list) or not repos:
        print(f"ERROR: No repositories defined in {args.spec}.", file=sys.stderr)
        return 1

    client = ForgejoClient(args.url, args.token)
    me = client.get_current_user()
    current_user = me.get("login") or me.get("username") or ""
    if not current_user:
        print("ERROR: Unable to determine authenticated Forgejo user.", file=sys.stderr)
        return 1

    results = [reconcile_repo(client, r, current_user, args.mode) for r in repos]
    drift_count = sum(1 for r in results if r["drift"])

    summary = {
        "mode": args.mode,
        "forgejo_url": args.url,
        "authenticated_as": current_user,
        "total_repos": len(results),
        "drift_count": drift_count,
        "results": results,
    }

    if args.json_output:
        print(json.dumps(summary, indent=2))
    else:
        print(
            f"[foundry-reconcile] mode={args.mode} user={current_user} "
            f"repos={len(results)} drift={drift_count}"
        )
        for r in results:
            drift_str = ", ".join(r["drift"]) if r["drift"] else "none"
            act_str = ", ".join(r["actions"]) if r["actions"] else "none"
            print(
                f"  - {r['repo']}: status={r['status']} drift=[{drift_str}] actions=[{act_str}]"
            )

    if args.mode == "audit" and drift_count > 0:
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
