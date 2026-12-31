#!/usr/bin/env node
/**
 * Foundry Shared Post-Release Smoke Action (`actions/post-release-smoke`).
 *
 * Works across Ocean `workerd` (RustFS) and Cloudflare Workers/Pages websites:
 *  - Captures full-page screenshot of `main` (`/`) with animations disabled
 *  - Runs Lighthouse on the homepage (real remote-debugging-port Chromium or CDP/DOM fallback)
 *  - Checks `robots.txt`, `/.well-known/release.json` (or `/version.json`), `sitemap.xml` / `sitemap-index.xml`
 *  - Randomly samples N public pages from the resolved sitemap and captures screenshots
 *  - Checks OpenGraph/Twitter social graph metadata + `og:image` + captures 2 social screenshots
 *  - Persists short-lifetime artifacts (RustFS S3 + prefix-jailed expiry pruning, and/or Actions artifact)
 *  - Diffs against cached baseline (RustFS S3 or local/Actions cache) and emits escaped annotations
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCliArgs } from "node:util";
import {
  computeSmokeDiff,
  emitWorkflowAnnotations,
  formatDiffSummaryMarkdown,
  isSitemapIndex,
  matchesCommitSha,
  parseSitemapUrls,
  postGrafanaAnnotation,
  readS3Json,
  sampleRandomPages,
  sha256Hex,
  uploadSmokeRunToS3,
  validateRobotsTxt,
  validateSiteName,
  validateSocialGraph,
  writeS3Object,
} from "./diff.mjs";
import { runHomepageLighthouse } from "./lighthouse.mjs";

const PRIVATE_HOST_RE = /^(localhost|127\.|10\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|\[?::1\]?|\[?fc|\[?fd|\[?fe80)/i;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_SITEMAP_CHILDREN = 10;
const MAX_XML_BYTES = 2_000_000;
const VALID_SMOKE_LEVELS = new Set(["auto", "quick", "full", "debug"]);
const SENSITIVE_HEADER_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-vault-token|x-auth-.*|x-wiki-.*|x-kanidm-.*)$/i;
const SENSITIVE_QUERY_RE = /^(token|access_token|id_token|code|key|api_key|secret|sig|signature|auth|password)$/i;

export function resolveSmokeProfile({
  level = "auto",
  ref = "",
  eventName = "",
  sampleCountRaw = "",
  runLighthouse = "auto",
  recordHar = "auto",
} = {}) {
  const rawLevel = String(level || "auto").trim().toLowerCase() || "auto";
  if (!VALID_SMOKE_LEVELS.has(rawLevel)) {
    throw new Error(`Invalid smoke_level: expected auto|quick|full|debug, got ${JSON.stringify(level)}`);
  }
  let resolvedLevel = rawLevel;
  if (rawLevel === "auto") {
    const cleanRef = String(ref || "").trim();
    const cleanEvent = String(eventName || "").trim().toLowerCase();
    if (/^refs\/tags\/v.*-debug(?:[.-]|$)/i.test(cleanRef)) {
      resolvedLevel = "debug";
    } else if (/^refs\/tags\/v/i.test(cleanRef) || cleanEvent === "release") {
      resolvedLevel = "full";
    } else {
      resolvedLevel = "quick";
    }
  }
  const defaultSampleCount = resolvedLevel === "quick" ? 3 : 25;
  const trimmedSample = String(sampleCountRaw ?? "").trim();
  const sampleCount =
    !trimmedSample || trimmedSample === "0"
      ? defaultSampleCount
      : parseBoundedInt(trimmedSample, defaultSampleCount, 1, 25, "sample_count");
  const rawHar = String(recordHar ?? "auto").trim().toLowerCase() || "auto";
  const harEnabled = rawHar === "auto" ? resolvedLevel === "debug" : parseBool(rawHar, false);
  return {
    smokeLevel: resolvedLevel,
    sampleCount,
    runLighthouse: String(runLighthouse || "auto").trim() || "auto",
    recordHar: harEnabled,
  };
}

function sanitizeUrlForHar(rawUrl) {
  try {
    const u = new URL(rawUrl);
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(key)) u.searchParams.set(key, "[REDACTED]");
    }
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return "";
  }
}

export function sanitizeHar(harDoc, allowedHosts = []) {
  const hostSet = new Set(allowedHosts.map((h) => String(h || "").toLowerCase()).filter(Boolean));
  const rawEntries = Array.isArray(harDoc?.log?.entries) ? harDoc.log.entries : [];
  const entries = [];
  for (const entry of rawEntries) {
    const rawUrl = String(entry?.request?.url || "");
    let hostname = "";
    try {
      hostname = new URL(rawUrl).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (hostSet.size > 0 && !hostSet.has(hostname)) continue;
    const filterHeaders = (list) =>
      (Array.isArray(list) ? list : []).filter((h) => !SENSITIVE_HEADER_RE.test(String(h?.name || "")));
    const filterQuery = (list) =>
      (Array.isArray(list) ? list : []).map((q) =>
        SENSITIVE_QUERY_RE.test(String(q?.name || "")) ? { name: q.name, value: "[REDACTED]" } : q,
      );
    entries.push({
      startedDateTime: entry.startedDateTime,
      time: entry.time,
      request: {
        method: entry.request?.method || "GET",
        url: sanitizeUrlForHar(rawUrl),
        httpVersion: entry.request?.httpVersion || "",
        cookies: [],
        headers: filterHeaders(entry.request?.headers),
        queryString: filterQuery(entry.request?.queryString),
        headersSize: entry.request?.headersSize ?? -1,
        bodySize: entry.request?.bodySize ?? -1,
      },
      response: {
        status: entry.response?.status ?? 0,
        statusText: entry.response?.statusText || "",
        httpVersion: entry.response?.httpVersion || "",
        cookies: [],
        headers: filterHeaders(entry.response?.headers),
        content: {
          size: entry.response?.content?.size ?? 0,
          mimeType: entry.response?.content?.mimeType || "",
        },
        redirectURL: sanitizeUrlForHar(entry.response?.redirectURL || ""),
        headersSize: entry.response?.headersSize ?? -1,
        bodySize: entry.response?.bodySize ?? -1,
      },
      timings: entry.timings || {},
    });
  }
  return {
    log: {
      version: harDoc?.log?.version || "1.2",
      creator: harDoc?.log?.creator || { name: "foundry-post-release-smoke", version: "1" },
      entries,
    },
  };
}

function parseBool(val, fallback = true) {
  if (typeof val === "boolean") return val;
  const s = String(val ?? "").trim().toLowerCase();
  if (!s) return fallback;
  return s === "1" || s === "true" || s === "yes";
}

function parseBoundedInt(raw, fallback, min, max, name) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`Invalid ${name}: expected integer in [${min}, ${max}], got ${JSON.stringify(raw)}`);
  }
  return n;
}

function resolvePlaywright(searchRoots) {
  for (const root of searchRoots) {
    for (const pkg of ["@playwright/test", "playwright"]) {
      try {
        const req = createRequire(path.join(root, "package.json"));
        return req(pkg);
      } catch {}
    }
  }
  throw new Error(`Unable to resolve 'playwright' or '@playwright/test' from: ${searchRoots.join(", ")}`);
}

function rewriteSameSiteOrigin(rawUrl, baseUrl, site) {
  const target = new URL(rawUrl, baseUrl);
  const base = new URL(baseUrl);
  if (target.hostname === base.hostname || target.hostname === site) {
    return `${base.origin}${target.pathname}${target.search}`;
  }
  return null;
}

function resolveOgImageUrl(rawUrl, baseUrl, site) {
  const sameSite = rewriteSameSiteOrigin(rawUrl, baseUrl, site);
  if (sameSite) return { url: sameSite, external: false };
  const parsed = new URL(rawUrl, baseUrl);
  if (parsed.protocol !== "https:") throw new Error(`External og:image must use https: ${parsed.href}`);
  if (PRIVATE_HOST_RE.test(parsed.hostname) || parsed.hostname.endsWith(".svc.cluster.local") || parsed.hostname.endsWith(".local")) {
    throw new Error(`External og:image blocked for private host: ${parsed.hostname}`);
  }
  return { url: parsed.href, external: true };
}

function slugFromPath(pathname) {
  const clean = pathname.replace(/^\/+|\/+$/g, "").replace(/[^a-z0-9]+/gi, "-").slice(0, 80);
  return clean || "home";
}

function recordScreenshot(outDir, relName) {
  const full = path.join(outDir, relName);
  const buf = fs.readFileSync(full);
  return { path: relName, bytes: buf.length, sha256: sha256Hex(buf) };
}

export async function checkWellKnownRelease(baseUrl, expectedSha, requireWellKnown, fetchImpl = fetch) {
  const bust = `nocache=${Date.now()}`;
  const candidates = [`/.well-known/release.json?${bust}`, `/version.json?${bust}`];
  const base = baseUrl.replace(/\/+$/, "");
  for (const candidate of candidates) {
    const resp = await fetchImpl(`${base}${candidate}`, {
      headers: { "cache-control": "no-cache" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    }).catch(() => null);
    if (!resp || !resp.ok) continue;
    const data = await resp.json().catch(() => null);
    if (!data || typeof data !== "object") continue;
    const bodySha = String(data.sha || data.commit_sha || data.release_id || "").trim();
    const headerSha = String(resp.headers.get("x-workerd-release-sha") || "").trim();
    const observedSha = bodySha || headerSha;
    if (!observedSha) continue;
    if (expectedSha && !matchesCommitSha(observedSha, expectedSha)) {
      throw new Error(`${candidate} sha mismatch: expected ${expectedSha}, got ${observedSha}`);
    }
    if (expectedSha && headerSha && !matchesCommitSha(headerSha, expectedSha)) {
      throw new Error(`x-workerd-release-sha mismatch: expected ${expectedSha}, got ${headerSha}`);
    }
    return {
      ok: true,
      endpoint: candidate.split("?")[0],
      sha: observedSha,
      headerSha,
      manifestSha256: String(data.manifestSha256 || ""),
    };
  }
  if (expectedSha) {
    throw new Error(`Expected release SHA ${expectedSha}, but neither /.well-known/release.json nor /version.json returned a valid JSON SHA at ${base}`);
  }
  if (requireWellKnown) {
    throw new Error(`Neither /.well-known/release.json nor /version.json returned valid release JSON at ${base}`);
  }
  return { ok: false, endpoint: "", sha: "unverified", headerSha: "", manifestSha256: "" };
}

async function fetchXmlText(url, fetchImpl = fetch) {
  const resp = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!resp.ok) return null;
  const text = await resp.text();
  if (Buffer.byteLength(text, "utf8") > MAX_XML_BYTES) {
    throw new Error(`Sitemap XML exceeds ${MAX_XML_BYTES} bytes at ${url}`);
  }
  return text;
}

export async function resolveSitemapPageUrls(baseUrl, site, robotsSitemapUrl, fetchImpl = fetch) {
  const base = baseUrl.replace(/\/+$/, "");
  const candidates = [];
  if (robotsSitemapUrl) {
    const rewritten = rewriteSameSiteOrigin(robotsSitemapUrl, baseUrl, site);
    if (rewritten) candidates.push(rewritten);
  }
  for (const fallback of [`${base}/sitemap-index.xml`, `${base}/sitemap.xml`]) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }

  let rootXml = null;
  let sitemapUrlUsed = "";
  for (const candidate of candidates) {
    const xml = await fetchXmlText(candidate, fetchImpl);
    if (xml && parseSitemapUrls(xml).length > 0) {
      rootXml = xml;
      sitemapUrlUsed = candidate;
      break;
    }
  }
  if (!rootXml) throw new Error(`No valid sitemap found at ${candidates.join(", ")}`);

  if (!isSitemapIndex(rootXml)) {
    return { sitemapUrl: sitemapUrlUsed, urls: parseSitemapUrls(rootXml) };
  }

  const childLocs = parseSitemapUrls(rootXml).slice(0, MAX_SITEMAP_CHILDREN);
  const pageUrls = [];
  const seen = new Set();
  for (const childLoc of childLocs) {
    const childUrl = rewriteSameSiteOrigin(childLoc, baseUrl, site);
    if (!childUrl) continue;
    const childXml = await fetchXmlText(childUrl, fetchImpl);
    if (!childXml || isSitemapIndex(childXml)) continue;
    for (const u of parseSitemapUrls(childXml)) {
      if (!seen.has(u)) {
        seen.add(u);
        pageUrls.push(u);
      }
    }
  }
  if (pageUrls.length === 0) throw new Error(`Sitemap index ${sitemapUrlUsed} yielded 0 page URLs`);
  return { sitemapUrl: sitemapUrlUsed, urls: pageUrls };
}

async function checkDiscovery(baseUrl, site, sampleCount, seed) {
  const base = baseUrl.replace(/\/+$/, "");
  const robotsResp = await fetch(`${base}/robots.txt`, { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!robotsResp.ok) throw new Error(`/robots.txt failed (${robotsResp.status})`);
  const robots = validateRobotsTxt(await robotsResp.text());
  if (!robots.hasUserAgent) throw new Error("/robots.txt missing User-agent directive");
  if (!robots.sitemapUrl) console.warn("Warning: /robots.txt does not advertise a Sitemap: directive");

  const { sitemapUrl, urls: sitemapUrls } = await resolveSitemapPageUrls(baseUrl, site, robots.sitemapUrl);
  const sampledUrls = sampleRandomPages(sitemapUrls, sampleCount, seed);
  return { robots, sitemapUrl, sitemapUrls, sampledUrls };
}

async function extractSocialMeta(page) {
  return page.evaluate(() => {
    const out = {};
    const els = document.querySelectorAll(
      'meta[property^="og:"], meta[name^="og:"], meta[name^="twitter:"], meta[property^="twitter:"]',
    );
    for (const el of els) {
      const key = (el.getAttribute("property") || el.getAttribute("name") || "").toLowerCase();
      const val = el.getAttribute("content") || "";
      if (key && val) out[key] = val;
    }
    return out;
  });
}

async function captureSocialScreenshots(context, baseUrl, site, socialMeta, outDir) {
  const { url: ogImageUrl } = resolveOgImageUrl(socialMeta["og:image"], baseUrl, site);
  const ogResp = await fetch(ogImageUrl, { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!ogResp.ok) throw new Error(`og:image failed (${ogResp.status}) at ${ogImageUrl}`);
  const ct = ogResp.headers.get("content-type") || "";
  if (!ct.startsWith("image/")) throw new Error(`og:image unexpected content-type: ${ct}`);

  const imgPage = await context.newPage();
  await imgPage.setViewportSize({ width: 1200, height: 630 });
  await imgPage.goto(ogImageUrl, { waitUntil: "load", timeout: 20_000 });
  await imgPage.screenshot({ path: path.join(outDir, "screenshots/social-og-image.png"), animations: "disabled" });
  await imgPage.close();

  const cardPage = await context.newPage();
  await cardPage.setViewportSize({ width: 900, height: 520 });
  const previewData = {
    title: socialMeta["og:title"],
    description: socialMeta["og:description"],
    url: socialMeta["og:url"],
    card: socialMeta["twitter:card"],
    image: ogImageUrl,
  };
  await cardPage.setContent(
    `<!doctype html><html lang="en"><body style="margin:0;padding:32px;background:#0b1120;color:#f8fafc;font-family:system-ui,sans-serif;">
      <div id="card" style="max-width:760px;margin:0 auto;border:1px solid #334155;border-radius:16px;overflow:hidden;background:#1e293b;">
        <img id="og-img" alt="Social preview" style="width:100%;height:300px;object-fit:cover;display:block;" />
        <div style="padding:20px 24px;">
          <div id="og-url" style="font-size:13px;color:#38bdf8;margin-bottom:6px;"></div>
          <div id="og-title" style="font-size:22px;font-weight:700;margin-bottom:8px;"></div>
          <div id="og-desc" style="font-size:15px;color:#cbd5e1;"></div>
        </div>
      </div>
    </body></html>`,
  );
  await cardPage.evaluate(async (d) => {
    const img = document.getElementById("og-img");
    if (img) {
      img.setAttribute("src", d.image);
      if (typeof img.decode === "function") await img.decode().catch(() => null);
    }
    const set = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    set("og-url", `${d.url} · ${d.card}`);
    set("og-title", d.title);
    set("og-desc", d.description);
  }, previewData);
  await cardPage.screenshot({ path: path.join(outDir, "screenshots/social-card-preview.png"), animations: "disabled" });
  await cardPage.close();

  return { ogImageUrl, contentType: ct };
}

async function visitAndCapture(context, url, screenshotPath) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });
  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  const resp = await page.goto(url, { waitUntil: "load", timeout: 30_000 });
  await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => null);
  await page.evaluate(() => document.fonts?.ready).catch(() => null);
  const status = resp ? resp.status() : 0;
  if (status !== 200) throw new Error(`Page ${url} returned HTTP ${status}`);
  const title = await page.title();
  const textLen = await page.evaluate(() => (document.querySelector("main")?.textContent || document.body?.textContent || "").trim().length);
  if (textLen === 0) throw new Error(`Page ${url} rendered empty content`);
  await page.screenshot({ path: screenshotPath, fullPage: true, animations: "disabled" });
  return { page, status, title, textLen, consoleErrors, pageErrors };
}

function resolveS3FromEnv(env) {
  const endpoint = (env.S3_ENDPOINT || env.S3_JSON_ENDPOINT || "").trim();
  const bucket = (env.S3_BUCKET || env.WORKERD_BUCKET || env.S3_JSON_BUCKET || "").trim();
  const accessKeyId = (env.S3_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = (env.S3_SECRET_ACCESS_KEY || "").trim();
  const prefix = (env.S3_PREFIX || env.WORKERD_PREFIX || "pages/smoke").trim();
  const region = (env.S3_REGION || "us-east-1").trim();
  if (!endpoint) return null;
  if (!(bucket && accessKeyId && secretAccessKey)) {
    throw new Error("Incomplete S3 configuration: S3_ENDPOINT is set but S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY is missing.");
  }
  return { endpoint, bucket, accessKeyId, secretAccessKey, prefix, region };
}

async function loadPreviousSnapshot(s3, cacheKey, cacheFile) {
  if (s3) return readS3Json(s3, cacheKey);
  if (cacheFile && fs.existsSync(cacheFile)) {
    try {
      return JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    } catch (err) {
      console.warn(`Corrupt local cache ${cacheFile}, seeding fresh baseline: ${err?.message || err}`);
      return null;
    }
  }
  return null;
}

async function saveCurrentSnapshot(s3, cacheKey, cacheFile, snapshot) {
  const body = JSON.stringify(snapshot, null, 2);
  if (s3) {
    await writeS3Object(s3, cacheKey, body, "application/json; charset=utf-8", { "cache-control": "no-store" });
  }
  if (cacheFile) {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, body);
  }
}

export function writeGitHubOutputs(outputs, outPath = process.env.GITHUB_OUTPUT) {
  if (!outPath) return;
  const lines = Object.entries(outputs).map(([k, v]) => {
    const clean = String(v ?? "").replace(/[\r\n]+/g, " ").trim();
    return `${k}=${clean}`;
  });
  fs.appendFileSync(outPath, `${lines.join("\n")}\n`);
}

export async function runPostReleaseSmoke(opts) {
  const safeSite = validateSiteName(opts.site);
  const outDir = path.resolve(opts.outDir);
  fs.mkdirSync(path.join(outDir, "screenshots"), { recursive: true });
  const now = new Date();
  const expiresAt = new Date(now.getTime() + opts.ttlDays * 86400 * 1000).toISOString();

  const wellKnown = await checkWellKnownRelease(opts.baseUrl, opts.expectedSha, opts.requireWellKnown);
  const discovery = await checkDiscovery(opts.baseUrl, safeSite, opts.sampleCount, opts.seed);

  const searchRoots = [
    path.join(process.cwd(), ".smoke-tools"),
    process.cwd(),
    path.join(process.cwd(), "web"),
    path.dirname(fileURLToPath(import.meta.url)),
  ];
  const { chromium } = resolvePlaywright(searchRoots);
  const browser = await chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] });
  // Capture raw HAR outside outDir so failed runs never leak unsanitized headers into uploaded artifacts.
  const rawHarDir = opts.recordHar ? fs.mkdtempSync(path.join(os.tmpdir(), "foundry-har-")) : "";
  const rawHarPath = rawHarDir ? path.join(rawHarDir, "raw.har") : "";
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
    ...(rawHarPath ? { recordHar: { path: rawHarPath, mode: "minimal", content: "omit" } } : {}),
  });
  let contextClosed = false;

  try {
    const homeUrl = `${opts.baseUrl.replace(/\/+$/, "")}/`;
    const homeVisit = await visitAndCapture(context, homeUrl, path.join(outDir, "screenshots/main-home.png"));
    if (homeVisit.pageErrors.length > 0) {
      throw new Error(`Uncaught page error(s) on homepage /: ${homeVisit.pageErrors.join("; ")}`);
    }
    const socialMeta = await extractSocialMeta(homeVisit.page);
    const socialValidation = validateSocialGraph(socialMeta);
    if (!socialValidation.ok) throw new Error(`Missing social graph tags: ${socialValidation.missing.join(", ")}`);

    const lighthouse = await runHomepageLighthouse(homeVisit.page, homeUrl, {
      mode: opts.runLighthouse,
      searchRoots,
      chromium,
      consoleErrors: homeVisit.consoleErrors,
      pageErrors: homeVisit.pageErrors,
    });
    await homeVisit.page.close();

    const socialAsset = await captureSocialScreenshots(context, opts.baseUrl, safeSite, socialMeta, outDir);

    const sampledPages = [];
    const screenshots = {
      "main-home.png": recordScreenshot(outDir, "screenshots/main-home.png"),
      "social-og-image.png": recordScreenshot(outDir, "screenshots/social-og-image.png"),
      "social-card-preview.png": recordScreenshot(outDir, "screenshots/social-card-preview.png"),
    };

    for (let i = 0; i < discovery.sampledUrls.length; i += 1) {
      const targetUrl = rewriteSameSiteOrigin(discovery.sampledUrls[i], opts.baseUrl, safeSite);
      if (!targetUrl) continue;
      const pathname = new URL(targetUrl).pathname;
      const relFile = `screenshots/sample-${i + 1}-${slugFromPath(pathname)}.png`;
      const visit = await visitAndCapture(context, targetUrl, path.join(outDir, relFile));
      await visit.page.close();
      if (visit.pageErrors.length > 0) {
        throw new Error(`Uncaught page error(s) on sampled page ${pathname}: ${visit.pageErrors.join("; ")}`);
      }
      screenshots[path.basename(relFile)] = recordScreenshot(outDir, relFile);
      sampledPages.push({ url: discovery.sampledUrls[i], path: pathname, status: visit.status, title: visit.title, screenshot: relFile });
    }

    // Close context before report & S3 upload so Playwright flushes raw HAR, then publish only a sanitized same-site copy.
    await context.close();
    contextClosed = true;
    let harArtifact = null;
    if (rawHarPath && fs.existsSync(rawHarPath)) {
      const parsedHar = JSON.parse(fs.readFileSync(rawHarPath, "utf8"));
      const baseHost = new URL(opts.baseUrl).hostname;
      const sanitized = sanitizeHar(parsedHar, [baseHost, safeSite]);
      const destHar = path.join(outDir, "network.har");
      fs.writeFileSync(destHar, JSON.stringify(sanitized, null, 2));
      harArtifact = { path: "network.har", bytes: fs.statSync(destHar).size, entries: sanitized.log.entries.length };
    }

    const report = {
      schemaVersion: "smoke-v1",
      smokeLevel: opts.smokeLevel || "quick",
      site: safeSite,
      baseUrl: opts.baseUrl,
      releaseSha: wellKnown.sha,
      ranAt: now.toISOString(),
      retention: { ttlDays: opts.ttlDays, expiresAt },
      wellKnown,
      robots: discovery.robots,
      sitemapUrl: discovery.sitemapUrl,
      sitemapCount: discovery.sitemapUrls.length,
      sampledPages,
      socialGraph: { ...socialValidation, ...socialAsset },
      lighthouse,
      screenshots,
      har: harArtifact,
    };

    const snapshot = {
      site: safeSite,
      releaseSha: wellKnown.sha,
      ranAt: report.ranAt,
      lighthouse,
      robotsSha256: discovery.robots.sha256,
      sitemapUrls: discovery.sitemapUrls.slice(0, 500),
      socialMeta,
      screenshots: {
        "main-home.png": screenshots["main-home.png"],
        "social-og-image.png": screenshots["social-og-image.png"],
        "social-card-preview.png": screenshots["social-card-preview.png"],
      },
    };

    const s3 = resolveS3FromEnv(process.env);
    const cacheKey = s3 ? `${s3.prefix.replace(/^\/+|\/+$/g, "")}/${safeSite}/smoke-cache/latest.json` : "";
    const previous = await loadPreviousSnapshot(s3, cacheKey, opts.cacheFile);
    const diff = computeSmokeDiff(previous, snapshot);
    const markdown = formatDiffSummaryMarkdown(diff, report);

    const reportPath = path.join(outDir, "smoke-report.json");
    const summaryPath = path.join(outDir, "diff-summary.md");
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(outDir, "lighthouse-summary.json"), JSON.stringify(lighthouse, null, 2));
    fs.writeFileSync(path.join(outDir, "diff-annotation.json"), JSON.stringify(diff, null, 2));
    fs.writeFileSync(summaryPath, markdown);

    let s3Upload = null;
    if (s3) {
      const safeShaPrefix = wellKnown.sha.replace(/[^a-z0-9]/gi, "").slice(0, 12) || "run";
      const runId = `${safeShaPrefix}-${now.toISOString().replace(/[:.]/g, "-")}`;
      s3Upload = await uploadSmokeRunToS3(s3, {
        prefix: s3.prefix,
        site: safeSite,
        runId,
        outDir,
        ttlDays: opts.ttlDays,
        expiresAt,
      });
    }
    await saveCurrentSnapshot(s3, cacheKey, opts.cacheFile, snapshot);

    emitWorkflowAnnotations(diff, markdown);
    const grafana = await postGrafanaAnnotation(diff, report, {
      grafanaUrl: process.env.GRAFANA_URL || "",
      grafanaToken: process.env.GRAFANA_API_TOKEN || "",
    });

    writeGitHubOutputs({
      passed: "true",
      has_diff: String(diff.hasDiff),
      release_sha: report.releaseSha,
      smoke_level: report.smokeLevel,
      har_path: harArtifact ? path.join(outDir, harArtifact.path) : "",
      out_dir: outDir,
      summary_path: summaryPath,
      report_path: reportPath,
    });

    return { report, diff, s3Upload, cacheKey, grafana };
  } finally {
    if (!contextClosed) await context.close().catch(() => {});
    await browser.close();
    if (rawHarDir) fs.rmSync(rawHarDir, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseCliArgs({
    options: {
      "base-url": { type: "string" },
      site: { type: "string" },
      "expected-sha": { type: "string" },
      "require-well-known": { type: "string" },
      "out-dir": { type: "string" },
      "ttl-days": { type: "string" },
      "smoke-level": { type: "string" },
      "record-har": { type: "string" },
      "sample-count": { type: "string" },
      seed: { type: "string" },
      "cache-file": { type: "string" },
      "run-lighthouse": { type: "string" },
    },
  });

  const baseUrl = (values["base-url"] || process.env.INPUT_TARGET_URL || process.env.E2E_BASE_URL || "").trim();
  if (!baseUrl) throw new Error("Missing required --base-url / INPUT_TARGET_URL");
  const site = (values.site || process.env.INPUT_SITE || process.env.WORKERD_SITE || new URL(baseUrl).hostname).trim();
  const profile = resolveSmokeProfile({
    level: values["smoke-level"] ?? process.env.INPUT_SMOKE_LEVEL ?? process.env.SMOKE_LEVEL ?? "auto",
    ref: process.env.GITHUB_REF || "",
    eventName: process.env.GITHUB_EVENT_NAME || "",
    sampleCountRaw: values["sample-count"] ?? process.env.INPUT_SAMPLE_COUNT ?? "",
    runLighthouse: values["run-lighthouse"] ?? process.env.INPUT_RUN_LIGHTHOUSE ?? "auto",
    recordHar: values["record-har"] ?? process.env.INPUT_RECORD_HAR ?? "auto",
  });
  const result = await runPostReleaseSmoke({
    baseUrl,
    site,
    expectedSha: (values["expected-sha"] || process.env.INPUT_EXPECTED_SHA || process.env.EXPECTED_SHA || "").trim(),
    requireWellKnown: parseBool(values["require-well-known"] ?? process.env.INPUT_REQUIRE_WELL_KNOWN, true),
    outDir: (values["out-dir"] || process.env.INPUT_OUT_DIR || process.env.SMOKE_OUT_DIR || "smoke-artifacts").trim(),
    ttlDays: parseBoundedInt(values["ttl-days"] ?? process.env.INPUT_TTL_DAYS ?? process.env.SMOKE_TTL_DAYS, 7, 1, 90, "ttl_days"),
    smokeLevel: profile.smokeLevel,
    sampleCount: profile.sampleCount,
    recordHar: profile.recordHar,
    seed: (values.seed || process.env.INPUT_SEED || process.env.SMOKE_SEED || "").trim() || null,
    cacheFile: (values["cache-file"] || process.env.INPUT_CACHE_FILE || process.env.SMOKE_CACHE_FILE || "").trim() || null,
    runLighthouse: profile.runLighthouse,
  });

  console.log(
    `post-release-smoke ok: level=${result.report.smokeLevel} site=${result.report.site} sha=${result.report.releaseSha} sampled=${result.report.sampledPages.length} har=${result.report.har ? `${result.report.har.bytes}B` : "off"} audit(${result.report.lighthouse.mode})=${result.report.lighthouse.performance}/${result.report.lighthouse.accessibility}/${result.report.lighthouse.best_practices}/${result.report.lighthouse.seo} hasDiff=${result.diff.hasDiff}${result.s3Upload ? ` s3=${result.s3Upload.runPrefix} (${result.s3Upload.uploadedKeys.length} files)` : ""}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    writeGitHubOutputs({ passed: "false", has_diff: "false" });
    console.error(`post-release-smoke failed: ${err?.stack || err}`);
    process.exit(1);
  });
}
