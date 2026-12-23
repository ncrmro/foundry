#!/usr/bin/env node
/**
 * Idempotent, zero-dependency Forgejo user & collaborator provisioner.
 *
 * Uses only the Forgejo Admin REST API (`FORGEJO_TOKEN`) via Node.js native `fetch`,
 * so the exact same script runs in:
 *   - Production Kubernetes Jobs / initContainers (`node /scripts/provision-user.mjs ...`)
 *   - Playwright's native `auth.setup.ts` fixture (importing `ensureUser()`)
 */

import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

async function api(baseUrl, token, method, apiPath, payload = null, allow404 = false) {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/v1${apiPath}`;
  const headers = { Accept: "application/json", Authorization: `token ${token}` };
  const init = { method, headers, signal: AbortSignal.timeout(15_000) };
  if (payload !== null) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(payload);
  }
  const resp = await fetch(url, init);
  if (allow404 && resp.status === 404) return null;
  const raw = await resp.text();
  if (!resp.ok) {
    throw new Error(`Forgejo API ${method} ${apiPath} failed (${resp.status}): ${raw}`);
  }
  return raw ? JSON.parse(raw) : null;
}

/**
 * Idempotently provisions a non-admin Forgejo user via the Admin API and grants
 * repository collaborator permissions.
 */
export async function ensureUser({
  baseUrl,
  adminToken,
  username,
  email,
  password,
  repos = [],
  permission = "admin",
  allowMergeBranch = "",
}) {
  if (!adminToken) throw new Error("adminToken (FORGEJO_TOKEN) is required.");
  const pw = password || crypto.randomBytes(24).toString("base64url");
  const existing = await api(baseUrl, adminToken, "GET", `/users/${encodeURIComponent(username)}`, null, true);

  let created = false;
  if (existing === null) {
    await api(baseUrl, adminToken, "POST", "/admin/users", {
      username,
      email,
      password: pw,
      must_change_password: false,
      send_notify: false,
    });
    created = true;
  } else if (password) {
    await api(baseUrl, adminToken, "PATCH", `/admin/users/${encodeURIComponent(username)}`, {
      login_name: username,
      source_id: 0,
      email,
      password: pw,
      must_change_password: false,
    });
  }

  for (const repo of repos) {
    await api(
      baseUrl,
      adminToken,
      "PUT",
      `/repos/${repo}/collaborators/${encodeURIComponent(username)}`,
      { permission }
    );
    if (allowMergeBranch) {
      const bpPath = `/repos/${repo}/branch_protections/${encodeURIComponent(allowMergeBranch)}`;
      const bp = await api(baseUrl, adminToken, "GET", bpPath, null, true);
      if (bp && bp.enable_merge_whitelist) {
        const list = Array.isArray(bp.merge_whitelist_usernames) ? bp.merge_whitelist_usernames : [];
        if (!list.includes(username)) {
          await api(baseUrl, adminToken, "PATCH", bpPath, {
            merge_whitelist_usernames: [...list, username],
          });
        }
      }
    }
  }

  // Mint a scoped personal API token for the provisioned user so Playwright tests
  // never need `foundry-admin`'s token outside fixture setup/teardown.
  let token = "";
  const basicAuth = Buffer.from(`${username}:${pw}`).toString("base64");
  const tokResp = await fetch(
    `${baseUrl.replace(/\/+$/, "")}/api/v1/users/${encodeURIComponent(username)}/tokens`,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Basic ${basicAuth}`,
      },
      body: JSON.stringify({
        name: `e2e-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`,
        scopes: ["write:repository", "write:issue", "write:package", "read:user"],
      }),
      signal: AbortSignal.timeout(15_000),
    }
  );
  if (tokResp.ok) {
    const tokJson = await tokResp.json();
    token = tokJson?.sha1 ?? "";
  }

  return { username, email, password: pw, token, created, repos };
}

async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: "string", default: process.env.FORGEJO_URL ?? "http://127.0.0.1:3000" },
      token: { type: "string", default: process.env.FORGEJO_TOKEN ?? "" },
      username: { type: "string", default: process.env.FORGEJO_E2E_USER ?? "foundry-e2e-user" },
      email: { type: "string" },
      password: { type: "string", default: process.env.FORGEJO_E2E_PASSWORD ?? "" },
      permission: { type: "string", default: "admin" },
      repo: { type: "string", multiple: true, default: [] },
    },
  });

  const email = values.email ?? `${values.username}@foundry.localhost`;
  const result = await ensureUser({
    baseUrl: values.url,
    adminToken: values.token,
    username: values.username,
    email,
    password: values.password,
    repos: values.repo,
    permission: values.permission,
  });
  console.log(
    `[foundry-provision-user] user=${result.username} created=${result.created} repos=[${result.repos.join(", ") || "none"}]`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
}
