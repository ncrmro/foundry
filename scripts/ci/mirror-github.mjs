#!/usr/bin/env node
/**
 * Helpers for .forgejo/workflows/mirror-github.yaml:
 *   node scripts/ci/mirror-github.mjs verify-tag
 *   node scripts/ci/mirror-github.mjs github-token
 *   node scripts/ci/mirror-github.mjs publish-release
 */
import crypto from "node:crypto";

async function verifyTag() {
  const api = `${process.env.GITHUB_SERVER_URL}/api/v1/repos/${process.env.GITHUB_REPOSITORY}`;
  const humans = (process.env.RELEASE_HUMANS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const isPrerelease = process.env.IS_PRERELEASE === "true";
  const res = await fetch(`${api}/pulls?state=closed&sort=recentupdate&limit=50`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error("Cannot verify source PR");
  const match = (await res.json()).find((p) => p.merged && p.merge_commit_sha === process.env.TAG_SHA);
  const verifiedReleasePr = Boolean(
    match &&
      match.head?.repo?.full_name === process.env.GITHUB_REPOSITORY &&
      match.head?.ref === "release/next" &&
      match.base?.ref === "main" &&
      match.title === `chore(main): release ${process.env.RELEASE_TAG}` &&
      humans.includes(match.merged_by?.login),
  );
  if (verifiedReleasePr) return;
  if (isPrerelease && humans.includes(process.env.GITHUB_ACTOR || "")) {
    console.log(`Verified human prerelease tag ${process.env.RELEASE_TAG} pushed by ${process.env.GITHUB_ACTOR}.`);
    return;
  }
  throw new Error(`Unverified release tag ${process.env.RELEASE_TAG}`);
}

async function githubToken() {
  const data = JSON.parse(process.env.SECRET_JSON).data.data || {};
  const mode = (data.auth_mode || "pat").trim();
  if (mode === "pat") {
    if (!data.pat) throw new Error("apps/foundry/github-mirror missing pat");
    process.stdout.write(data.pat.trim());
    return;
  }
  if (mode === "app") {
    const { app_id, installation_id, private_key_pem } = data;
    if (!app_id || !installation_id || !private_key_pem) {
      throw new Error("apps/foundry/github-mirror missing app_id, installation_id, or private_key_pem");
    }
    const now = Math.floor(Date.now() / 1000);
    const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const signingInput = `${b64u({ alg: "RS256", typ: "JWT" })}.${b64u({ iat: now - 30, exp: now + 60, iss: String(app_id) })}`;
    const sig = crypto.createSign("RSA-SHA256").update(signingInput).sign(private_key_pem, "base64url");
    const repoName = process.env.TARGET_REPO.split("/")[1];
    const resp = await fetch(`https://api.github.com/app/installations/${installation_id}/access_tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${signingInput}.${sig}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "foundry-github-mirror",
      },
      body: JSON.stringify({ repositories: [repoName] }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!resp.ok) throw new Error(`GitHub App token exchange failed: HTTP ${resp.status}`);
    const body = await resp.json();
    process.stdout.write(body.token);
    return;
  }
  throw new Error(`Unsupported auth_mode: ${mode}`);
}

async function publishRelease() {
  const headers = {
    Authorization: `Bearer ${process.env.GH_TOKEN}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "foundry-github-mirror",
  };
  const base = `https://api.github.com/repos/${process.env.TARGET_REPO}/releases`;
  const check = await fetch(`${base}/tags/${encodeURIComponent(process.env.TAG)}`, {
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  if (check.ok) {
    console.log(`GitHub Release ${process.env.TAG} already exists.`);
    return;
  }
  if (check.status !== 404) throw new Error("Cannot verify GitHub release state");
  const create = await fetch(base, {
    method: "POST",
    headers,
    body: JSON.stringify({
      tag_name: process.env.TAG,
      name: `Foundry ${process.env.TAG}`,
      prerelease: process.env.TAG.includes("-"),
      generate_release_notes: true,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!create.ok) throw new Error(`GitHub release create failed: HTTP ${create.status}`);
  console.log(`Published GitHub Release ${process.env.TAG}.`);
}

const cmd = process.argv[2];
const handlers = {
  "verify-tag": verifyTag,
  "github-token": githubToken,
  "publish-release": publishRelease,
};
if (!handlers[cmd]) {
  console.error(`Usage: mirror-github.mjs <${Object.keys(handlers).join("|")}>`);
  process.exit(1);
}
handlers[cmd]().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
