import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadAuthEnv, loadRepoSpec } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";
import {
  PREVIEW_COMMENT_MARKER,
  postCommitStatus,
  upsertStickyPreviewComment,
} from "../../scripts/pr-preview-feedback.mjs";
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

const S3_BASE = {
  endpoint: RUSTFS_ENDPOINT,
  accessKey: RUSTFS_ACCESS_KEY,
  secretKey: RUSTFS_SECRET_KEY,
  bucket: RUSTFS_BUCKET,
};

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
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

test.describe("USC-0024: Ephemeral PR Previews & Automated Visual Evidence", () => {
  test("deploys PR preview, captures Playwright screenshot, upserts sticky PR comment via production helper, and cleans up on close", async ({
    e2eUser,
    page,
  }, testInfo) => {
    const auth = loadAuthEnv();
    const apiBase = `${auth.url.replace(/\/$/, "")}/api/v1`;
    const wikiRepo = loadRepoSpec("wiki");
    const suffix = crypto.randomBytes(3).toString("hex");
    const repoName = wikiRepo.name;
    const owner = wikiRepo.owner;
    const repoSlug = `${owner}/${repoName}`;
    const branchName = `feat/preview-${suffix}`;
    const siblingPrRef = String(900000 + parseInt(suffix.slice(0, 4), 16));

    await ensureBucket({ ...S3_BASE, publicReadPrefix: RUSTFS_PAGES_PREFIX });

    let prNumber = 0;
    let headShaV1 = "";
    let headShaV2 = "";
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-pr-preview-"));

    const siblingPrefix = resolvePagesPrefix({
      owner,
      repo: repoName,
      kind: "pr",
      ref: siblingPrRef,
      pagesBasePrefix: RUSTFS_PAGES_PREFIX,
    });
    const siblingUrl = `${PAGES_BASE_URL}/${siblingPrefix.replace(new RegExp(`^${RUSTFS_PAGES_PREFIX}/`), "")}/index.html`;

    try {
      // 1. Create a real feature branch and Pull Request in the seeded Forgejo wiki repo
      await test.step("forgejo.create-branch-and-pr", async () => {
        const fileRes = await forgejoApi<{ commit: { sha: string } }>(
          auth.url,
          e2eUser.token,
          "POST",
          `/repos/${repoSlug}/contents/previews/pr-${suffix}.html`,
          {
            branch: "main",
            new_branch: branchName,
            content: Buffer.from(`<h1>PR Preview ${suffix}</h1>`).toString("base64"),
            message: `feat: add preview page (${suffix})`,
          }
        );
        headShaV1 = fileRes.commit.sha;

        const pr = await forgejoApi<{ number: number }>(
          auth.url,
          e2eUser.token,
          "POST",
          `/repos/${repoSlug}/pulls`,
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

      // Seed a sibling PR preview to verify cleanup never deletes adjacent PRs
      await test.step("validate.seed-sibling-preview", async () => {
        const sibDir = path.join(tmpDir, "sibling");
        fs.mkdirSync(sibDir, { recursive: true });
        fs.writeFileSync(path.join(sibDir, "index.html"), "<h1>Sibling PR</h1>");
        await uploadDir({ ...S3_BASE, prefix: siblingPrefix, localDir: sibDir, compressText: "none" });
        expect((await fetch(siblingUrl)).status).toBe(200);
      });

      // 2. Validate stage: publish static PR preview to foundry/pages/<owner>/<repo>/pr/<num>/
      await test.step("validate.publish-pr-preview", async () => {
        const distDir = path.join(tmpDir, "dist");
        fs.mkdirSync(distDir, { recursive: true });
        fs.writeFileSync(
          path.join(distDir, "index.html"),
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>PR #${prNumber} Preview</title></head>` +
            `<body style="font-family:system-ui;padding:32px;background:#f8fafc;color:#0f172a">` +
            `<main><h1>PR #${prNumber} Live Preview (${suffix})</h1>` +
            `<p data-testid="commit-sha">Commit: ${headShaV1.slice(0, 7)}</p></main></body></html>`
        );

        const uploaded = await uploadDir({
          ...S3_BASE,
          prefix: prPrefix,
          localDir: distDir,
          compressText: "none",
        });
        expect(uploaded.count).toBe(1);
      });

      // 3. Visit live preview in Playwright, capture screenshot, upload under .../screenshots/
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
          ...S3_BASE,
          prefix: `${prPrefix}/screenshots`,
          localDir: shotsDir,
          compressText: "none",
        });
        expect(shotUpload.count).toBe(1);

        const shotResp = await fetch(screenshotUrl);
        expect(shotResp.status).toBe(200);
        expect(shotResp.headers.get("content-type")).toContain("image/png");
      });

      // 4. Exercise production feedback helper on initial push + second commit (synchronize)
      await test.step("forgejo.status-and-sticky-pr-comment", async () => {
        await postCommitStatus({
          apiBase,
          token: e2eUser.token,
          repoSlug,
          commitSha: headShaV1,
          kind: "pr",
          previewUrl,
        });

        const first = await upsertStickyPreviewComment({
          apiBase,
          token: e2eUser.token,
          repoSlug,
          prNumber,
          action: "publish",
          previewUrl,
          commitSha: headShaV1,
          screenshotUrls: [screenshotUrl],
        });
        expect(first.updated).toBe(false);

        // Push a second commit to simulate synchronize
        const v2Res = await forgejoApi<{ commit: { sha: string } }>(
          auth.url,
          e2eUser.token,
          "POST",
          `/repos/${repoSlug}/contents/previews/pr-${suffix}-v2.html`,
          {
            branch: branchName,
            content: Buffer.from(`<h1>PR Preview ${suffix} v2</h1>`).toString("base64"),
            message: `feat: update preview page (${suffix})`,
          }
        );
        headShaV2 = v2Res.commit.sha;

        const second = await upsertStickyPreviewComment({
          apiBase,
          token: e2eUser.token,
          repoSlug,
          prNumber,
          action: "publish",
          previewUrl,
          commitSha: headShaV2,
          screenshotUrls: [screenshotUrl],
        });
        expect(second.updated).toBe(true);
        expect(second.id).toBe(first.id);

        const comments = await forgejoApi<Array<{ id: number; body: string }>>(
          auth.url,
          e2eUser.token,
          "GET",
          `/repos/${repoSlug}/issues/${prNumber}/comments`
        );
        const previewComments = comments.filter((c) => c.body.includes(PREVIEW_COMMENT_MARKER));
        expect(previewComments).toHaveLength(1);
        expect(previewComments[0].body).toContain(previewUrl);
        expect(previewComments[0].body).toContain(screenshotUrl);
        expect(previewComments[0].body).toContain(headShaV2.slice(0, 7));
      });

      // 5. Close PR, delete preview prefix, update sticky comment, and verify sibling PR survives
      await test.step("cleanup.close-pr-and-delete-preview", async () => {
        await forgejoApi(auth.url, e2eUser.token, "PATCH", `/repos/${repoSlug}/pulls/${prNumber}`, {
          state: "closed",
        });

        const del = await deletePrefix({ ...S3_BASE, prefix: prPrefix });
        expect(del.deleted).toBe(2);

        const cleaned = await upsertStickyPreviewComment({
          apiBase,
          token: e2eUser.token,
          repoSlug,
          prNumber,
          action: "delete",
          previewUrl,
        });
        expect(cleaned.updated).toBe(true);
        expect(cleaned.body).toContain("Preview Environment Cleaned Up");

        // Anonymous callers lack ListBucket, so a missing key can also return 403.
        // Require an authenticated 404 for both objects to distinguish deletion from denial.
        for (const [url, key] of [[previewUrl, "index.html"], [screenshotUrl, "screenshots/preview.png"]]) {
          const head = await s3Request({
            ...S3_BASE, method: "HEAD", pathname: `/${RUSTFS_BUCKET}/${prPrefix}/${key}`,
          });
          expect(head.status).toBe(404);
          expect([403, 404]).toContain((await fetch(url)).status);
        }
        // Sibling PR preview must remain untouched
        expect((await fetch(siblingUrl)).status).toBe(200);
      });
    } finally {
      // Clean up sibling preview, PR, branch, and temp dir
      await deletePrefix({ ...S3_BASE, prefix: siblingPrefix }).catch(() => {});
      if (prNumber > 0) {
        await forgejoApi(auth.url, e2eUser.token, "PATCH", `/repos/${repoSlug}/pulls/${prNumber}`, {
          state: "closed",
        }).catch(() => {});
      }
      const branchPath = branchName.split("/").map(encodeURIComponent).join("/");
      await forgejoApi(auth.url, e2eUser.token, "DELETE", `/repos/${repoSlug}/branches/${branchPath}`).catch(
        () => {}
      );
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
