#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Verify Forgejo 17 workflow discovery invariants:
 * 1. Reusable workflows in `.forgejo/workflows/` must be real files (not symlinks),
 *    because Forgejo 17's `workflow_call` git-tree loader reads symlink blobs as raw path text.
 * 2. Mirror copies in `docs/runbooks/k8s/base/files/` must stay byte-identical.
 */
const PAIRS = [
  [".forgejo/workflows/approved-research.yaml", "docs/runbooks/k8s/base/files/approved-research.yaml"],
  [".forgejo/workflows/issue-preflight.yaml", "docs/runbooks/k8s/base/files/issue-preflight.yaml"],
  [".forgejo/workflows/map-reduce.yaml", "docs/runbooks/k8s/base/files/map-reduce.yaml"],
  [".forgejo/workflows/adversarial-review.yaml", "docs/runbooks/k8s/base/files/adversarial-review.yaml"],
  [".forgejo/workflows/website-audit.yaml", "docs/runbooks/k8s/base/files/website-audit.yaml"],
  [".forgejo/workflows/post-release-smoke.yaml", "docs/runbooks/k8s/base/files/post-release-smoke.yaml"],
  [".forgejo/workflows/data-lake-etl-sync.yaml", "docs/runbooks/k8s/base/files/data-lake-etl-sync.yaml"],
];

const REAL_ONLY = [".forgejo/workflows/agent.yaml", ".forgejo/workflows/validate.yaml"];

let failed = false;

for (const rel of [...REAL_ONLY, ...PAIRS.map(([a]) => a)]) {
  const abs = path.join(REPO_ROOT, rel);
  const stat = fs.lstatSync(abs);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    console.error(`FAIL: ${rel} must be a regular file (not a symlink) for Forgejo 17 discovery.`);
    failed = true;
  }
}

// Forgejo 17 rejects secrets directly under workflow_call. Caller jobs may
// still use secrets: inherit, and an input may itself be named secrets.
for (const dir of [".forgejo/workflows", "docs/runbooks/k8s/base/files", "templates/workflows"]) {
  for (const name of fs.readdirSync(path.join(REPO_ROOT, dir))) {
    if (!/\.ya?ml$/.test(name)) continue;
    const rel = path.join(dir, name);
    const lines = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").split(/\r?\n/);
    let callIndent = -1;
    let childIndent;
    for (const [index, line] of lines.entries()) {
      if (/^\s*(#|$)/.test(line)) continue;
      const indent = line.search(/\S/);
      if (indent <= callIndent) callIndent = -1;
      if (/^\s*["']?workflow_call["']?\s*:\s*(#.*)?$/.test(line)) {
        callIndent = indent;
        childIndent = undefined;
      } else if (callIndent >= 0) {
        childIndent ??= indent;
        if (indent === childIndent && /^\s*["']?secrets["']?\s*:/.test(line)) {
          console.error(`FAIL: ${rel}:${index + 1} Forgejo 17 rejects workflow_call.secrets.`);
          failed = true;
        }
      }
    }
  }
}

for (const [src, dst] of PAIRS) {
  const a = fs.readFileSync(path.join(REPO_ROOT, src), "utf-8");
  const b = fs.readFileSync(path.join(REPO_ROOT, dst), "utf-8");
  if (a !== b) {
    console.error(`FAIL: ${dst} drifted from ${src}.`);
    failed = true;
  }
}

if (failed) process.exit(1);
console.log("OK: Forgejo workflow files are regular files and in sync.");
