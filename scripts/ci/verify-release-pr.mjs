#!/usr/bin/env node
/**
 * Fail-closed human release PR verification for .forgejo/workflows/release.yaml.
 */
const prs = JSON.parse(process.env.PRS_JSON);
const humans = new Set(
  (process.env.RELEASE_HUMANS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);
const match = prs.find((p) => p.merged && p.merge_commit_sha === process.env.HEAD_SHA);
if (!match) {
  throw new Error(`No merged PR found for commit ${process.env.HEAD_SHA}; refusing to tag.`);
}
if (
  match.head?.repo?.full_name !== process.env.TARGET_REPO ||
  match.head?.ref !== "release/next" ||
  match.base?.ref !== "main"
) {
  throw new Error(`PR #${match.number} is ${match.head?.ref}->${match.base?.ref}, expected release/next->main.`);
}
const merger = match.merged_by?.login || "";
if (!humans.has(merger)) {
  throw new Error(`PR #${match.number} merged by '${merger}', not in RELEASE_HUMANS.`);
}
console.log(`Verified human release PR #${match.number} merged by ${merger}.`);
