#!/usr/bin/env node
/**
 * Queue squash automerge via OpenBao OIDC and Forgejo native branch protection.
 * Delegates approval, CODEOWNERS, and required-check enforcement to Forgejo's
 * `merge_when_checks_succeed` API using a non-admin token (`force_merge: false`).
 */

async function fetchJson(url, opts = {}) {
  const resp = await fetch(url, { ...opts, signal: AbortSignal.timeout(20_000) });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`HTTP ${resp.status} from ${url}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

const isHeld = (record) =>
  (record.labels || []).some((label) => ["no-auto-merge", "hold"].includes((label.name || "").toLowerCase())) ||
  /^\s*auto-merge:\s*false\s*$/im.test(record.body || "") ||
  /\b(?:do not|don't|never) (?:auto[- ]?)?merge\b/i.test([record.title, record.body].join("\n"));

async function main() {
  const prNumber = (process.env.PR_NUMBER || "").trim();
  if (!/^[1-9]\d*$/.test(prNumber)) {
    console.log("No PR number on event; exiting.");
    return;
  }
  const oidcUrl = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  oidcUrl.searchParams.set("audience", "openbao-foundry-agent");
  const oidc = await fetchJson(oidcUrl, {
    headers: { Authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  if (!oidc.value) throw new Error("Forgejo OIDC response missing JWT value");

  const openbao = process.env.OPENBAO_ADDR.replace(/\/$/, "");
  const login = await fetchJson(`${openbao}/v1/auth/jwt-forgejo/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "foundry-agent", jwt: oidc.value }),
  });
  const baoToken = login.auth?.client_token;
  if (!baoToken) throw new Error("OpenBao login response missing client_token");

  const owner = process.env.REPO_OWNER;
  const secret = await fetchJson(`${openbao}/v1/secret/data/apps/foundry/${owner}/agent`, {
    headers: { "X-Vault-Token": baoToken },
  });
  const agentToken = (secret.data?.data?.agent_token || "").trim();
  if (!agentToken) throw new Error("OpenBao secret missing agent_token");
  console.log(`::add-mask::${agentToken}`);

  const api = `${process.env.FORGEJO_SERVER_URL.replace(/\/$/, "")}/api/v1/repos/${process.env.TARGET_REPO}`;
  const authHeaders = {
    Authorization: `token ${agentToken}`,
    "Content-Type": "application/json",
  };

  const pr = await fetchJson(`${api}/pulls/${prNumber}`, { headers: authHeaders });
  if (pr.state !== "open" || pr.draft || pr.work_in_progress) {
    console.log(`Skipping PR #${prNumber} (state=${pr.state}, draft=${pr.draft})`);
    return;
  }
  if (pr.head?.ref === "release/next") {
    console.log(`Skipping PR #${prNumber}: release/next requires explicit human merge.`);
    return;
  }
  if (pr.base?.ref !== "main" || pr.head?.sha !== process.env.REVIEW_SHA) return;
  if (isHeld(pr)) return;
  for (let page = 1; ; page++) {
    const comments = await fetchJson(`${api}/issues/${prNumber}/comments?limit=50&page=${page}`, {
      headers: authHeaders,
    });
    if (comments === null && page > 1) break;
    if (!Array.isArray(comments) || comments.some(isHeld)) return;
    if (comments.length < 50) break;
  }
  const headSha = pr.head?.sha;
  if (!headSha) throw new Error(`PR #${prNumber} missing head.sha`);

  const resp = await fetch(`${api}/pulls/${prNumber}/merge`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      Do: "squash",
      head_commit_id: headSha,
      force_merge: false,
      merge_when_checks_succeed: true,
      delete_branch_after_merge: true,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (resp.status === 200 || resp.status === 201) {
    console.log(`PR #${prNumber} (${headSha.slice(0, 8)}) merged or queued for automerge.`);
    return;
  }
  const body = await resp.text();
  if (resp.status === 405 || resp.status === 409) {
    console.log(`PR #${prNumber} not yet eligible under branch protection (HTTP ${resp.status}): ${body.slice(0, 200)}`);
    return;
  }
  throw new Error(`Forgejo merge API failed (HTTP ${resp.status}): ${body.slice(0, 300)}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
