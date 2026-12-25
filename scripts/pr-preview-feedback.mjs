#!/usr/bin/env node
/**
 * Production Forgejo PR preview feedback helper (Commit Status + sticky PR comment + ATIF-v1.8).
 * Shared by `docs/runbooks/k8s/base/files/pages-publish.yaml` and `e2e/tests/pr-preview.spec.ts`.
 */
import fs from "node:fs";
import path from "node:path";

export const PREVIEW_COMMENT_MARKER = "<!-- foundry-preview -->";

async function forgejoRequest(apiBase, token, method, apiPath, body) {
  const url = `${apiBase.replace(/\/$/, "")}${apiPath}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `token ${token}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    throw new Error(`Forgejo API ${method} ${apiPath} failed (${res.status}): ${await res.text()}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

export function buildStickyCommentBody({
  action = "publish",
  prNumber,
  previewUrl,
  commitSha = "",
  screenshotUrls = [],
}) {
  if (action === "delete") {
    return `${PREVIEW_COMMENT_MARKER}\n### Preview Environment Cleaned Up\n\nThe ephemeral preview for PR #${prNumber} has been removed.`;
  }
  const shortSha = String(commitSha || "").slice(0, 7) || "local";
  const lines = [
    PREVIEW_COMMENT_MARKER,
    "### Preview Environment Ready",
    "",
    `- **Preview URL:** ${previewUrl}`,
    `- **Commit:** \`${shortSha}\``,
  ];
  const shots = screenshotUrls.map((u) => String(u).trim()).filter(Boolean);
  if (shots.length > 0) {
    lines.push("", "#### Automated Screenshots");
    shots.forEach((u, i) => lines.push(`![Preview screenshot ${i + 1}](${u})`));
  }
  return lines.join("\n");
}

export async function postCommitStatus({
  apiBase,
  token,
  repoSlug,
  commitSha,
  kind = "pr",
  previewUrl,
}) {
  return forgejoRequest(apiBase, token, "POST", `/repos/${repoSlug}/statuses/${commitSha}`, {
    state: "success",
    context: "foundry/pages",
    description: `Published ${kind} preview (raw/ZFS-first)`,
    target_url: previewUrl,
  });
}

export async function upsertStickyPreviewComment({
  apiBase,
  token,
  repoSlug,
  prNumber,
  action = "publish",
  previewUrl,
  commitSha = "",
  screenshotUrls = [],
}) {
  const me = await forgejoRequest(apiBase, token, "GET", "/user");
  const botLogin = me?.login ?? me?.username ?? "";
  const body = buildStickyCommentBody({ action, prNumber, previewUrl, commitSha, screenshotUrls });

  let existing = null;
  for (let page = 1; page <= 20; page += 1) {
    const comments = await forgejoRequest(
      apiBase,
      token,
      "GET",
      `/repos/${repoSlug}/issues/${prNumber}/comments?page=${page}&limit=50`
    );
    if (!Array.isArray(comments) || comments.length === 0) break;
    existing = comments.find((c) => {
      if (typeof c?.body !== "string" || !c.body.includes(PREVIEW_COMMENT_MARKER)) return false;
      const author = c?.user?.login ?? c?.user?.username ?? "";
      return !botLogin || author === botLogin;
    });
    if (existing || comments.length < 50) break;
  }

  if (existing) {
    await forgejoRequest(apiBase, token, "PATCH", `/repos/${repoSlug}/issues/comments/${existing.id}`, { body });
    return { id: existing.id, updated: true, body };
  }
  const created = await forgejoRequest(apiBase, token, "POST", `/repos/${repoSlug}/issues/${prNumber}/comments`, {
    body,
  });
  return { id: created.id, updated: false, body };
}

export function writePreviewAtif({ outFile, mode, action, kind, refId, previewUrl }) {
  const now = new Date().toISOString();
  const payload = {
    schema_version: "ATIF-v1.8",
    session_id: `pages-publish-${mode}-${action}`,
    agent: {
      name: "foundry-pages-publish",
      version: "0.1.0",
      model_name: null,
    },
    steps: [
      {
        step_id: 1,
        timestamp: now,
        source: "user",
        message: `Run pages-publish (action=${action}, kind=${kind}, ref=${refId})`,
      },
      {
        step_id: 2,
        timestamp: now,
        source: "system",
        message: `Completed pages-publish in ${mode} mode -> ${previewUrl}`,
      },
    ],
    final_metrics: {
      total_prompt_tokens: 0,
      total_completion_tokens: 0,
      total_cost_usd: 0,
      total_steps: 2,
    },
    extra: {
      benchmark: "pages-publish",
      mode,
      action,
      kind,
      preview_url: previewUrl,
    },
  };
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const mode = process.env.PREVIEW_MODE ?? "live";
  const action = process.env.ACTION_MODE ?? "publish";
  const kind = process.env.KIND ?? "site";
  const refId = process.env.REF_ID ?? "";
  const previewUrl = process.env.TARGET_URL ?? "";
  const apiBase = process.env.FORGEJO_API_URL ?? "http://forgejo:3000/api/v1";
  const token = process.env.FOUNDRY_BOT_TOKEN ?? "";
  const repoSlug = process.env.REPO_SLUG ?? "";
  const commitSha = process.env.COMMIT_SHA ?? "";
  const prNumber = process.env.PR_NUMBER ?? "";
  const screenshotUrls = (process.env.SCREENSHOT_URLS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const atifOut = process.env.ATIF_OUT_FILE ?? ".act-out/pages-publish/atif.json";

  if (mode === "live" && token && repoSlug) {
    if (action === "publish" && commitSha) {
      await postCommitStatus({ apiBase, token, repoSlug, commitSha, kind, previewUrl });
    }
    if (prNumber) {
      await upsertStickyPreviewComment({
        apiBase,
        token,
        repoSlug,
        prNumber,
        action,
        previewUrl,
        commitSha,
        screenshotUrls,
      });
    }
  }

  writePreviewAtif({ outFile: atifOut, mode, action, kind, refId, previewUrl });
}
