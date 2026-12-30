import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateJsonSchema } from "../../scripts/json-schema-2020-12.mjs";
import { validateAtifLeaf } from "../../scripts/validate-atif.mjs";
import {
  buildSanitizedPreviewEnv,
  compareVantageAudits,
  formatPrometheusMetrics,
  isPathAllowedByRobots,
  isValidIsoDate,
  parseBaseContext,
  parseHtmlMetadata,
  parseIndexJsonPaths,
  parseLlmsTxtPaths,
  parseRobotsTxt,
  parseRssPaths,
  parseSitemapXml,
  resolveVantage,
  runWebsiteAudit,
  runPlaywrightCapture,
  startStaticServer,
  summarizeHar,
} from "./index.mjs";

test("parseRobotsTxt & isPathAllowedByRobots evaluate wildcard allow/disallow rules", () => {
  const parsed = parseRobotsTxt(`
User-agent: *
Disallow: /admin/
Allow: /admin/public/
Sitemap: https://example.com/sitemap.xml
`);
  assert.deepEqual(parsed.sitemaps, ["https://example.com/sitemap.xml"]);
  assert.equal(isPathAllowedByRobots("/", parsed.rules), true);
  assert.equal(isPathAllowedByRobots("/admin/secret", parsed.rules), false);
  assert.equal(isPathAllowedByRobots("/admin/public/info", parsed.rules), true);
});

test("parseSitemapXml parses urlset with valid and invalid lastmod dates", () => {
  const parsed = parseSitemapXml(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.com/</loc><lastmod>2026-12-26T00:00:00Z</lastmod></url>
  <url><loc>https://example.com/about</loc><lastmod>not-a-date</lastmod></url>
</urlset>`);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.kind, "urlset");
  assert.equal(parsed.urls.length, 2);
  assert.equal(parsed.urls[0].valid_lastmod, true);
  assert.equal(parsed.urls[1].valid_lastmod, false);

  // Reject truncated XML, missing <loc>, and malformed closing tags
  const truncatedUrlset = parseSitemapXml(
    `<urlset><url><loc>https://example.com/</loc></url><url><loc>https://example.com/trunc`,
  );
  assert.equal(truncatedUrlset.valid, false);

  const missingLocUrl = parseSitemapXml(
    `<urlset><url><loc>https://example.com/</loc></url><url><lastmod>2026-12-26</lastmod></url></urlset>`,
  );
  assert.equal(missingLocUrl.valid, false);

  const truncatedIndex = parseSitemapXml(
    `<sitemapindex><sitemap><loc>https://example.com/sm1.xml</loc></sitemap><sitemap><loc>https://example.com/sm2`,
  );
  assert.equal(truncatedIndex.valid, false);

  const missingLocSitemap = parseSitemapXml(
    `<sitemapindex><sitemap><loc>https://example.com/sm1.xml</loc></sitemap><sitemap></sitemap></sitemapindex>`,
  );
  assert.equal(missingLocSitemap.valid, false);

  // Commented-out <loc> MUST NOT be treated as a real <loc> element (root urlset and sitemapindex)
  const commentedLocUrl = parseSitemapXml(
    `<urlset><url><!-- <loc>https://example.com/</loc> --></url></urlset>`,
  );
  assert.equal(commentedLocUrl.valid, false);

  const commentedLocIndex = parseSitemapXml(
    `<sitemapindex><sitemap><!-- <loc>https://example.com/sm1.xml</loc> --></sitemap></sitemapindex>`,
  );
  assert.equal(commentedLocIndex.valid, false);

  // Decimal and hexadecimal XML character references decode identically to &amp;, while invalid refs fail closed
  const charRefUrlset = parseSitemapXml(
    `<urlset><url><loc>https://example.com/?a=1&#38;b=2&#x26;c=3</loc></url></urlset>`,
  );
  assert.equal(charRefUrlset.valid, true);
  assert.equal(charRefUrlset.urls[0].loc, "https://example.com/?a=1&b=2&c=3");

  const invalidCharRef = parseSitemapXml(
    `<urlset><url><loc>https://example.com/?a=1&#0;b=2</loc></url></urlset>`,
  );
  assert.equal(invalidCharRef.valid, false);

  const bareAmp = parseSitemapXml(
    `<urlset><url><loc>https://example.com/?a=1&b=2</loc></url></urlset>`,
  );
  assert.equal(bareAmp.valid, false);
});

test("parseHtmlMetadata detects canonical, noindex, OpenGraph, and JSON-LD", () => {
  const html = `<!doctype html><html><head>
    <title>Example Home</title>
    <link rel="canonical" href="https://example.com/docs" />
    <meta property="og:title" content="Example Docs" />
    <meta property="og:description" content="Docs summary" />
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage","name":"Docs"}</script>
  </head><body><h1>Docs</h1></body></html>`;
  const meta = parseHtmlMetadata(html, "https://example.com/docs", "");
  assert.equal(meta.canonical_matches_self, true);
  assert.equal(meta.noindex, false);
  assert.equal(meta.has_og, true);
  assert.equal(meta.has_json_ld, true);
  assert.deepEqual(meta.json_ld_types, ["WebPage"]);

  const noindexMeta = parseHtmlMetadata(html, "https://example.com/docs", "noindex, nofollow");
  assert.equal(noindexMeta.noindex, true);
});

test("parseRssPaths, parseLlmsTxtPaths, and parseIndexJsonPaths extract cross-artifact links", () => {
  const rss = parseRssPaths(
    `<rss version="2.0"><channel><item><link>https://example.com/posts/hello</link></item></channel></rss>`
  );
  assert.equal(rss.valid, true);
  assert.equal(rss.paths.has("/posts/hello"), true);

  const llms = parseLlmsTxtPaths(`# Example\n- [Hello](https://example.com/posts/hello)\n- [Docs](/docs)\n`);
  assert.equal(llms.paths.has("/posts/hello"), true);
  assert.equal(llms.paths.has("/docs"), true);

  const idx = parseIndexJsonPaths(JSON.stringify({ items: [{ url: "https://example.com/posts/hello" }] }));
  assert.equal(idx.valid, true);
  assert.equal(idx.paths.has("/posts/hello"), true);
});

test("summarizeHar aggregates minimal HAR entries accurately", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-har-test-"));
  try {
    const harFile = path.join(tmp, "network.har");
    fs.writeFileSync(
      harFile,
      JSON.stringify({
        log: {
          entries: [
            { time: 40, response: { status: 200, _transferSize: 1200, content: { size: 1100 } } },
            { time: 60, response: { status: 404, _transferSize: 300, content: { size: 200 } } },
          ],
        },
      })
    );
    const summary = summarizeHar(harFile);
    assert.equal(summary.present, true);
    assert.equal(summary.request_count, 2);
    assert.equal(summary.failed_requests, 1);
    assert.equal(summary.status_2xx, 1);
    assert.equal(summary.status_4xx, 1);
    assert.equal(summary.transfer_bytes, 1500);
    assert.equal(summary.avg_time_ms, 50);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runWebsiteAudit serves a static bundle, validates discovery artifacts, and emits valid ATIF-v1.8", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-site-audit-"));
  const siteDir = path.join(tmp, "site");
  const outDir = path.join(tmp, "audit-out");
  fs.mkdirSync(path.join(siteDir, "about"), { recursive: true });

  fs.writeFileSync(
    path.join(siteDir, "index.html"),
    `<!doctype html><html lang="en"><head>
      <title>Example Site</title>
      <link rel="canonical" href="https://example.com/" />
      <meta property="og:title" content="Example Site" />
      <meta property="og:description" content="Standardized Foundry website audit fixture" />
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"Example"}</script>
    </head><body><main><h1>Example</h1></main></body></html>`
  );
  fs.writeFileSync(
    path.join(siteDir, "about", "index.html"),
    `<!doctype html><html lang="en"><head>
      <title>About Example</title>
      <link rel="canonical" href="https://example.com/about" />
      <meta property="og:title" content="About Example" />
      <meta property="og:description" content="About page" />
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"AboutPage","name":"About"}</script>
    </head><body><main><h1>About</h1></main></body></html>`
  );
  fs.writeFileSync(path.join(siteDir, "robots.txt"), "User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n");
  fs.writeFileSync(
    path.join(siteDir, "sitemap.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.com/</loc><lastmod>2026-12-26T00:00:00Z</lastmod></url>
  <url><loc>https://example.com/about</loc><lastmod>2026-12-26T00:00:00Z</lastmod></url>
</urlset>`
  );
  fs.writeFileSync(
    path.join(siteDir, "rss.xml"),
    `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Example</title><item><link>https://example.com/about</link></item></channel></rss>`
  );
  fs.writeFileSync(path.join(siteDir, "llms.txt"), "# Example\n- [Home](https://example.com/)\n- [About](https://example.com/about)\n");
  fs.writeFileSync(
    path.join(siteDir, "index.json"),
    JSON.stringify({ items: [{ url: "https://example.com/" }, { url: "https://example.com/about" }] })
  );
  fs.writeFileSync(path.join(siteDir, "version.json"), JSON.stringify({ release_id: "rel-2026.12.26" }));

  try {
    const res = await runWebsiteAudit({
      sourceDir: siteDir,
      outDir,
      runPlaywright: "skip",
      runLighthouse: "skip",
      requireSitemap: true,
      requireLastmod: true,
      requireCanonical: true,
      requireDiscoveryFiles: "robots.txt,sitemap.xml,rss.xml,llms.txt,index.json,version.json",
    });

    assert.equal(res.passed, true, `unexpected failures: ${res.failures.join("; ")}`);
    assert.equal(res.sitemapUrls, 2);
    assert.equal(res.lastmodCoveragePct, 100);
    assert.equal(res.discovery.detected_release_id, "rel-2026.12.26");

    const aboutRow = res.discovery.pages.find((p) => p.path === "/about");
    assert.ok(aboutRow);
    assert.equal(aboutRow.in_sitemap, true);
    assert.equal(aboutRow.in_rss, true);
    assert.equal(aboutRow.in_llms_txt, true);
    assert.equal(aboutRow.in_index_json, true);
    assert.equal(aboutRow.canonical_matches_self, true);
    assert.equal(aboutRow.has_og, true);
    assert.equal(aboutRow.has_json_ld, true);

    const atifErrors = validateAtifLeaf(res.atif);
    assert.deepEqual(atifErrors, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runWebsiteAudit fails closed when required discovery artifacts or lastmod are missing", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-site-audit-fail-"));
  const siteDir = path.join(tmp, "site");
  const outDir = path.join(tmp, "audit-out");
  fs.mkdirSync(siteDir, { recursive: true });
  fs.writeFileSync(path.join(siteDir, "index.html"), "<!doctype html><html><body><h1>Bare</h1></body></html>");
  fs.writeFileSync(
    path.join(siteDir, "sitemap.xml"),
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/</loc></url></urlset>`
  );

  try {
    const res = await runWebsiteAudit({
      sourceDir: siteDir,
      outDir,
      runPlaywright: "skip",
      runLighthouse: "skip",
      requireSitemap: true,
      requireLastmod: true,
      requireCanonical: true,
      requireDiscoveryFiles: "robots.txt,sitemap.xml,llms.txt",
    });
    assert.equal(res.passed, false);
    assert.ok(res.failures.some((f) => f.includes("robots.txt")));
    assert.ok(res.failures.some((f) => f.includes("llms.txt")));
    assert.ok(res.failures.some((f) => f.includes("lastmod")));
    assert.ok(res.failures.some((f) => f.includes("canonical")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("security & edge cases: path traversal prefix bypass, URIError, robots RFC 9309, date rollover, subpath preview, redirect loop, env stripping", async () => {
  // 1. Calendar date rollover rejected
  assert.equal(isValidIsoDate("2026-12-26T00:00:00Z"), true);
  assert.equal(isValidIsoDate("2026-02-31"), false);

  // 2. RFC 9309 consecutive User-agent headers & $ end anchor
  const r = parseRobotsTxt("User-agent: *\nUser-agent: Googlebot\nDisallow: /private$\n");
  assert.equal(isPathAllowedByRobots("/private", r.rules), false);
  assert.equal(isPathAllowedByRobots("/private-open", r.rules), true);

  // 3. Multiple <meta name="robots"> tags & HTML comments ignored
  const html = `<!-- <link rel="canonical" href="https://evil.example/" /> -->
    <html><head>
      <link rel="canonical" href="https://example.com/docs" />
      <meta name="robots" content="follow" />
      <meta name="robots" content="noindex" />
    </head></html>`;
  const m = parseHtmlMetadata(html, "https://example.com/docs", "");
  assert.equal(m.canonical_matches_self, true);
  assert.equal(m.noindex, true);

  // 4. Sanitized preview env strips OIDC & storage credentials
  const cleanEnv = buildSanitizedPreviewEnv({
    PATH: "/usr/bin",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "secret-jwt",
    RUSTFS_SECRET_KEY: "secret-s3",
    FOUNDRY_BOT_TOKEN: "secret-bot",
    NODE_ENV: "production",
  });
  assert.equal(cleanEnv.PATH, "/usr/bin");
  assert.equal(cleanEnv.NODE_ENV, "production");
  assert.equal("ACTIONS_ID_TOKEN_REQUEST_TOKEN" in cleanEnv, false);
  assert.equal("RUSTFS_SECRET_KEY" in cleanEnv, false);
  assert.equal("FOUNDRY_BOT_TOKEN" in cleanEnv, false);

  // 5. startStaticServer blocks sibling prefix escape & handles bad percent-encoding with 400
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-sec-"));
  const siteDir = path.join(tmp, "site");
  const secretDir = path.join(tmp, "site-secret");
  fs.mkdirSync(siteDir, { recursive: true });
  fs.mkdirSync(secretDir, { recursive: true });
  fs.writeFileSync(path.join(siteDir, "index.html"), "<h1>ok</h1>");
  fs.writeFileSync(path.join(secretDir, "key.txt"), "top-secret");

  const srv = await startStaticServer(siteDir);
  try {
    const okRes = await fetch(srv.url);
    assert.equal(okRes.status, 200);
    const badUri = await fetch(`${srv.url}%`);
    assert.equal(badUri.status, 400);
    const escapeRes = await fetch(`${srv.url}..%2Fsite-secret%2Fkey.txt`);
    assert.equal(escapeRes.status, 403);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 6. Subpath preview context normalization & fail-closed redirect loop + custom required file
  const ctx = parseBaseContext("https://pages.example.com/org/repo/pr/42/index.html");
  assert.equal(ctx.basePath, "/org/repo/pr/42/");
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-subpath-"));
  try {
    const res = await runWebsiteAudit({
      targetUrl: "https://pages.example.com/org/repo/pr/42/index.html",
      outDir,
      runPlaywright: "skip",
      runLighthouse: "skip",
      requireSitemap: true,
      requireCanonical: true,
      requireDiscoveryFiles: "robots.txt,sitemap.xml,custom.json",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/org/repo/pr/42/robots.txt")) {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://pages.example.com/org/repo/pr/42/sitemap.xml\n", { status: 200 });
        }
        if (u.endsWith("/org/repo/pr/42/sitemap.xml")) {
          return new Response(`<urlset><url><loc>https://pages.example.com/org/repo/pr/42/</loc><lastmod>2026-12-26T00:00:00Z</lastmod></url><url><loc>https://pages.example.com/org/repo/pr/42/loop</loc><lastmod>2026-12-26T00:00:00Z</lastmod></url></urlset>`, { status: 200 });
        }
        if (u.endsWith("/org/repo/pr/42/loop")) {
          return new Response("", { status: 301, headers: { location: u } });
        }
        if (u.endsWith("/org/repo/pr/42/")) {
          return new Response(`<!doctype html><html><head><link rel="canonical" href="https://pages.example.com/org/repo/pr/42/" /></head><body>hi</body></html>`, { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(res.passed, false);
    assert.ok(res.failures.some((f) => f.includes("custom.json")));
    assert.ok(res.failures.some((f) => f.includes("redirect loop")));
    assert.equal(res.atif.extra.foundry.stages.find((s) => s.id === "discovery").status, "failed");
    const homeRow = res.discovery.pages.find((p) => p.path === "/");
    assert.equal(homeRow.canonical_matches_self, true);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("runWebsiteAudit runs optional test_command with injected TARGET_URL/BASE_URL and stripped secrets", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-wa-testcmd-"));
  const siteDir = path.join(tmp, "site");
  const outPass = path.join(tmp, "out-pass");
  const outFail = path.join(tmp, "out-fail");
  fs.mkdirSync(siteDir, { recursive: true });
  fs.writeFileSync(path.join(siteDir, "robots.txt"), "User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n");
  fs.writeFileSync(
    path.join(siteDir, "sitemap.xml"),
    '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/</loc><lastmod>2026-12-26T00:00:00Z</lastmod></url></urlset>\n'
  );
  fs.writeFileSync(
    path.join(siteDir, "index.html"),
    '<!doctype html><html><head><title>Home</title><link rel="canonical" href="https://example.com/" /></head><body><h1>Hello</h1></body></html>\n'
  );

  const prevSecret = process.env.FORGEJO_BOT_TOKEN;
  process.env.FORGEJO_BOT_TOKEN = "super-secret-token";
  try {
    const passRes = await runWebsiteAudit({
      sourceDir: siteDir,
      outDir: outPass,
      runPlaywright: "skip",
      runLighthouse: "skip",
      requireSitemap: true,
      testCommand:
        'node -e "const u=process.env.BASE_URL; if(!u||!u.startsWith(\'http://127.0.0.1:\')) process.exit(2); if(process.env.FORGEJO_BOT_TOKEN) process.exit(3); fetch(u+\'/\').then(r=>{if(r.status!==200) process.exit(4);});"',
    });
    assert.equal(passRes.passed, true, `expected pass, failures: ${passRes.failures.join(", ")}`);
    assert.equal(passRes.testSuiteResult.status, "ok");
    assert.equal(passRes.atif.extra.website_audit.test_suite.status, "ok");
    assert.equal(passRes.atif.extra.foundry.stages.find((s) => s.id === "test_suite").status, "ok");

    const failRes = await runWebsiteAudit({
      sourceDir: siteDir,
      outDir: outFail,
      runPlaywright: "skip",
      runLighthouse: "skip",
      requireSitemap: true,
      testCommand: "exit 7",
    });
    assert.equal(failRes.passed, false);
    assert.equal(failRes.testSuiteResult.status, "failed");
    assert.equal(failRes.testSuiteResult.exit_code, 7);
    assert.ok(failRes.failures.some((f) => f.includes("test_command exited with code 7")));
    assert.equal(failRes.atif.extra.foundry.stages.find((s) => s.id === "test_suite").status, "failed");
  } finally {
    if (prevSecret === undefined) delete process.env.FORGEJO_BOT_TOKEN;
    else process.env.FORGEJO_BOT_TOKEN = prevSecret;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const evidenceSchema = JSON.parse(fs.readFileSync(new URL("../../schemas/web-evidence-bundle.schema.json", import.meta.url), "utf8"));
const releaseBundle = JSON.parse(fs.readFileSync(new URL("../../examples/usecases/website-evidence-audit/release.json", import.meta.url), "utf8"));

test("release evidence requires audit objects even when earlier stages allow null", () => {
  assert.deepEqual(validateJsonSchema(releaseBundle, evidenceSchema), []);
  for (const field of ["release", "surface", "playwright", "lighthouse"]) {
    const partial = { ...releaseBundle, [field]: null };
    assert.ok(validateJsonSchema(partial, evidenceSchema).length, `release accepted null ${field}`);
    for (const stage of ["ci", "preview"]) {
      assert.deepEqual(validateJsonSchema({ ...partial, stage }, evidenceSchema), []);
    }
    delete partial[field];
    assert.ok(validateJsonSchema(partial, evidenceSchema).length, `release omitted ${field}`);
  }
});

test("web evidence requires full Git IDs for expected and observed revisions", () => {
  const validate = (commitSha, deployCommitSha) => validateJsonSchema({
    ...releaseBundle, commitSha, release: { ...releaseBundle.release, deployCommitSha },
  }, evidenceSchema);
  const sha1 = "ab".repeat(20);
  const sha256 = "cd".repeat(32);
  assert.deepEqual(validate(sha1, sha1), []);
  assert.deepEqual(validate(sha256, sha256), []);
  assert.deepEqual(validate(sha1, null), []);
  assert.ok(validate(null, sha1).length);
  for (const invalid of ["abcdef0", "a".repeat(39), "a".repeat(41), "a".repeat(63), "a".repeat(65), "z".repeat(40)]) {
    assert.ok(validate(invalid, sha1).length, `commitSha accepted ${invalid}`);
    assert.ok(validate(sha1, invalid).length, `deployCommitSha accepted ${invalid}`);
  }
});

test("dual-vantage website-audit tags vantage, enforces expectedReleaseId, emits metrics.prom, and compares independent vantages", async () => {
  assert.equal(resolveVantage("", "edge-a.example.invalid"), "edge-a");
  assert.equal(resolveVantage("", "workstation-1"), "workstation-1");
  assert.equal(resolveVantage("local", "workstation-1"), "local");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-dual-vantage-"));
  const siteDir = path.join(tmp, "site");
  const outA = path.join(tmp, "out-a");
  const outB = path.join(tmp, "out-b");
  const outUnverified = path.join(tmp, "out-unverified");
  const outMismatch = path.join(tmp, "out-mismatch");
  const outCmp = path.join(tmp, "out-cmp");
  fs.mkdirSync(siteDir, { recursive: true });
  fs.writeFileSync(path.join(siteDir, "index.html"), "<!doctype html><html><head><title>Prod</title></head><body>ok</body></html>");
  fs.writeFileSync(path.join(siteDir, "robots.txt"), "User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n");
  fs.writeFileSync(
    path.join(siteDir, "sitemap.xml"),
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/</loc><lastmod>2026-12-29T00:00:00Z</lastmod></url></urlset>`
  );
  fs.writeFileSync(
    path.join(siteDir, "version.json"),
    JSON.stringify({ release_id: "rel-2026.12.29", commit_sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678" })
  );

  const sharedSrv = await startStaticServer(siteDir);
  try {
    const resA = await runWebsiteAudit({
      targetUrl: sharedSrv.url,
      outDir: outA,
      vantage: "vantage-a",
      vantageHost: "host-a",
      org: "example-org",
      site: "example.com",
      env: "prod",
      expectedReleaseId: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      runPlaywright: "skip",
      runLighthouse: "skip",
      requireDiscoveryFiles: "robots.txt,sitemap.xml,version.json",
    });
    const resB = await runWebsiteAudit({
      targetUrl: sharedSrv.url,
      outDir: outB,
      vantage: "vantage-b",
      vantageHost: "host-b",
      org: "example-org",
      site: "example.com",
      env: "prod",
      expectedReleaseId: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      runPlaywright: "skip",
      runLighthouse: "skip",
      requireDiscoveryFiles: "robots.txt,sitemap.xml,version.json",
    });

    assert.equal(resA.passed, true);
    assert.equal(resB.passed, true);
    assert.equal(resA.vantage, "vantage-a");
    assert.equal(resB.vantage, "vantage-b");
    assert.equal(resA.atif.extra.website_audit.vantage, "vantage-a");
    assert.equal(resB.atif.extra.website_audit.vantage, "vantage-b");
    assert.deepEqual(resA.discovery.endpoints.sitemap_xml.urls, ["https://example.com/"]);

    const promA = fs.readFileSync(resA.promMetricsPath, "utf8");
    assert.match(promA, /web_surface_audit_check_status\{org="example-org",site="example\.com",env="prod",vantage="vantage-a",check="sitemap_xml"\} 1/);
    assert.match(promA, /web_release_version_match\{org="example-org",site="example\.com",env="prod",vantage="vantage-a"\} 1/);

    // Regression: when expectedReleaseId is omitted, release_verification is unverified and web_release_version_match is NOT emitted
    const unverifiedRes = await runWebsiteAudit({
      sourceDir: siteDir,
      outDir: outUnverified,
      vantage: "vantage-a",
      org: "example-org",
      site: "example.com",
      env: "prod",
      runPlaywright: "skip",
      runLighthouse: "skip",
      requireDiscoveryFiles: "robots.txt,sitemap.xml,version.json",
    });
    assert.equal(unverifiedRes.passed, true);
    assert.equal(unverifiedRes.releaseVerification.status, "unverified");
    assert.equal(unverifiedRes.releaseVerification.matched, null);
    assert.doesNotMatch(fs.readFileSync(unverifiedRes.promMetricsPath, "utf8"), /web_release_version_match/);

    const promWithLh = formatPrometheusMetrics({
      org: "example-org",
      site: "example.com",
      env: "prod",
      vantage: "vantage-b",
      discovery: resB.discovery,
      lighthouseSummary: { performance: 97, accessibility: 100, best_practices: 96, seo: 100 },
      releaseMatch: true,
    });
    assert.match(promWithLh, /web_lighthouse_score\{org="example-org",site="example\.com",env="prod",vantage="vantage-b",route="\/",category="performance"\} 97/);

    // Parity pass when both vantages agree (with Lighthouse scores compared side-by-side)
    const atifA = structuredClone(resA.atif);
    const atifB = structuredClone(resB.atif);
    atifA.extra.website_audit.lighthouse = { status: "ok", performance: 96, accessibility: 100, best_practices: 100, seo: 100 };
    atifB.extra.website_audit.lighthouse = { status: "ok", performance: 98, accessibility: 100, best_practices: 100, seo: 100 };

    const parity = compareVantageAudits(atifA, atifB, { maxLighthouseDelta: 10 });
    assert.equal(parity.passed, true, `unexpected mismatches: ${parity.mismatches.join("; ")}`);
    assert.equal(parity.release.parity, true);
    assert.equal(parity.sitemap.parity, true);
    assert.equal(parity.pages.parity, true);
    assert.equal(parity.lighthouse.performance.delta, -2);

    // Regression: configured maxLighthouseDelta MUST fail closed when Lighthouse is skipped or partially missing
    const skippedLhReport = compareVantageAudits(resA.atif, resB.atif, { maxLighthouseDelta: 15 });
    assert.equal(skippedLhReport.passed, false);
    assert.ok(skippedLhReport.mismatches.some((m) => m.includes("Lighthouse performance score missing")));

    const partialLhB = structuredClone(atifB);
    delete partialLhB.extra.website_audit.lighthouse.seo;
    const partialLhReport = compareVantageAudits(atifA, partialLhB, { maxLighthouseDelta: 15 });
    assert.equal(partialLhReport.passed, false);
    assert.ok(partialLhReport.mismatches.some((m) => m.includes("Lighthouse seo score missing")));

    // Regression: explicit maxLighthouseDelta: 0 enforces exact score equality and rejects missing scores
    const zeroDeltaFail = compareVantageAudits(atifA, atifB, { maxLighthouseDelta: 0 });
    assert.equal(zeroDeltaFail.passed, false);
    assert.ok(zeroDeltaFail.mismatches.some((m) => m.includes("Lighthouse performance delta 2 exceeds max 0")));
    const zeroDeltaMissing = compareVantageAudits(resA.atif, resB.atif, { maxLighthouseDelta: 0 });
    assert.equal(zeroDeltaMissing.passed, false);
    assert.ok(zeroDeltaMissing.mismatches.some((m) => m.includes("Lighthouse performance score missing")));
    assert.throws(() => compareVantageAudits(atifA, atifB, { maxLighthouseDelta: -1 }), /Invalid maxLighthouseDelta/);

    // CLI smoke test using documented --primary and --secondary flags + invalid --max-lighthouse-delta rejection
    const cliPath = new URL("./compare-vantages.mjs", import.meta.url).pathname;
    const cliOut = execFileSync(process.execPath, [cliPath, "--primary", outA, "--secondary", outB, "--out", outCmp], {
      encoding: "utf8",
    });
    assert.match(cliOut, /\*\*Verdict:\*\* PASS/);
    assert.equal(fs.existsSync(path.join(outCmp, "dual-vantage-report.json")), true);
    assert.throws(
      () => execFileSync(process.execPath, [cliPath, "--primary", outA, "--secondary", outB, "--max-lighthouse-delta", "abc"], { stdio: "pipe" }),
      (/** @type {any} */ err) => err?.status === 2,
    );

    // Regression: both /version.json missing (null === null) MUST fail closed
    const missingRelA = structuredClone(atifA);
    const missingRelB = structuredClone(atifB);
    missingRelA.extra.website_audit.endpoints.version_json = { status: 404, ok: false, release_id: null, commit_sha: null };
    missingRelB.extra.website_audit.endpoints.version_json = { status: 404, ok: false, release_id: null, commit_sha: null };
    const missingRelReport = compareVantageAudits(missingRelA, missingRelB);
    assert.equal(missingRelReport.passed, false);
    assert.equal(missingRelReport.release.parity, false);
    assert.ok(missingRelReport.mismatches.some((m) => m.includes("/version.json release missing or mismatched")));

    // Regression: equal sitemap url_count with bounded crawl (maxPages=1) and differing uncrawled URLs MUST fail closed
    const smA = structuredClone(atifA);
    const smB = structuredClone(atifB);
    smA.extra.website_audit.endpoints.sitemap_xml.url_count = 2;
    smB.extra.website_audit.endpoints.sitemap_xml.url_count = 2;
    smA.extra.website_audit.endpoints.sitemap_xml.urls = ["https://example.com/", "https://example.com/beta"];
    smB.extra.website_audit.endpoints.sitemap_xml.urls = ["https://example.com/", "https://example.com/gamma"];
    const smDiffReport = compareVantageAudits(smA, smB);
    assert.equal(smDiffReport.passed, false);
    assert.equal(smDiffReport.sitemap.parity, false);
    assert.deepEqual(smDiffReport.sitemap.only_in_primary, ["https://example.com/beta"]);
    assert.deepEqual(smDiffReport.sitemap.only_in_secondary, ["https://example.com/gamma"]);

    // Regression: differing sitemap <loc> origin or query string with identical pathname MUST fail closed
    const smOriginB = structuredClone(atifB);
    smOriginB.extra.website_audit.endpoints.sitemap_xml.urls = ["https://other.example.com/"];
    const smOriginReport = compareVantageAudits(atifA, smOriginB);
    assert.equal(smOriginReport.passed, false);
    assert.equal(smOriginReport.sitemap.parity, false);
    assert.deepEqual(smOriginReport.sitemap.only_in_primary, ["https://example.com/"]);
    assert.deepEqual(smOriginReport.sitemap.only_in_secondary, ["https://other.example.com/"]);

    // Regression: two identically failing audits MUST yield passed: false
    const failA = structuredClone(atifA);
    const failB = structuredClone(atifB);
    failA.extra.passed = false;
    failB.extra.passed = false;
    const bothFailedReport = compareVantageAudits(failA, failB);
    assert.equal(bothFailedReport.passed, false);
    assert.ok(bothFailedReport.mismatches.some((m) => m.includes("vantage=vantage-a audit did not pass")));
    assert.ok(bothFailedReport.mismatches.some((m) => m.includes("vantage=vantage-b audit did not pass")));

    // Regression: missing or non-boolean `passed` field MUST fail closed (never default to true)
    const missingPassedA = structuredClone(atifA);
    delete missingPassedA.extra.passed;
    const malformedPassedB = structuredClone(atifB);
    /** @type {any} */ (malformedPassedB.extra).passed = "true";
    const missingPassedReport = compareVantageAudits(missingPassedA, malformedPassedB);
    assert.equal(missingPassedReport.passed, false);
    assert.ok(missingPassedReport.mismatches.some((m) => m.includes("vantage=vantage-a audit did not pass")));
    assert.ok(missingPassedReport.mismatches.some((m) => m.includes("vantage=vantage-b audit did not pass")));

    // Regression: missing session_id on either bundle MUST fail closed
    const missingSidA = structuredClone(atifA);
    delete missingSidA.session_id;
    const missingSidReport = compareVantageAudits(missingSidA, atifB);
    assert.equal(missingSidReport.passed, false);
    assert.ok(missingSidReport.mismatches.some((m) => m.includes("non-empty session_id required")));

    // Regression: truncated or failed sitemap-index child traversal sets complete=false and fails closed
    const truncA = structuredClone(atifA);
    truncA.extra.website_audit.endpoints.sitemap_xml.complete = false;
    truncA.extra.website_audit.endpoints.sitemap_xml.truncated = true;
    const truncReport = compareVantageAudits(truncA, atifB);
    assert.equal(truncReport.passed, false);
    assert.equal(truncReport.sitemap.parity, false);
    assert.ok(truncReport.mismatches.some((m) => m.includes("complete sitemap_xml.urls evidence required")));

    // Regression: runWebsiteAudit records complete=false when a sitemapindex child fails
    const outChildFail = path.join(tmp, "out-child-fail");
    const childFailRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outChildFail,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/robots.txt")) return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n", { status: 200 });
        if (u.endsWith("/sitemap.xml")) {
          return new Response(
            `<sitemapindex><sitemap><loc>https://example.com/sm-1.xml</loc></sitemap><sitemap><loc>https://example.com/sm-2.xml</loc></sitemap></sitemapindex>`,
            { status: 200 },
          );
        }
        if (u.endsWith("/sm-1.xml")) {
          return new Response(`<urlset><url><loc>https://example.com/</loc></url></urlset>`, { status: 200 });
        }
        if (u.endsWith("/sm-2.xml")) return new Response("upstream error", { status: 500 });
        if (u === "https://example.com/") return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(childFailRes.discovery.endpoints.sitemap_xml.complete, false);
    assert.equal(childFailRes.discovery.endpoints.sitemap_xml.child_sitemaps_failed, 1);

    // Regression: nested <sitemapindex> child leaves traversal incomplete (complete=false)
    const outNestedIdx = path.join(tmp, "out-nested-idx");
    const nestedIdxRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outNestedIdx,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/robots.txt")) return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n", { status: 200 });
        if (u.endsWith("/sitemap.xml")) {
          return new Response(
            `<sitemapindex><sitemap><loc>https://example.com/sm-1.xml</loc></sitemap><sitemap><loc>https://example.com/sm-nested.xml</loc></sitemap></sitemapindex>`,
            { status: 200 },
          );
        }
        if (u.endsWith("/sm-1.xml")) {
          return new Response(`<urlset><url><loc>https://example.com/</loc></url></urlset>`, { status: 200 });
        }
        if (u.endsWith("/sm-nested.xml")) {
          return new Response(`<sitemapindex><sitemap><loc>https://example.com/sm-deep.xml</loc></sitemap></sitemapindex>`, { status: 200 });
        }
        if (u === "https://example.com/") return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(nestedIdxRes.discovery.endpoints.sitemap_xml.complete, false);
    assert.equal(nestedIdxRes.discovery.endpoints.sitemap_xml.child_sitemaps_failed, 1);

    // Regression: multiple Sitemap: directives in robots.txt leaves traversal incomplete (truncated=true, complete=false)
    const outMultiSitemap = path.join(tmp, "out-multi-sitemap");
    const multiSitemapRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outMultiSitemap,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/robots.txt")) {
          return new Response(
            "User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap-1.xml\nSitemap: https://example.com/sitemap-2.xml\n",
            { status: 200 },
          );
        }
        if (u.endsWith("/sitemap-1.xml")) {
          return new Response(`<urlset><url><loc>https://example.com/</loc></url></urlset>`, { status: 200 });
        }
        if (u === "https://example.com/") return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(multiSitemapRes.discovery.endpoints.sitemap_xml.complete, false);
    assert.equal(multiSitemapRes.discovery.endpoints.sitemap_xml.truncated, true);

    // Regression: advertised custom sitemap fails and falls back to /sitemap.xml -> fallback_used=true, complete=false
    const outFallback = path.join(tmp, "out-sitemap-fallback");
    const fallbackRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outFallback,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/robots.txt")) {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/custom-sitemap.xml\n", { status: 200 });
        }
        if (u.endsWith("/custom-sitemap.xml")) return new Response("error", { status: 500 });
        if (u.endsWith("/sitemap.xml")) {
          return new Response(`<urlset><url><loc>https://example.com/</loc></url></urlset>`, { status: 200 });
        }
        if (u === "https://example.com/") return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(fallbackRes.discovery.endpoints.sitemap_xml.fallback_used, true);
    assert.equal(fallbackRes.discovery.endpoints.sitemap_xml.complete, false);

    // Regression: cross-origin child sitemap in <sitemapindex> on live origin MUST NOT be rewritten as complete
    const outCrossOrigin = path.join(tmp, "out-cross-origin-sm");
    const crossOriginRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outCrossOrigin,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/robots.txt")) {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n", { status: 200 });
        }
        if (u.endsWith("/sitemap.xml")) {
          return new Response(
            `<sitemapindex><sitemap><loc>https://example.com/sm-1.xml</loc></sitemap><sitemap><loc>https://cdn.example.net/child.xml</loc></sitemap></sitemapindex>`,
            { status: 200 },
          );
        }
        if (u.endsWith("/sm-1.xml") || u.endsWith("/child.xml")) {
          return new Response(`<urlset><url><loc>https://example.com/</loc></url></urlset>`, { status: 200 });
        }
        if (u === "https://example.com/") return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(crossOriginRes.discovery.endpoints.sitemap_xml.complete, false);
    assert.equal(crossOriginRes.discovery.endpoints.sitemap_xml.child_sitemaps_failed, 1);

    // Regression: production subpath target (e.g. https://example.com/docs/) MUST still fail closed on cross-origin advertised or child sitemaps
    const outSubpathAdv = path.join(tmp, "out-subpath-cross-origin-adv");
    const subpathAdvRes = await runWebsiteAudit({
      targetUrl: "https://example.com/docs/",
      outDir: outSubpathAdv,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u === "https://example.com/docs/robots.txt") {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://cdn.example.net/sitemap.xml\n", { status: 200 });
        }
        if (u === "https://example.com/docs/sitemap.xml") {
          return new Response(`<urlset><url><loc>https://example.com/docs/</loc></url></urlset>`, { status: 200 });
        }
        if (u === "https://example.com/docs/") {
          return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(subpathAdvRes.discovery.endpoints.sitemap_xml.complete, false);

    const outSubpathChild = path.join(tmp, "out-subpath-cross-origin-child");
    const subpathChildRes = await runWebsiteAudit({
      targetUrl: "https://example.com/docs/",
      outDir: outSubpathChild,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u === "https://example.com/docs/robots.txt") {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/docs/sitemap.xml\n", { status: 200 });
        }
        if (u === "https://example.com/docs/sitemap.xml") {
          return new Response(
            `<sitemapindex><sitemap><loc>https://example.com/docs/sm-1.xml</loc></sitemap><sitemap><loc>https://cdn.example.net/child.xml</loc></sitemap></sitemapindex>`,
            { status: 200 },
          );
        }
        if (u === "https://example.com/docs/sm-1.xml" || u === "https://example.com/docs/child.xml") {
          return new Response(`<urlset><url><loc>https://example.com/docs/</loc></url></urlset>`, { status: 200 });
        }
        if (u === "https://example.com/docs/") {
          return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(subpathChildRes.discovery.endpoints.sitemap_xml.complete, false);
    assert.equal(subpathChildRes.discovery.endpoints.sitemap_xml.child_sitemaps_failed, 1);

    // Regression: truncated root urlset or truncated child urlset MUST NOT be marked complete
    const outTruncRoot = path.join(tmp, "out-truncated-root-sm");
    const truncRootRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outTruncRoot,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/robots.txt")) {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n", { status: 200 });
        }
        if (u.endsWith("/sitemap.xml")) {
          return new Response(
            `<urlset><url><loc>https://example.com/</loc></url><url><loc>https://example.com/cut`,
            { status: 200 },
          );
        }
        if (u === "https://example.com/") {
          return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(truncRootRes.discovery.endpoints.sitemap_xml.ok, false);
    assert.equal(truncRootRes.discovery.endpoints.sitemap_xml.kind, "invalid");
    assert.equal(truncRootRes.discovery.endpoints.sitemap_xml.complete, false);

    const outTruncChild = path.join(tmp, "out-truncated-child-sm");
    const truncChildRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outTruncChild,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/robots.txt")) {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n", { status: 200 });
        }
        if (u.endsWith("/sitemap.xml")) {
          return new Response(
            `<sitemapindex><sitemap><loc>https://example.com/sm-ok.xml</loc></sitemap><sitemap><loc>https://example.com/sm-trunc.xml</loc></sitemap></sitemapindex>`,
            { status: 200 },
          );
        }
        if (u.endsWith("/sm-ok.xml")) {
          return new Response(`<urlset><url><loc>https://example.com/</loc></url></urlset>`, { status: 200 });
        }
        if (u.endsWith("/sm-trunc.xml")) {
          return new Response(
            `<urlset><url><loc>https://example.com/about</loc></url><url><loc>https://example.com/cut`,
            { status: 200 },
          );
        }
        if (u === "https://example.com/") {
          return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(truncChildRes.discovery.endpoints.sitemap_xml.ok, false);
    assert.equal(truncChildRes.discovery.endpoints.sitemap_xml.complete, false);
    assert.equal(truncChildRes.discovery.endpoints.sitemap_xml.child_sitemaps_failed, 1);
    const truncChildProm = formatPrometheusMetrics({
      org: "example",
      site: "example-site",
      env: "production",
      vantage: "vantage-a",
      discovery: truncChildRes.discovery,
      releaseMatch: null,
    });
    assert.match(truncChildProm, /web_surface_audit_check_status\{[^}]*check="sitemap_xml"\} 0/);
    assert.match(truncChildProm, /web_surface_audit_check_status\{[^}]*check="sitemap_lastmod"\} 0/);

    // Regression: commented-out <loc> in a child sitemap MUST fail closed (complete=false)
    const outCommentChild = path.join(tmp, "out-comment-child-sm");
    const commentChildRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outCommentChild,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/robots.txt")) {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n", { status: 200 });
        }
        if (u.endsWith("/sitemap.xml")) {
          return new Response(
            `<sitemapindex><sitemap><loc>https://example.com/sm-comment.xml</loc></sitemap></sitemapindex>`,
            { status: 200 },
          );
        }
        if (u.endsWith("/sm-comment.xml")) {
          return new Response(
            `<urlset><url><!-- <loc>https://example.com/</loc> --></url></urlset>`,
            { status: 200 },
          );
        }
        if (u === "https://example.com/") {
          return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(commentChildRes.discovery.endpoints.sitemap_xml.complete, false);
    assert.equal(commentChildRes.discovery.endpoints.sitemap_xml.child_sitemaps_failed, 1);

    // Regression: protocol-relative (network-path) cross-origin sitemap refs (//cdn.example.net/...) MUST fail closed for root & child
    const outNetPathRoot = path.join(tmp, "out-netpath-root-sm");
    const netPathRootRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outNetPathRoot,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u === "https://example.com/robots.txt") {
          return new Response("User-agent: *\nAllow: /\nSitemap: //cdn.example.net/sitemap.xml\n", { status: 200 });
        }
        if (u.endsWith("/sitemap.xml")) {
          return new Response(`<urlset><url><loc>https://example.com/</loc></url></urlset>`, { status: 200 });
        }
        if (u === "https://example.com/") {
          return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(netPathRootRes.discovery.endpoints.sitemap_xml.complete, false);

    const outNetPathChild = path.join(tmp, "out-netpath-child-sm");
    const netPathChildRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outNetPathChild,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u === "https://example.com/robots.txt") {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n", { status: 200 });
        }
        if (u === "https://example.com/sitemap.xml") {
          return new Response(
            `<sitemapindex><sitemap><loc>//cdn.example.net/child.xml</loc></sitemap></sitemapindex>`,
            { status: 200 },
          );
        }
        if (u.endsWith("/child.xml")) {
          return new Response(`<urlset><url><loc>https://example.com/</loc></url></urlset>`, { status: 200 });
        }
        if (u === "https://example.com/") {
          return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(netPathChildRes.discovery.endpoints.sitemap_xml.complete, false);
    assert.equal(netPathChildRes.discovery.endpoints.sitemap_xml.child_sitemaps_failed, 1);

    // Regression: decimal/hex XML character references decode accurately in root sitemapindex and child urlset, while invalid refs fail closed
    const outCharRefOk = path.join(tmp, "out-charref-ok");
    const charRefOkRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outCharRefOk,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u === "https://example.com/robots.txt") {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n", { status: 200 });
        }
        if (u === "https://example.com/sitemap.xml") {
          return new Response(
            `<sitemapindex><sitemap><loc>https://example.com/sm.xml?p=1&#38;v=2</loc></sitemap></sitemapindex>`,
            { status: 200 },
          );
        }
        if (u === "https://example.com/sm.xml?p=1&v=2" || u === "https://example.com/sm.xml") {
          return new Response(
            `<urlset><url><loc>https://example.com/?a=1&#38;b=2&#x26;c=3</loc></url></urlset>`,
            { status: 200 },
          );
        }
        if (u === "https://example.com/") {
          return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(charRefOkRes.discovery.endpoints.sitemap_xml.complete, true);
    assert.deepEqual(charRefOkRes.discovery.endpoints.sitemap_xml.urls, ["https://example.com/?a=1&b=2&c=3"]);

    const outCharRefBadChild = path.join(tmp, "out-charref-bad-child");
    const charRefBadChildRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outCharRefBadChild,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u === "https://example.com/robots.txt") {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n", { status: 200 });
        }
        if (u === "https://example.com/sitemap.xml") {
          return new Response(
            `<sitemapindex><sitemap><loc>https://example.com/sm-bad.xml</loc></sitemap></sitemapindex>`,
            { status: 200 },
          );
        }
        if (u === "https://example.com/sm-bad.xml") {
          return new Response(
            `<urlset><url><loc>https://example.com/?a=1&#xD800;b=2</loc></url></urlset>`,
            { status: 200 },
          );
        }
        if (u === "https://example.com/") {
          return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(charRefBadChildRes.discovery.endpoints.sitemap_xml.complete, false);
    assert.equal(charRefBadChildRes.discovery.endpoints.sitemap_xml.child_sitemaps_failed, 1);

    // Regression: subpath target (https://example.com/docs/) MUST fetch advertised absolute same-origin sitemaps without prepending /docs
    const outSubpathAbs = path.join(tmp, "out-subpath-abs-sm");
    const subpathAbsRes = await runWebsiteAudit({
      targetUrl: "https://example.com/docs/",
      outDir: outSubpathAbs,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u === "https://example.com/docs/robots.txt") {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/sitemaps/index.xml\n", { status: 200 });
        }
        if (u === "https://example.com/sitemaps/index.xml") {
          return new Response(
            `<sitemapindex><sitemap><loc>https://example.com/sitemaps/products.xml</loc></sitemap></sitemapindex>`,
            { status: 200 },
          );
        }
        if (u === "https://example.com/sitemaps/products.xml") {
          return new Response(
            `<urlset><url><loc>https://example.com/docs/actual-product</loc></url></urlset>`,
            { status: 200 },
          );
        }
        if (u === "https://example.com/docs/sitemaps/index.xml" || u === "https://example.com/docs/sitemaps/products.xml") {
          return new Response(
            `<urlset><url><loc>https://example.com/docs/wrong-rewritten</loc></url></urlset>`,
            { status: 200 },
          );
        }
        if (u === "https://example.com/docs/" || u === "https://example.com/docs/actual-product") {
          return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(subpathAbsRes.discovery.endpoints.sitemap_xml.complete, true);
    assert.deepEqual(subpathAbsRes.discovery.endpoints.sitemap_xml.urls, ["https://example.com/docs/actual-product"]);

    // Regression: loopback target MUST resolve relative child sitemaps against index docUrl (/sitemaps/index.xml -> /sitemaps/products.xml, not /products.xml)
    const outLoopbackRel = path.join(tmp, "out-loopback-rel-sm");
    const loopbackRelRes = await runWebsiteAudit({
      targetUrl: "http://127.0.0.1:41999/",
      outDir: outLoopbackRel,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u === "http://127.0.0.1:41999/robots.txt") {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/sitemaps/index.xml\n", { status: 200 });
        }
        if (u === "http://127.0.0.1:41999/sitemaps/index.xml") {
          return new Response(
            `<sitemapindex><sitemap><loc>products.xml</loc></sitemap></sitemapindex>`,
            { status: 200 },
          );
        }
        if (u === "http://127.0.0.1:41999/sitemaps/products.xml") {
          return new Response(
            `<urlset><url><loc>https://example.com/actual-loopback-product</loc></url></urlset>`,
            { status: 200 },
          );
        }
        if (u === "http://127.0.0.1:41999/products.xml") {
          return new Response(
            `<urlset><url><loc>https://example.com/wrong-root-product</loc></url></urlset>`,
            { status: 200 },
          );
        }
        if (u === "http://127.0.0.1:41999/") {
          return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(loopbackRelRes.discovery.endpoints.sitemap_xml.complete, true);
    assert.deepEqual(loopbackRelRes.discovery.endpoints.sitemap_xml.urls, ["https://example.com/actual-loopback-product"]);

    // Regression: same-origin -> cross-origin -> same-origin redirect bounce MUST be blocked before fetching cross-origin hop (root & child)
    let rootCrossHopFetched = false;
    const outRootBounce = path.join(tmp, "out-root-bounce");
    const rootBounceRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outRootBounce,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith("https://bounce.example.net/")) {
          rootCrossHopFetched = true;
          return new Response("", { status: 302, headers: { location: "https://example.com/real-sitemap.xml" } });
        }
        if (u === "https://example.com/robots.txt") {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n", { status: 200 });
        }
        if (u === "https://example.com/sitemap.xml") {
          return new Response("", { status: 302, headers: { location: "https://bounce.example.net/hop" } });
        }
        if (u === "https://example.com/real-sitemap.xml") {
          return new Response(`<urlset><url><loc>https://example.com/</loc></url></urlset>`, { status: 200 });
        }
        if (u === "https://example.com/") {
          return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(rootCrossHopFetched, false);
    assert.equal(rootBounceRes.discovery.endpoints.sitemap_xml.complete, false);

    let childCrossHopFetched = false;
    const outChildBounce = path.join(tmp, "out-child-bounce");
    const childBounceRes = await runWebsiteAudit({
      targetUrl: "https://example.com/",
      outDir: outChildBounce,
      vantage: "vantage-a",
      runPlaywright: "skip",
      runLighthouse: "skip",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith("https://bounce.example.net/")) {
          childCrossHopFetched = true;
          return new Response("", { status: 302, headers: { location: "https://example.com/real-child.xml" } });
        }
        if (u === "https://example.com/robots.txt") {
          return new Response("User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n", { status: 200 });
        }
        if (u === "https://example.com/sitemap.xml") {
          return new Response(
            `<sitemapindex><sitemap><loc>https://example.com/child-hop.xml</loc></sitemap></sitemapindex>`,
            { status: 200 },
          );
        }
        if (u === "https://example.com/child-hop.xml") {
          return new Response("", { status: 302, headers: { location: "https://bounce.example.net/hop" } });
        }
        if (u === "https://example.com/real-child.xml") {
          return new Response(`<urlset><url><loc>https://example.com/</loc></url></urlset>`, { status: 200 });
        }
        if (u === "https://example.com/") {
          return new Response("<!doctype html><html><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(childCrossHopFetched, false);
    assert.equal(childBounceRes.discovery.endpoints.sitemap_xml.complete, false);
    assert.equal(childBounceRes.discovery.endpoints.sitemap_xml.child_sitemaps_failed, 1);

    // Regression: synthetic dry-run bundles (or bundles missing dry_run=false provenance) MUST NOT pass comparison
    const dryOutA = path.join(tmp, "out-dry-a");
    const dryOutB = path.join(tmp, "out-dry-b");
    const dryResA = await runWebsiteAudit({
      outDir: dryOutA,
      vantage: "vantage-a",
      sessionId: "dry-session-a",
      dryRun: true,
    });
    const dryResB = await runWebsiteAudit({
      outDir: dryOutB,
      vantage: "vantage-b",
      sessionId: "dry-session-b",
      dryRun: true,
    });
    const dryAtifA = JSON.parse(fs.readFileSync(dryResA.atifPath, "utf8"));
    const dryAtifB = JSON.parse(fs.readFileSync(dryResB.atifPath, "utf8"));
    const dryCmp = compareVantageAudits(dryAtifA, dryAtifB);
    assert.equal(dryCmp.passed, false);
    assert.ok(dryCmp.mismatches.some((m) => m.includes("dry_run=true")));

    const noProvA = structuredClone(atifA);
    delete noProvA.extra.website_audit.dry_run;
    const noProvCmp = compareVantageAudits(noProvA, atifB);
    assert.equal(noProvCmp.passed, false);
    assert.ok(noProvCmp.mismatches.some((m) => m.includes("explicit dry_run=false provenance required")));

    // Regression: different target_url or missing target_url MUST fail closed
    const otherTargetB = structuredClone(atifB);
    otherTargetB.extra.website_audit.target_url = "https://other.example.com/";
    const targetDiffReport = compareVantageAudits(atifA, otherTargetB);
    assert.equal(targetDiffReport.passed, false);
    assert.ok(targetDiffReport.mismatches.some((m) => m.includes("target_url mismatch")));

    const missingTargetA = structuredClone(atifA);
    missingTargetA.extra.website_audit.target_url = "";
    const missingTargetReport = compareVantageAudits(missingTargetA, atifB);
    assert.equal(missingTargetReport.passed, false);
    assert.ok(missingTargetReport.mismatches.some((m) => m.includes("valid target_url required")));

    // Regression: missing/empty page evidence on both bundles MUST fail closed
    const noPagesA = structuredClone(atifA);
    const noPagesB = structuredClone(atifB);
    noPagesA.extra.website_audit.pages = [];
    noPagesB.extra.website_audit.pages = [];
    const noPagesReport = compareVantageAudits(noPagesA, noPagesB);
    assert.equal(noPagesReport.passed, false);
    assert.equal(noPagesReport.pages.parity, false);
    assert.ok(noPagesReport.mismatches.some((m) => m.includes("page status evidence missing")));

    const noStatusA = structuredClone(atifA);
    const noStatusB = structuredClone(atifB);
    delete noStatusA.extra.website_audit.pages[0].http_status;
    delete noStatusB.extra.website_audit.pages[0].http_status;
    const noStatusReport = compareVantageAudits(noStatusA, noStatusB);
    assert.equal(noStatusReport.passed, false);
    assert.equal(noStatusReport.pages.parity, false);
    assert.ok(noStatusReport.mismatches.some((m) => m.includes("HTTP status missing or mismatch")));

    // Regression: supplying the same bundle twice (duplicate vantage/session) MUST fail closed
    const dupReport = compareVantageAudits(atifA, atifA);
    assert.equal(dupReport.passed, false);
    assert.ok(dupReport.mismatches.some((m) => m.includes("duplicate vantage identity")));
    assert.ok(dupReport.mismatches.some((m) => m.includes("duplicate audit session_id")));

    // Regression: legacy bundles missing sitemap_xml.urls (with equal url_count and identical crawled pages) MUST fail closed
    const legacyA = structuredClone(atifA);
    const legacyB = structuredClone(atifB);
    legacyA.extra.website_audit.endpoints.sitemap_xml.url_count = 2;
    legacyB.extra.website_audit.endpoints.sitemap_xml.url_count = 2;
    delete legacyA.extra.website_audit.endpoints.sitemap_xml.urls;
    delete legacyB.extra.website_audit.endpoints.sitemap_xml.urls;
    const legacyReport = compareVantageAudits(legacyA, legacyB);
    assert.equal(legacyReport.passed, false);
    assert.equal(legacyReport.sitemap.parity, false);
    assert.ok(legacyReport.mismatches.some((m) => m.includes("complete sitemap_xml.urls evidence required")));

    // Fail closed when expectedReleaseId mismatches /version.json
    const badRel = await runWebsiteAudit({
      sourceDir: siteDir,
      outDir: outMismatch,
      vantage: "vantage-a",
      expectedReleaseId: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      runPlaywright: "skip",
      runLighthouse: "skip",
      requireDiscoveryFiles: "robots.txt,sitemap.xml,version.json",
    });
    assert.equal(badRel.passed, false);
    assert.ok(badRel.failures.some((f) => f.includes("/version.json release mismatch")));

    // Fail closed when vantages observe different /version.json SHAs or sitemap counts
    const driftedB = structuredClone(atifB);
    driftedB.extra.website_audit.endpoints.version_json.commit_sha = "0000000000000000000000000000000000000000";
    driftedB.extra.website_audit.endpoints.sitemap_xml.url_count = 99;
    const driftReport = compareVantageAudits(atifA, driftedB);
    assert.equal(driftReport.passed, false);
    assert.equal(driftReport.release.parity, false);
    assert.equal(driftReport.sitemap.parity, false);
    assert.ok(driftReport.mismatches.some((m) => m.includes("/version.json release missing or mismatched")));
    assert.ok(driftReport.mismatches.some((m) => m.includes("sitemap URL count mismatch")));
  } finally {
    await sharedSrv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("optional Playwright skips a missing bundled browser only", async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-browser-"));
  const previous = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  t.after(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    else process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = previous;
  });
  delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const missing = new Error("browserType.launch: Executable doesn't exist at /fake/chrome-headless-shell");
  const capture = (mode, error) => runPlaywrightCapture(
    { mode, outDir, targetUrl: "https://example.com" },
    async () => ({ chromium: { launch: async () => { throw error; } } }),
  );
  const result = await capture("auto", missing);
  assert.equal(result.status, "skipped");
  assert.equal(result.reason, "playwright_browser_not_installed");
  assert.deepEqual(result.screenshots, []);
  await assert.rejects(capture("required", missing), missing);
  await assert.rejects(capture("auto", new Error("browser crashed")), /browser crashed/);
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = "/explicit/chromium";
  await assert.rejects(capture("auto", missing), missing);
});
