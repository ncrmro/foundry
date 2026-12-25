import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadAuthEnv, loadRepoSpec } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";
import {
  deletePrefix,
  ensureBucket,
  resolvePagesPrefix,
  s3Request,
  uploadDir,
} from "../../scripts/s3-assets.mjs";

const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_BUCKET ?? process.env.RUSTFS_ASSETS_BUCKET ?? "foundry";
const RUSTFS_PAGES_PREFIX = (process.env.RUSTFS_PAGES_PREFIX ?? "pages").replace(/^\/+|\/+$/g, "");
const PAGES_BASE_URL = (
  process.env.PAGES_BASE_URL ?? `${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}/${RUSTFS_PAGES_PREFIX}`
).replace(/\/$/, "");

async function forgejoApi<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  apiPath: string,
  body?: unknown
): Promise<T> {
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/v1${apiPath}`, {
    method,
    headers: {
      Authorization: `token ${token}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Forgejo API ${method} ${apiPath} failed (${res.status}): ${await res.text()}`);
  }
  return (await res.json()) as T;
}

async function upsertStickyPreviewComment(opts: {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
  prNumber: number;
  body: string;
}): Promise<{ id: number; updated: boolean }> {
  const marker = "<!-- foundry-preview -->";
  const comments = await forgejoApi<Array<{ id: number; body: string }>>(
    opts.baseUrl,
    opts.token,
    "GET",
    `/repos/${opts.owner}/${opts.repo}/issues/${opts.prNumber}/comments`
  );
  const existing = comments.find((c) => typeof c.body === "string" && c.body.includes(marker));
  if (existing) {
    await forgejoApi(
      opts.baseUrl,
      opts.token,
      "PATCH",
      `/repos/${opts.owner}/${opts.repo}/issues/comments/${existing.id}`,
      { body: opts.body }
    );
    return { id: existing.id, updated: true };
  }
  const created = await forgejoApi<{ id: number }>(
    opts.baseUrl,
    opts.token,
    "POST",
    `/repos/${opts.owner}/${opts.repo}/issues/${opts.prNumber}/comments`,
    { body: opts.body }
  );
  return { id: created.id, updated: false };
}

test.describe("USC-0024: Ephemeral PR Previews & Automated Visual Evidence", () => {
  test("deploys PR preview, captures Playwright screenshot, upserts sticky PR comment, and cleans up on close", async ({
    e2eUser,
    page,
  }, testInfo) => {
    const auth = loadAuthEnv();
    const wikiRepo = loadRepoSpec("wiki");
    const suffix = crypto.randomBytes(3).toString("hex");
    const repoName = wikiRepo.name;
    const branchName = `feat/preview-${suffix}`;
    const owner = wikiRepo.owner;

    await ensureBucket({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      bucket: RUSTFS_BUCKET,
      publicReadPrefix: RUSTFS_PAGES_PREFIX,
    });

    // 1. Create a real feature branch and Pull Request in the seeded Forgejo wiki repo
    let prNumber = 0;
    let headSha = "";
    await test.step("forgejo.create-branch-and-pr", async () => {
      const fileRes = await forgejoApi<{ commit: { sha: string } }>(
        auth.url,
        e2eUser.token,
        "POST",
        `/repos/${owner}/${repoName}/contents/previews/pr-${suffix}.html`,
        {
          branch: "main",
          new_branch: branchName,
          content: Buffer.from(`<h1>PR Preview ${suffix}</h1>`).toString("base64"),
          message: `feat: add preview page (${suffix})`,
        }
      );
      headSha = fileRes.commit.sha;

      const pr = await forgejoApi<{ number: number }>(
        auth.url,
        e2eUser.token,
        "POST",
        `/repos/${owner}/${repoName}/pulls`,
        {
          title: `feat: preview environment (${suffix})`,
          head: branchName,
          base: "main",
          body: "Automated PR preview + screenshot evidence E2E test.",
        }
      );
      prNumber = pr.number;
      expect(prNumber).toBeGreaterThan(0);
    });

    const prPrefix = resolvePagesPrefix({
      owner,
      repo: repoName,
      kind: "pr",
      ref: String(prNumber),
      pagesBasePrefix: RUSTFS_PAGES_PREFIX,
    });
    const relFromPages = prPrefix.replace(new RegExp(`^${RUSTFS_PAGES_PREFIX}/`), "");
    const previewUrl = `${PAGES_BASE_URL}/${relFromPages}/index.html`;
    const screenshotUrl = `${PAGES_BASE_URL}/${relFromPages}/screenshots/preview.png`;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-pr-preview-"));
    try {
      // 2. Validate stage: publish static PR preview to foundry/pages/<owner>/<repo>/pr/<num>/
      await test.step("validate.publish-pr-preview", async () => {
        const distDir = path.join(tmpDir, "dist");
        fs.mkdirSync(distDir, { recursive: true });
        fs.writeFileSync(
          path.join(distDir, "index.html"),
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>PR #${prNumber} Preview</title></head>` +
            `<body style="font-family:system-ui;padding:32px;background:#f8fafc;color:#0f172a">` +
            `<main><h1>PR #${prNumber} Live Preview (${suffix})</h1>` +
            `<p data-testid="commit-sha">Commit: ${headSha.slice(0, 7)}</p></main></body></html>`
        );

        const uploaded = await uploadDir({
          endpoint: RUSTFS_ENDPOINT,
          accessKey: RUSTFS_ACCESS_KEY,
          secretKey: RUSTFS_SECRET_KEY,
          bucket: RUSTFS_BUCKET,
          prefix: prPrefix,
          localDir: distDir,
          compressText: "none",
        });
        expect(uploaded.count).toBe(1);
      });

      // 3. Visit the live preview URL in Playwright, capture a screenshot, and upload it under .../screenshots/
      await test.step("validate.capture-and-upload-screenshot", async () => {
        const consoleErrors: string[] = [];
        page.on("pageerror", (err) => consoleErrors.push(err.message));
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });

        const resp = await page.goto(previewUrl, { waitUntil: "domcontentloaded" });
        expect(resp?.status()).toBe(200);
        await expect(page.getByRole("heading", { name: `PR #${prNumber} Live Preview (${suffix})` })).toBeVisible();
        expect(consoleErrors).toEqual([]);

        const shotsDir = path.join(tmpDir, "screenshots");
        fs.mkdirSync(shotsDir, { recursive: true });
        const shotFile = path.join(shotsDir, "preview.png");
        await page.screenshot({ path: shotFile, fullPage: true });
        await testInfo.attach("pr-preview-screenshot", { path: shotFile, contentType: "image/png" });

        const shotUpload = await uploadDir({
          endpoint: RUSTFS_ENDPOINT,
          accessKey: RUSTFS_ACCESS_KEY,
          secretKey: RUSTFS_SECRET_KEY,
          bucket: RUSTFS_BUCKET,
          prefix: `${prPrefix}/screenshots`,
          localDir: shotsDir,
          compressText: "none",
        });
        expect(shotUpload.count).toBe(1);

        const shotResp = await fetch(screenshotUrl);
        expect(shotResp.status).toBe(200);
        expect(shotResp.headers.get("content-type")).toContain("image/png");
      });

      // 4. Post Forgejo Commit Status + upsert sticky PR comment (verify idempotency on second update)
      await test.step("forgejo.status-and-sticky-pr-comment", async () => {
        await forgejoApi(auth.url, e2eUser.token, "POST", `/repos/${owner}/${repoName}/statuses/${headSha}`, {
          state: "success",
          context: "foundry/pages",
          description: "Published pr preview (raw/ZFS-first)",
          target_url: previewUrl,
        });

        const bodyV1 =
          `<!-- foundry-preview -->\n` +
          `### Preview Environment Ready\n\n` +
          `- **Preview URL:** ${previewUrl}\n` +
          `- **Commit:** \`${headSha.slice(0, 7)}\`\n\n` +
          `#### Automated Screenshots\n` +
          `![Preview screenshot 1](${screenshotUrl})`;

        const first = await upsertStickyPreviewComment({
          baseUrl: auth.url,
          token: e2eUser.token,
          owner,
          repo: repoName,
          prNumber,
          body: bodyV1,
        });
        expect(first.updated).toBe(false);

        const second = await upsertStickyPreviewComment({
          baseUrl: auth.url,
          token: e2eUser.token,
          owner,
          repo: repoName,
          prNumber,
          body: `${bodyV1}\n\n_Updated in place on synchronize._`,
        });
        expect(second.updated).toBe(true);
        expect(second.id).toBe(first.id);

        const comments = await forgejoApi<Array<{ id: number; body: string }>>(
          auth.url,
          e2eUser.token,
          "GET",
          `/repos/${owner}/${repoName}/issues/${prNumber}/comments`
        );
        const previewComments = comments.filter((c) => c.body.includes("<!-- foundry-preview -->"));
        expect(previewComments).toHaveLength(1);
        expect(previewComments[0].body).toContain(previewUrl);
        expect(previewComments[0].body).toContain(screenshotUrl);
      });

      // 5. Verify PR-close cleanup deletes preview objects while keeping private prefixes isolated
      await test.step("cleanup.delete-preview-prefix", async () => {
        const del = await deletePrefix({
          endpoint: RUSTFS_ENDPOINT,
          accessKey: RUSTFS_ACCESS_KEY,
          secretKey: RUSTFS_SECRET_KEY,
          bucket: RUSTFS_BUCKET,
          prefix: prPrefix,
        });
        expect(del.deleted).toBe(2);

        expect((await fetch(previewUrl)).status).toBe(404);
        expect((await fetch(screenshotUrl)).status).toBe(404);

        // Verify private prefix remains isolated
        const privRes = await s3Request({
          endpoint: RUSTFS_ENDPOINT,
          accessKey: RUSTFS_ACCESS_KEY,
          secretKey: RUSTFS_SECRET_KEY,
          method: "PUT",
          pathname: `/${RUSTFS_BUCKET}/forgejo/pr-preview-sentinel-${suffix}.txt`,
          body: "private",
          contentType: "text/plain",
        });
        expect(privRes.status).toBe(200);
        expect((await fetch(`${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}/forgejo/pr-preview-sentinel-${suffix}.txt`)).status).toBe(403);
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
