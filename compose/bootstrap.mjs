#!/usr/bin/env node
/**
 * Idempotent, declarative local-dev bootstrap for the Foundry Docker Compose stack.
 *
 * Zero-dependency Node.js ESM:
 *   1. Reads users, least-privilege token scopes, and repo grants from config/identities.json
 *   2. Starts Forgejo and provisions all declared users + tokens into .local/dev-auth.env (0600)
 *   3. Auto-registers and starts the rootless Forgejo Actions runner
 *   4. Reconciles declarative repositories from config/repos.json
 *   5. Wires declared collaborator grants and Forgejo Actions secrets
 */

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureBucket } from "../scripts/s3-assets.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const COMPOSE_FILE = path.join(SCRIPT_DIR, "compose.yaml");
const LOCAL_DIR = path.join(REPO_ROOT, ".local");
const AUTH_FILE = path.join(LOCAL_DIR, "dev-auth.env");

function loadAuthEnv(filePath) {
  const env = {};
  if (!fs.existsSync(filePath)) return env;
  for (const line of fs.readFileSync(filePath, "utf-8").split(/\r?\n/)) {
    const m = line.match(/^export\s+([A-Z0-9_]+)="(.*)"$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

function compose(args, env, capture = false) {
  return execFileSync("docker", ["compose", "-f", COMPOSE_FILE, ...args], {
    env,
    stdio: capture ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
    encoding: "utf-8",
  });
}

function forgejoCli(args, env, capture = false) {
  return compose(["exec", "-T", "-u", "git", "forgejo", "forgejo", ...args], env, capture);
}

async function api(url, { token, method = "GET", payload } = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `token ${token}`;
  const init = { method, headers, signal: AbortSignal.timeout(15_000) };
  if (payload !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(payload);
  }
  const resp = await fetch(url, init);
  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`Forgejo API ${method} ${url} failed (${resp.status}): ${body}`);
  }
  return resp;
}

async function waitForForgejo(forgejoUrl, timeoutSec = 45) {
  console.log(`==> Waiting for Forgejo API at ${forgejoUrl}/api/v1/version...`);
  for (let i = 0; i < timeoutSec; i++) {
    try {
      await api(`${forgejoUrl}/api/v1/version`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error(`Forgejo at ${forgejoUrl} did not become ready within ${timeoutSec}s.`);
}

/**
 * Verify a Forgejo token has `write:organization` authority without mutating
 * any organization: Forgejo enforces OAuth scopes before org lookup, returning
 * HTTP 403 for missing/read-only org scope and HTTP 404 when write scope passes.
 */
export async function hasRequiredOrgWriteScope(forgejoUrl, token, fetchImpl = fetch) {
  const resp = await fetchImpl(
    `${String(forgejoUrl).replace(/\/+$/, "")}/api/v1/orgs/__foundry_scope_probe_nonexistent__`,
    {
      method: "DELETE",
      headers: { Accept: "application/json", Authorization: `token ${token}` },
      signal: AbortSignal.timeout(15_000),
    }
  );
  return resp.status === 404;
}

async function ensureUserAndToken(user, password, existingToken, savedScopes, forgejoUrl, env) {
  const { username, email, role, scopes } = user;
  const isAdmin = role === "admin";
  const scopeStr = scopes.join(",");

  console.log(`==> Ensuring Forgejo ${role} user (${username})...`);
  const listOut = forgejoCli(
    ["admin", "user", "list", ...(isAdmin ? ["--admin"] : [])],
    env,
    true
  );
  const existingUsers = new Set(
    listOut
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.trim().split(/\s+/)[1])
      .filter(Boolean)
  );

  if (existingUsers.has(username)) {
    console.log(`    User ${username} already exists.`);
  } else {
    forgejoCli(
      [
        "admin", "user", "create",
        ...(isAdmin ? ["--admin"] : []),
        "--username", username,
        "--email", email,
        "--password", password,
        "--must-change-password=false",
      ],
      env
    );
  }

  if (existingToken && (!savedScopes || savedScopes === scopeStr)) {
    try {
      await api(`${forgejoUrl}/api/v1/user`, { token: existingToken });
      if (scopes.includes("write:organization")) {
        const hasOrgWrite = await hasRequiredOrgWriteScope(forgejoUrl, existingToken);
        if (!hasOrgWrite) {
          throw new Error("Existing token lacks write:organization scope");
        }
      }
      return existingToken;
    } catch {
      // fall through and mint a fresh token
    }
  }

  const tokenName = `${username}-${Math.floor(Date.now() / 1000)}`;
  console.log(`==> Minting API token for ${username} (${scopeStr})...`);
  const raw = forgejoCli(
    [
      "admin", "user", "generate-access-token",
      "--username", username,
      "--token-name", tokenName,
      "--scopes", scopeStr,
      "--raw",
    ],
    env,
    true
  );
  const minted = raw.trim().split(/\r?\n/).pop()?.trim() ?? "";
  if (!minted) throw new Error(`Failed to mint non-empty token for ${username}.`);
  return minted;
}

async function main() {
  fs.mkdirSync(LOCAL_DIR, { recursive: true });
  const saved = loadAuthEnv(AUTH_FILE);
  const cfg = (key, fallback) => process.env[key] || saved[key] || fallback;

  const bindHost = cfg("BIND_HOST", "127.0.0.1");
  const forgejoPort = cfg("FORGEJO_PORT", "3000");
  const forgejoSshPort = cfg("FORGEJO_SSH_PORT", "2222");
  const forgejoUrl = `http://${bindHost}:${forgejoPort}`;
  const forgejoRootUrl = cfg("FORGEJO_ROOT_URL", `${forgejoUrl}/`);
  const runnerName = cfg("FORGEJO_RUNNER_NAME", "foundry-local-runner");
  const identitiesSpec = cfg("IDENTITIES_SPEC", path.join(REPO_ROOT, "config", "identities.json"));
  const reposSpec = cfg("REPOS_SPEC", path.join(REPO_ROOT, "config", "repos.json"));

  const env = {
    ...process.env,
    BIND_HOST: bindHost,
    FORGEJO_PORT: forgejoPort,
    FORGEJO_SSH_PORT: forgejoSshPort,
    FORGEJO_ROOT_URL: forgejoRootUrl,
  };

  const rustfsEndpoint = cfg("RUSTFS_ENDPOINT", "http://127.0.0.1:9000");
  const rustfsAccessKey = cfg("RUSTFS_ACCESS_KEY", "foundry");
  const rustfsSecretKey = cfg("RUSTFS_SECRET_KEY", "foundry-dev-secret");

  console.log("==> Starting RustFS (S3 assets + static HTML store)...");
  compose(["up", "-d", "--remove-orphans", "rustfs"], env);
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${rustfsEndpoint}/health/ready`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  await ensureBucket({
    endpoint: rustfsEndpoint,
    accessKey: rustfsAccessKey,
    secretKey: rustfsSecretKey,
    bucket: "foundry",
    publicReadPrefix: "pages",
  });

  console.log("==> Starting Forgejo...");
  compose(["up", "-d", "--remove-orphans", "forgejo"], env);
  await waitForForgejo(forgejoUrl);

  const identities = JSON.parse(fs.readFileSync(identitiesSpec, "utf-8"));
  const tokens = {};
  const authLines = [
    "# Auto-generated by compose/bootstrap.mjs from config/identities.json — do not commit.",
    `export FORGEJO_URL="${forgejoUrl}"`,
    `export FORGEJO_SSH_PORT="${forgejoSshPort}"`,
    `export RUSTFS_ENDPOINT="${rustfsEndpoint}"`,
    `export RUSTFS_ACCESS_KEY="${rustfsAccessKey}"`,
    `export RUSTFS_SECRET_KEY="${rustfsSecretKey}"`,
    `export RUSTFS_BUCKET="foundry"`,
    `export RUSTFS_ASSETS_BUCKET="foundry"`,
    `export RUSTFS_PAGES_PREFIX="pages"`,
    `export PAGES_BASE_URL="${rustfsEndpoint}/foundry/pages"`,
    `export ASSET_COMPRESS_TEXT="none"`,
    `export BUILDX_CACHE_DRIVER="s3"`,
    `export BUILDX_CACHE_FROM="type=s3,region=us-east-1,bucket=foundry,prefix=cache/buildx,endpoint_url=${rustfsEndpoint},use_path_style=true,access_key_id=${rustfsAccessKey},secret_access_key=${rustfsSecretKey}"`,
    `export BUILDX_CACHE_TO="type=s3,region=us-east-1,bucket=foundry,prefix=cache/buildx,endpoint_url=${rustfsEndpoint},use_path_style=true,access_key_id=${rustfsAccessKey},secret_access_key=${rustfsSecretKey},mode=max,compression=uncompressed"`,
  ];

  for (const user of identities.users) {
    const pwVar = `${user.env_prefix}_PASSWORD`;
    const scopesVar = `${user.env_prefix}_TOKEN_SCOPES`;
    const password = cfg(pwVar, "") || crypto.randomBytes(24).toString("base64url");
    const token = await ensureUserAndToken(
      user,
      password,
      cfg(user.token_env, ""),
      cfg(scopesVar, ""),
      forgejoUrl,
      env
    );
    tokens[user.token_env] = token;
    authLines.push(
      `export ${user.env_prefix}_USER="${user.username}"`,
      `export ${pwVar}="${password}"`,
      `export ${user.token_env}="${token}"`,
      `export ${scopesVar}="${user.scopes.join(",")}"`
    );
  }

  fs.writeFileSync(AUTH_FILE, `${authLines.join("\n")}\n`, { mode: 0o600 });
  fs.chmodSync(AUTH_FILE, 0o600);

  fs.chmodSync(path.join(SCRIPT_DIR, "config", "runner.yaml"), 0o644);

  console.log(`==> Ensuring Forgejo Actions runner (${runnerName}) is registered...`);
  const check = spawnSync(
    "docker",
    [
      "compose", "-f", COMPOSE_FILE,
      "run", "--rm", "--no-deps", "--entrypoint", "sh", "forgejo-runner",
      "-c", "test -s /data/.runner",
    ],
    { env, stdio: "ignore" }
  );
  if (check.status !== 0) {
    const runnerToken = forgejoCli(["actions", "generate-runner-token"], env, true)
      .trim()
      .split(/\r?\n/)
      .pop()
      ?.trim();
    if (!runnerToken) throw new Error("Failed to generate Forgejo Actions runner token.");
    compose(
      [
        "run", "--rm", "--no-deps", "--entrypoint", "forgejo-runner", "forgejo-runner",
        "register", "--no-interactive",
        "--config", "/config/runner.yaml",
        "--instance", "http://forgejo:3000",
        "--token", runnerToken,
        "--name", runnerName,
        "--labels", "self-hosted:host",
      ],
      env
    );
  } else {
    console.log("    Runner registration (/data/.runner) already exists.");
  }

  console.log("==> Starting Forgejo Actions runner...");
  compose(["up", "-d", "--remove-orphans", "forgejo-runner"], env);

  const adminToken = tokens.FORGEJO_TOKEN;
  console.log(`==> Reconciling declarative repositories from ${reposSpec}...`);
  execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "reconcile-repos.mjs"), "--spec", reposSpec, "--mode", "reconcile"],
    {
      env: { ...env, FORGEJO_URL: forgejoUrl, FORGEJO_TOKEN: adminToken },
      stdio: "inherit",
    }
  );

  console.log(`==> Applying declared collaborator grants and Actions secrets from ${identitiesSpec}...`);
  for (const user of identities.users) {
    for (const grant of user.repos ?? []) {
      await api(`${forgejoUrl}/api/v1/repos/${grant.repo}/collaborators/${user.username}`, {
        token: adminToken,
        method: "PUT",
        payload: { permission: grant.permission },
      });
      if (grant.actions_secret) {
        await api(
          `${forgejoUrl}/api/v1/repos/${grant.repo}/actions/secrets/${grant.actions_secret}`,
          {
            token: adminToken,
            method: "PUT",
            payload: { data: tokens[user.token_env] },
          }
        );
      }
    }
  }

  console.log("==> Foundry stack ready:");
  console.log(`    Forgejo:       ${forgejoUrl}`);
  console.log(`    Auth env file: ${AUTH_FILE}`);
}

const isEntrypoint =
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
}
