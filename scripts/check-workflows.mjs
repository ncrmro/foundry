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
  [".forgejo/workflows/map-reduce.yaml", "docs/runbooks/k8s/base/files/map-reduce.yaml"],
  [".forgejo/workflows/adversarial-review.yaml", "docs/runbooks/k8s/base/files/adversarial-review.yaml"],
];

const REAL_ONLY = [".forgejo/workflows/agent.yaml", ".forgejo/workflows/pr-policy-gate.yaml"];

let failed = false;

for (const rel of [...REAL_ONLY, ...PAIRS.map(([a]) => a)]) {
  const abs = path.join(REPO_ROOT, rel);
  const stat = fs.lstatSync(abs);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    console.error(`FAIL: ${rel} must be a regular file (not a symlink) for Forgejo 17 discovery.`);
    failed = true;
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
