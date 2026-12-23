import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { ensureBucket, resolvePagesPrefix, uploadDir } from "../../scripts/s3-assets.mjs";

const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_ASSETS_BUCKET ?? "foundry-pages";
const PAGES_BASE_URL = (
  process.env.PAGES_BASE_URL ?? `${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}`
).replace(/\/$/, "");

test.describe("Foundry Pages on RustFS (site / pr / tmp + anonymous access & iframe embed)", () => {
  test("publishes raw HTML to site, pr, and tmp prefixes, denies bucket listing, and embeds in iframe", async ({
    page,
  }, testInfo) => {
    const suffix = crypto.randomBytes(3).toString("hex");
    await ensureBucket({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      bucket: RUSTFS_BUCKET,
      publicRead: true,
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-pages-e2e-"));
    try {
      const variants = [
        {
          label: "site",
          prefix: resolvePagesPrefix({ owner: "foundry-admin", repo: "wiki", kind: "site" }),
          heading: `Foundry Wiki Site (${suffix})`,
        },
        {
          label: "pr",
          prefix: resolvePagesPrefix({
            owner: "foundry-admin",
            repo: "research",
            kind: "pr",
            ref: `e2e-${suffix}`,
          }),
          heading: `PR Preview e2e-${suffix}`,
        },
        {
          label: "tmp",
          prefix: resolvePagesPrefix({ kind: "tmp", ref: `scratch-${suffix}` }),
          heading: `Quick Temp Page (${suffix})`,
        },
      ];

      const publishedUrls: Array<{ label: string; url: string; heading: string }> = [];

      for (const v of variants) {
        const dir = path.join(tmpDir, v.label);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, "index.html"),
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>${v.heading}</title></head>` +
            `<body style="font-family:system-ui;padding:24px"><main><h1>${v.heading}</h1>` +
            `<p data-testid="prefix">${v.prefix}</p></main></body></html>`
        );
        fs.writeFileSync(
          path.join(dir, "meta.json"),
          JSON.stringify({ prefix: v.prefix, variant: v.label, suffix })
        );

        const res = await uploadDir({
          endpoint: RUSTFS_ENDPOINT,
          accessKey: RUSTFS_ACCESS_KEY,
          secretKey: RUSTFS_SECRET_KEY,
          bucket: RUSTFS_BUCKET,
          prefix: v.prefix,
          localDir: dir,
          compressText: "none",
        });
        expect(res.count).toBe(2);
        expect(res.compressText).toBe("none");
        expect(res.rawBytes).toBe(res.wireBytes);
        publishedUrls.push({
          label: v.label,
          url: `${PAGES_BASE_URL}/${v.prefix}/index.html`,
          heading: v.heading,
        });
      }

      // 1. Verify anonymous bucket listing is denied (s3:GetObject only, no s3:ListBucket)
      await test.step("verify.bucket-list-denied", async () => {
        const listResp = await fetch(`${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}/`);
        expect(listResp.status).toBe(403);
      });

      // 2. Load each published page directly in Chromium (HTTP 200, text/html, zero console errors)
      const consoleErrors: string[] = [];
      page.on("pageerror", (err) => consoleErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      for (const item of publishedUrls) {
        await test.step(`render.${item.label}`, async () => {
          const resp = await page.goto(item.url, { waitUntil: "domcontentloaded" });
          expect(resp?.status()).toBe(200);
          expect(resp?.headers()["content-type"]).toContain("text/html");
          expect(resp?.headers()["content-encoding"]).toBeUndefined();
          await expect(page.getByRole("heading", { name: item.heading })).toBeVisible();
        });
      }

      // 3. Verify iframe embedding works (as used by wiki/portal embedding foundry-pages)
      await test.step("verify.iframe-embed", async () => {
        const target = publishedUrls[0];
        await page.setContent(
          `<!doctype html><html><body style="margin:0;padding:16px;font-family:system-ui">` +
            `<h2>Portal Host</h2>` +
            `<iframe data-testid="pages-frame" src="${target.url}" style="width:100%;height:260px;border:1px solid #cbd5e1"></iframe>` +
            `</body></html>`
        );
        const frame = page.frameLocator('[data-testid="pages-frame"]');
        await expect(frame.getByRole("heading", { name: target.heading })).toBeVisible();

        const shotPath = testInfo.outputPath("foundry-pages-iframe.png");
        await page.screenshot({ path: shotPath, fullPage: true });
        await testInfo.attach("foundry-pages-iframe", {
          path: shotPath,
          contentType: "image/png",
        });
      });

      expect(consoleErrors).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
