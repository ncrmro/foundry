import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateJsonSchema } from "../../scripts/json-schema-2020-12.mjs";
import { validateAtifLeaf } from "../../scripts/validate-atif.mjs";
import {
  buildSanitizedPreviewEnv,
  isPathAllowedByRobots,
  isValidIsoDate,
  parseBaseContext,
  parseHtmlMetadata,
  parseIndexJsonPaths,
  parseLlmsTxtPaths,
  parseRobotsTxt,
  parseRssPaths,
  parseSitemapXml,
  runWebsiteAudit,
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
