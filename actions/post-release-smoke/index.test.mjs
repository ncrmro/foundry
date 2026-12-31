import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  computeSmokeDiff,
  emitWorkflowAnnotations,
  formatDiffSummaryMarkdown,
  isSitemapIndex,
  matchesCommitSha,
  parseSitemapUrls,
  pruneExpiredSmokeRuns,
  sampleRandomPages,
  sanitizeAnnotationValue,
  validateRobotsTxt,
  validateSiteName,
  validateSocialGraph,
} from "./diff.mjs";
import { buildSiteAuditAtif, checkWellKnownRelease, resolveSitemapPageUrls, writeGitHubOutputs } from "./index.mjs";
import { signS3Request } from "./s3-sigv4.mjs";

test("signS3Request produces deterministic SigV4 signature with byte-order query sorting", async () => {
  const fixedNow = new Date("2026-12-31T00:00:00.000Z");
  const headers = await signS3Request(
    "http://rustfs.local:9000/foundry/pages/ncrmro/wiki/smoke-cache/latest.json?z=1&A=2",
    "PUT",
    Buffer.from('{"ok":true}'),
    { accessKeyId: "ak-test", secretAccessKey: "sk-test", region: "us-east-1" },
    fixedNow,
  );
  assert.equal(headers["x-amz-date"], "20261231T000000Z");
  assert.match(headers.authorization, /^AWS4-HMAC-SHA256 Credential=ak-test\/20261231\/us-east-1\/s3\/aws4_request/);
});

test("parseSitemapUrls + sampleRandomPages excludes root/XML and selects 3 unique pages", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>https://wiki.ncrmro.com/</loc></url>
    <url><loc>https://wiki.ncrmro.com/artifacts</loc></url>
    <url><loc>https://wiki.ncrmro.com/about</loc></url>
    <url><loc>https://wiki.ncrmro.com/status</loc></url>
    <url><loc>https://wiki.ncrmro.com/changelog</loc></url>
    <url><loc>https://wiki.ncrmro.com/sitemap-0.xml</loc></url>
  </urlset>`;
  const urls = parseSitemapUrls(xml);
  assert.equal(urls.length, 6);
  const first = sampleRandomPages(urls, 3, "seed-42");
  const second = sampleRandomPages(urls, 3, "seed-42");
  assert.equal(first.length, 3);
  assert.equal(new Set(first).size, 3);
  assert.ok(!first.includes("https://wiki.ncrmro.com/"));
  assert.ok(!first.includes("https://wiki.ncrmro.com/sitemap-0.xml"));
  assert.deepEqual(first, second);
});

test("resolveSitemapPageUrls traverses Astro <sitemapindex> into child sitemaps", async () => {
  const indexXml = `<?xml version="1.0" encoding="UTF-8"?>
  <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <sitemap><loc>https://ncrmro.com/sitemap-0.xml</loc></sitemap>
  </sitemapindex>`;
  const childXml = `<?xml version="1.0" encoding="UTF-8"?>
  <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>https://ncrmro.com/about/</loc></url>
    <url><loc>https://ncrmro.com/posts/?a=1&amp;b=2</loc></url>
  </urlset>`;
  assert.equal(isSitemapIndex(indexXml), true);
  assert.equal(isSitemapIndex(childXml), false);

  const fetchImpl = async (url) => {
    if (String(url).endsWith("/sitemap-index.xml")) return new Response(indexXml, { status: 200 });
    if (String(url).endsWith("/sitemap-0.xml")) return new Response(childXml, { status: 200 });
    return new Response("Not found", { status: 404 });
  };
  const resolved = await resolveSitemapPageUrls("https://ncrmro.com", "ncrmro.com", "https://ncrmro.com/sitemap-index.xml", fetchImpl);
  assert.deepEqual(resolved.urls, ["https://ncrmro.com/about/", "https://ncrmro.com/posts/?a=1&b=2"]);
});

test("checkWellKnownRelease rejects HTML fallback, supports short-vs-full SHA prefix, and never synthesizes SHA", async () => {
  assert.equal(matchesCommitSha("deadbeef1234", "deadbeef1234567890abcdef1234567890abcdef"), true);
  assert.equal(matchesCommitSha("1111111", "2222222"), false);

  // HTML fallback on /.well-known/release.json, valid JSON on /version.json
  const fetchImpl = async (url) => {
    if (String(url).includes("/.well-known/release.json")) {
      return new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response(JSON.stringify({ commit_sha: "deadbeef1234" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const ok = await checkWellKnownRelease("https://ncrmro.com", "deadbeef1234567890abcdef1234567890abcdef", true, fetchImpl);
  assert.equal(ok.sha, "deadbeef1234");
  assert.equal(ok.endpoint, "/version.json");

  // Missing SHA must fail when expectedSha is provided
  await assert.rejects(
    checkWellKnownRelease("https://ncrmro.com", "deadbeef1234", true, async () => new Response(JSON.stringify({}), { status: 200 })),
    /Expected release SHA/,
  );
});

test("validateSiteName, sanitizeAnnotationValue, and writeGitHubOutputs block injection", () => {
  assert.equal(validateSiteName("wiki.ncrmro.com"), "wiki.ncrmro.com");
  assert.throws(() => validateSiteName("../evil"));
  assert.throws(() => validateSiteName("a/b"));
  assert.equal(sanitizeAnnotationValue("bad\n::error::inject%20"), "bad%0A::error::inject%2520");

  const tmp = path.join(os.tmpdir(), `gh-out-${Date.now()}.txt`);
  writeGitHubOutputs({ release_sha: "abc1234\nevil=true" }, tmp);
  const content = fs.readFileSync(tmp, "utf8");
  fs.unlinkSync(tmp);
  assert.equal(content.trim(), "release_sha=abc1234 evil=true");
});

test("validateRobotsTxt and validateSocialGraph enforce required discovery metadata", () => {
  const okRobots = validateRobotsTxt("User-agent: *\nAllow: /\nSitemap: https://wiki.ncrmro.com/sitemap.xml\n");
  assert.equal(okRobots.ok, true);
  assert.equal(validateRobotsTxt("Disallow: /\n").ok, false);

  const okSocial = validateSocialGraph({
    "og:title": "Dashboard",
    "og:description": "Wiki",
    "og:type": "website",
    "og:url": "https://wiki.ncrmro.com/",
    "og:image": "https://wiki.ncrmro.com/og-card.svg",
    "twitter:card": "summary_large_image",
  });
  assert.equal(okSocial.ok, true);
  assert.equal(validateSocialGraph({ "og:title": "Only title" }).ok, false);
});

test("computeSmokeDiff ignores SHA-only bumps, checks mode parity, and emits escaped annotations", () => {
  const base = {
    site: "wiki.ncrmro.com",
    releaseSha: "aaa1111",
    lighthouse: { mode: "lighthouse", performance: 98, accessibility: 100, best_practices: 100, seo: 100 },
    robotsSha256: "r1",
    sitemapUrls: ["https://wiki.ncrmro.com/", "https://wiki.ncrmro.com/about"],
    socialMeta: { "og:title": "Dashboard v1" },
    screenshots: { "main-home.png": { sha256: "img-a", bytes: 1000 } },
  };
  const shaOnly = { ...base, releaseSha: "bbb2222" };
  assert.equal(computeSmokeDiff(base, shaOnly).hasDiff, false);

  const next = {
    ...base,
    releaseSha: "ccc3333",
    lighthouse: { mode: "lighthouse", performance: 90, accessibility: 100, best_practices: 100, seo: 100 },
    screenshots: { "main-home.png": { sha256: "img-b", bytes: 1200 } },
  };
  const diff = computeSmokeDiff(base, next);
  assert.equal(diff.hasDiff, true);
  assert.equal(diff.visualDiffs.length, 1);
  assert.equal(diff.lighthouseRegressions.length, 1);

  const md = formatDiffSummaryMarkdown(diff, {
    site: "wiki.ncrmro.com",
    releaseSha: "ccc3333",
    retention: { ttlDays: 7, expiresAt: "2027-01-07T00:00:00.000Z" },
    lighthouse: next.lighthouse,
    sampledPages: [{ path: "/about" }],
  });
  const logs = [];
  emitWorkflowAnnotations(diff, md, { summaryPath: "", log: (line) => logs.push(line) });
  assert.ok(logs.some((l) => l.startsWith("::warning title=Post-release Lighthouse regression::")));
  assert.ok(logs.some((l) => l.startsWith("::notice title=Post-release smoke diff::")));
});

test("pruneExpiredSmokeRuns refuses unsafe keys, fails closed on 503 GET, and retains failed DELETEs", async () => {
  const indexKey = "pages/ncrmro/wiki/wiki.ncrmro.com/smoke-runs/index.json";
  const s3 = { endpoint: "http://rustfs.local:9000", bucket: "foundry", accessKeyId: "ak", secretAccessKey: "sk", region: "us-east-1" };

  // Transient 503 on GET must throw (never wipe index.json!)
  await assert.rejects(
    pruneExpiredSmokeRuns(s3, indexKey, { runId: "new", expiresAt: "2027-03-01T00:00:00.000Z", keys: [] }, {
      fetchImpl: async () => new Response("unavailable", { status: 503 }),
    }),
    /S3 GET .* failed \(503\)/,
  );

  const store = new Map();
  store.set(
    indexKey,
    JSON.stringify({
      runs: [
        {
          runId: "evil-run",
          expiresAt: "2026-01-01T00:00:00.000Z",
          keys: [
            "pages/ncrmro/wiki/wiki.ncrmro.com/current.json",
            "pages/ncrmro/wiki/wiki.ncrmro.com/smoke-runs/evil-run/main-home.png",
          ],
        },
        {
          runId: "locked-run",
          expiresAt: "2026-01-01T00:00:00.000Z",
          keys: ["pages/ncrmro/wiki/wiki.ncrmro.com/smoke-runs/locked-run/main-home.png"],
        },
      ],
    }),
  );

  const deleted = [];
  const fetchImpl = async (url, init = {}) => {
    const key = new URL(String(url)).pathname.replace(/^\/[^/]+\//, "");
    const method = (init.method || "GET").toUpperCase();
    if (method === "GET") return store.has(key) ? new Response(store.get(key), { status: 200 }) : new Response(null, { status: 404 });
    if (method === "PUT") {
      store.set(key, Buffer.from(init.body).toString("utf8"));
      return new Response(null, { status: 200 });
    }
    if (method === "DELETE") {
      if (key.includes("locked-run")) return new Response("denied", { status: 403 });
      deleted.push(key);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 405 });
  };

  const res = await pruneExpiredSmokeRuns(
    s3,
    indexKey,
    { runId: "new-run", expiresAt: "2027-03-01T00:00:00.000Z", keys: [] },
    { nowMs: Date.parse("2027-01-01T00:00:00.000Z"), fetchImpl },
  );
  // current.json was NEVER deleted; locked-run stayed active because DELETE returned 403
  assert.deepEqual(deleted, ["pages/ncrmro/wiki/wiki.ncrmro.com/smoke-runs/evil-run/main-home.png"]);
  assert.deepEqual(res.pruned, ["evil-run"]);
  assert.equal(res.activeCount, 2);
});

test("buildSiteAuditAtif produces ATIF-v1.8 website_audit payload compatible with data-lake site_audit", () => {
  const atif = buildSiteAuditAtif({
    site: "ncrmro.com",
    releaseSha: "c2d4a54dde0a7200619874dfd130a6f9dafb93e8",
    ranAt: "2026-12-31T08:00:00.000Z",
    wellKnown: { path: "/version.json" },
    robots: { sha256: "abc123" },
    sitemapUrl: "https://ncrmro.com/sitemap-index.xml",
    sitemapCount: 25,
    sitemapUrls: ["https://ncrmro.com/", "https://ncrmro.com/about"],
    socialGraph: { ok: true },
    lighthouse: { mode: "lighthouse", performance: 95, accessibility: 96, best_practices: 96, seo: 100 },
    sampledPages: [{ path: "/about", status: 200, title: "About" }],
  });
  assert.equal(atif.schema_version, "ATIF-v1.8");
  assert.equal(atif.extra.website_audit.release_id, "c2d4a54dde0a7200619874dfd130a6f9dafb93e8");
  assert.equal(atif.extra.website_audit.lighthouse.performance, 95);
  assert.equal(atif.extra.website_audit.pages.length, 2);
  assert.equal(atif.extra.website_audit.pages[0].path, "/");
  assert.equal(atif.extra.website_audit.pages[1].path, "/about");
});
