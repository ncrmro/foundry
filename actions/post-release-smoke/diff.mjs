/**
 * Pure helpers, S3/RustFS short-lifetime artifact persistence, diff cache,
 * and workflow/Grafana annotations for Foundry's shared post-release smoke action.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { signS3Request } from "./s3-sigv4.mjs";

const LOC_TAG_RE = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
const SITE_RE = /^[a-z0-9.-]+$/i;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;
const NON_PAGE_EXT_RE = /\.(xml|txt|json|svg|png|jpe?g|webp|ico|pdf|zip|gz|css|js|mjs)$/i;

const REQUIRED_SOCIAL_KEYS = [
  "og:title",
  "og:description",
  "og:type",
  "og:url",
  "og:image",
  "twitter:card",
];

export function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function validateSiteName(site) {
  const clean = String(site || "").trim();
  if (!clean || clean.includes("..") || !SITE_RE.test(clean)) {
    throw new Error(`Invalid site identifier: ${JSON.stringify(site)}`);
  }
  return clean;
}

export function matchesCommitSha(observed, expected) {
  const obs = String(observed || "").trim().toLowerCase();
  const exp = String(expected || "").trim().toLowerCase();
  if (!exp) return true;
  if (!(HEX_SHA_RE.test(obs) && HEX_SHA_RE.test(exp))) return obs === exp;
  return obs.startsWith(exp) || exp.startsWith(obs);
}

export function sanitizeAnnotationValue(val) {
  return String(val ?? "")
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}

function unescapeXmlEntities(str) {
  return str
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'");
}

export function isSitemapIndex(xmlText) {
  return /<\s*(?:[a-z0-9_-]+:)?sitemapindex\b/i.test(String(xmlText || ""));
}

export function parseSitemapUrls(xmlText) {
  const urls = [];
  const seen = new Set();
  for (const match of String(xmlText || "").matchAll(LOC_TAG_RE)) {
    const raw = unescapeXmlEntities(match[1].trim());
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    urls.push(raw);
  }
  return urls;
}

function createSeededRng(seedStr) {
  let state = crypto.createHash("sha256").update(String(seedStr)).digest().readUInt32BE(0) || 1;
  return (max) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % max;
  };
}

export function sampleRandomPages(urls, count = 3, seed = null) {
  const filtered = [...new Set(urls)].filter((u) => {
    try {
      const parsed = new URL(u);
      return parsed.pathname !== "/" && !NON_PAGE_EXT_RE.test(parsed.pathname);
    } catch {
      return false;
    }
  });
  const pool = filtered.length > 0 ? filtered : [...new Set(urls)];
  const nextInt = seed !== null && seed !== "" ? createSeededRng(seed) : (max) => crypto.randomInt(0, max);
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = nextInt(i + 1);
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }
  return pool.slice(0, Math.min(count, pool.length));
}

export function validateRobotsTxt(text) {
  const content = String(text || "");
  const hasUserAgent = /^user-agent:\s*\S+/im.test(content);
  const sitemapMatch = content.match(/^sitemap:\s*(\S+)/im);
  const sitemapUrl = sitemapMatch ? sitemapMatch[1].trim() : "";
  return { ok: hasUserAgent, hasUserAgent, sitemapUrl, sha256: sha256Hex(Buffer.from(content)) };
}

export function validateSocialGraph(meta = {}) {
  const missing = REQUIRED_SOCIAL_KEYS.filter((key) => !String(meta[key] || "").trim());
  return { ok: missing.length === 0, missing, meta };
}

function diffScreenshots(prevShots = {}, currShots = {}) {
  const names = [...new Set([...Object.keys(prevShots), ...Object.keys(currShots)])].sort();
  const diffs = [];
  for (const name of names) {
    const prev = prevShots[name];
    const curr = currShots[name];
    if (!prev && curr) {
      diffs.push({ name, status: "added", prevSha256: null, currSha256: curr.sha256, prevBytes: 0, currBytes: curr.bytes });
    } else if (prev && !curr) {
      diffs.push({ name, status: "removed", prevSha256: prev.sha256, currSha256: null, prevBytes: prev.bytes, currBytes: 0 });
    } else if (prev.sha256 !== curr.sha256) {
      diffs.push({ name, status: "changed", prevSha256: prev.sha256, currSha256: curr.sha256, prevBytes: prev.bytes, currBytes: curr.bytes });
    }
  }
  return diffs;
}

function diffLighthouse(prevLh = {}, currLh = {}) {
  const deltas = {};
  const regressions = [];
  if (!prevLh?.mode || !currLh?.mode || prevLh.mode !== currLh.mode || currLh.mode === "skipped") {
    return { deltas, regressions };
  }
  for (const key of ["performance", "accessibility", "best_practices", "seo"]) {
    const prev = typeof prevLh[key] === "number" ? prevLh[key] : null;
    const curr = typeof currLh[key] === "number" ? currLh[key] : null;
    if (prev === null || curr === null) continue;
    const delta = curr - prev;
    if (Math.abs(delta) >= 3) deltas[key] = { prev, curr, delta };
    if (delta <= -5) regressions.push(`${key}: ${prev} -> ${curr} (${delta})`);
  }
  return { deltas, regressions };
}

function diffRecordKeys(prevObj = {}, currObj = {}) {
  const keys = [...new Set([...Object.keys(prevObj), ...Object.keys(currObj)])].sort();
  const changes = [];
  for (const key of keys) {
    if ((prevObj[key] || "") !== (currObj[key] || "")) {
      changes.push({ key, prev: prevObj[key] || "", curr: currObj[key] || "" });
    }
  }
  return changes;
}

export function computeSmokeDiff(prev, curr) {
  if (!prev) {
    return {
      isBaseline: true,
      hasDiff: false,
      releaseChanged: null,
      visualDiffs: [],
      lighthouseDeltas: {},
      lighthouseRegressions: [],
      sitemapAdded: [],
      sitemapRemoved: [],
      robotsChanged: false,
      socialMetaChanged: [],
    };
  }
  const releaseChanged = prev.releaseSha !== curr.releaseSha ? { from: prev.releaseSha, to: curr.releaseSha } : null;
  const visualDiffs = diffScreenshots(prev.screenshots, curr.screenshots);
  const { deltas: lighthouseDeltas, regressions: lighthouseRegressions } = diffLighthouse(prev.lighthouse, curr.lighthouse);
  const prevUrls = new Set(prev.sitemapUrls || []);
  const currUrls = new Set(curr.sitemapUrls || []);
  const sitemapAdded = [...currUrls].filter((u) => !prevUrls.has(u)).sort();
  const sitemapRemoved = [...prevUrls].filter((u) => !currUrls.has(u)).sort();
  const robotsChanged = (prev.robotsSha256 || "") !== (curr.robotsSha256 || "");
  const socialMetaChanged = diffRecordKeys(prev.socialMeta, curr.socialMeta);
  // Release SHA bump alone is expected on every deploy; only content/metric/discovery deltas trigger hasDiff.
  const hasDiff =
    visualDiffs.length > 0 ||
    Object.keys(lighthouseDeltas).length > 0 ||
    sitemapAdded.length > 0 ||
    sitemapRemoved.length > 0 ||
    robotsChanged ||
    socialMetaChanged.length > 0;
  return {
    isBaseline: false,
    hasDiff,
    releaseChanged,
    visualDiffs,
    lighthouseDeltas,
    lighthouseRegressions,
    sitemapAdded,
    sitemapRemoved,
    robotsChanged,
    socialMetaChanged,
  };
}

function statusLabel(diff) {
  if (diff.isBaseline) return "Seeded baseline cache";
  if (diff.hasDiff) return "Diffs detected vs cached baseline";
  return "No content/metric diffs vs cached baseline";
}

function formatCappedList(items, max = 10) {
  const shown = items.slice(0, max).map((s) => `\`${String(s).replaceAll("`", "")}\``);
  return items.length > max ? `${shown.join(", ")} (+${items.length - max} more)` : shown.join(", ");
}

function appendVisualDiffLines(lines, visualDiffs) {
  if (visualDiffs.length === 0) return;
  lines.push("### Visual Screenshot Diffs", "", "| Screenshot | Change | Bytes |", "| --- | --- | --- |");
  for (const d of visualDiffs) {
    lines.push(`| \`${d.name}\` | ${d.status} | ${d.prevBytes} -> ${d.currBytes} |`);
  }
  lines.push("");
}

function appendLighthouseDiffLines(lines, lighthouseDeltas) {
  const entries = Object.entries(lighthouseDeltas);
  if (entries.length === 0) return;
  lines.push("### Lighthouse Score Deltas", "");
  for (const [k, v] of entries) {
    const sign = v.delta > 0 ? `+${v.delta}` : `${v.delta}`;
    lines.push(`- **${k}:** ${v.prev} -> ${v.curr} (${sign})`);
  }
  lines.push("");
}

function appendDiscoveryDiffLines(lines, diff) {
  const hasDiscovery =
    diff.sitemapAdded.length > 0 ||
    diff.sitemapRemoved.length > 0 ||
    diff.robotsChanged ||
    diff.socialMetaChanged.length > 0;
  if (!hasDiscovery) return;
  lines.push("### Discovery & Social Graph Diffs", "");
  if (diff.sitemapAdded.length) lines.push(`- Sitemap added: ${formatCappedList(diff.sitemapAdded)}`);
  if (diff.sitemapRemoved.length) lines.push(`- Sitemap removed: ${formatCappedList(diff.sitemapRemoved)}`);
  if (diff.robotsChanged) lines.push("- `robots.txt` content changed");
  for (const sc of diff.socialMetaChanged.slice(0, 15)) {
    lines.push(`- \`${sc.key}\`: \`${sc.prev.replaceAll("`", "")}\` -> \`${sc.curr.replaceAll("`", "")}\``);
  }
  lines.push("");
}

export function formatDiffSummaryMarkdown(diff, report) {
  const lh = report.lighthouse || { mode: "skipped", performance: null, accessibility: null, best_practices: null, seo: null };
  const lines = [
    `## Post-Release Smoke Audit (${report.site} · \`${report.releaseSha}\`)`,
    "",
    `- **Status:** ${statusLabel(diff)}`,
    `- **Artifact TTL:** ${report.retention.ttlDays} days (expires \`${report.retention.expiresAt}\`)`,
    `- **Audit (${lh.mode}):** perf ${lh.performance ?? "n/a"} · a11y ${lh.accessibility ?? "n/a"} · best-practices ${lh.best_practices ?? "n/a"} · seo ${lh.seo ?? "n/a"}`,
    `- **Sitemap sampled (${report.sampledPages.length}):** ${report.sampledPages.map((p) => `\`${p.path}\``).join(", ")}`,
    "",
  ];
  appendVisualDiffLines(lines, diff.visualDiffs);
  appendLighthouseDiffLines(lines, diff.lighthouseDeltas);
  appendDiscoveryDiffLines(lines, diff);
  return `${lines.join("\n")}\n`;
}

export function emitWorkflowAnnotations(diff, markdown, { summaryPath = process.env.GITHUB_STEP_SUMMARY, log = console.log } = {}) {
  if (summaryPath) {
    fs.appendFileSync(summaryPath, `\n${markdown}\n`);
  }
  if (diff.isBaseline) {
    log("::notice title=Post-release smoke cache::Seeded initial smoke baseline in cache.");
    return;
  }
  if (!diff.hasDiff) {
    log("::notice title=Post-release smoke::No visual, Lighthouse, or discovery diffs vs cached baseline.");
    return;
  }
  const parts = [];
  if (diff.releaseChanged) parts.push(`release ${diff.releaseChanged.from} -> ${diff.releaseChanged.to}`);
  if (diff.visualDiffs.length) parts.push(`${diff.visualDiffs.length} screenshot diff(s): ${diff.visualDiffs.map((d) => d.name).join(", ")}`);
  if (diff.robotsChanged) parts.push("robots.txt changed");
  if (diff.socialMetaChanged.length) parts.push(`${diff.socialMetaChanged.length} social meta diff(s)`);
  if (diff.lighthouseRegressions.length) {
    log(`::warning title=Post-release Lighthouse regression::${sanitizeAnnotationValue(diff.lighthouseRegressions.join("; "))}`);
  }
  log(`::notice title=Post-release smoke diff::${sanitizeAnnotationValue(parts.join(" | ") || "Metadata delta detected")}`);
}

export async function postGrafanaAnnotation(diff, report, { grafanaUrl, grafanaToken, fetchImpl = fetch } = {}) {
  if (!(grafanaUrl && grafanaToken && diff.hasDiff)) return { posted: false };
  try {
    const url = `${grafanaUrl.replace(/\/+$/, "")}/api/annotations`;
    const text = `Post-release smoke diff on ${report.site} (${report.releaseSha}): ${diff.visualDiffs.length} visual diff(s), ${diff.lighthouseRegressions.length} Lighthouse regression(s).`;
    const resp = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grafanaToken}` },
      body: JSON.stringify({
        time: Date.now(),
        tags: ["workerd", "post-release-smoke", report.site, "diff"],
        text,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    return { posted: resp.ok, status: resp.status };
  } catch (err) {
    console.warn(`Grafana annotation skipped (non-fatal): ${err?.message || err}`);
    return { posted: false, error: String(err?.message || err) };
  }
}

function s3ObjectUrl(s3, key) {
  const encoded = key.split("/").filter(Boolean).map((s) => encodeURIComponent(s)).join("/");
  return `${s3.endpoint.replace(/\/+$/, "")}/${encodeURIComponent(s3.bucket)}/${encoded}`;
}

export async function readS3Json(s3, key, fetchImpl = fetch) {
  const url = s3ObjectUrl(s3, key);
  const headers = await signS3Request(url, "GET", null, s3);
  const resp = await fetchImpl(url, { method: "GET", headers, signal: AbortSignal.timeout(15_000) });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`S3 GET ${key} failed (${resp.status})`);
  return resp.json();
}

export async function writeS3Object(s3, key, body, contentType, extraHeaders = {}, fetchImpl = fetch) {
  const url = s3ObjectUrl(s3, key);
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const headers = await signS3Request(url, "PUT", payload, s3);
  headers["content-type"] = contentType;
  for (const [k, v] of Object.entries(extraHeaders)) headers[k] = v;
  const resp = await fetchImpl(url, { method: "PUT", headers, body: payload, signal: AbortSignal.timeout(20_000) });
  if (!resp.ok) throw new Error(`S3 PUT ${key} failed (${resp.status}): ${await resp.text()}`);
  return key;
}

async function deleteS3Object(s3, key, fetchImpl = fetch) {
  const url = s3ObjectUrl(s3, key);
  const headers = await signS3Request(url, "DELETE", null, s3);
  try {
    const resp = await fetchImpl(url, { method: "DELETE", headers, signal: AbortSignal.timeout(15_000) });
    return resp.ok || resp.status === 404;
  } catch {
    return false;
  }
}

function isSafeSmokeRunKey(key, allowedRunPrefix) {
  const normalized = String(key || "").replace(/^\/+/, "");
  return normalized.startsWith(allowedRunPrefix) && !normalized.includes("..");
}

function walkFiles(dir, relBase = "", out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walkFiles(full, rel, out);
    else if (entry.isFile()) out.push({ full, rel });
  }
  return out;
}

function contentTypeForFile(rel) {
  if (rel.endsWith(".png")) return "image/png";
  if (rel.endsWith(".json")) return "application/json; charset=utf-8";
  if (rel.endsWith(".md")) return "text/markdown; charset=utf-8";
  return "application/octet-stream";
}

export async function pruneExpiredSmokeRuns(s3, indexKey, currentRun, { nowMs = Date.now(), fetchImpl = fetch } = {}) {
  const allowedRunPrefix = `${path.posix.dirname(indexKey)}/`;
  // Only 404 returns null; transient 5xx/403 throws so we never overwrite index.json and orphan live runs.
  const existing = (await readS3Json(s3, indexKey, fetchImpl)) || { runs: [] };
  const active = [];
  const pruned = [];
  for (const run of Array.isArray(existing.runs) ? existing.runs : []) {
    const exp = Date.parse(run.expiresAt || "");
    if (Number.isFinite(exp) && exp <= nowMs) {
      let allDeleted = true;
      for (const objKey of run.keys || []) {
        if (!isSafeSmokeRunKey(objKey, allowedRunPrefix)) continue;
        const ok = await deleteS3Object(s3, objKey, fetchImpl);
        if (!ok) allDeleted = false;
      }
      if (allDeleted) pruned.push(run.runId);
      else active.push(run);
    } else {
      active.push(run);
    }
  }
  active.push(currentRun);
  await writeS3Object(
    s3,
    indexKey,
    JSON.stringify({ updatedAt: new Date(nowMs).toISOString(), runs: active }, null, 2),
    "application/json; charset=utf-8",
    { "cache-control": "no-store" },
    fetchImpl,
  );
  return { pruned, activeCount: active.length };
}

export async function uploadSmokeRunToS3(s3, { prefix, site, runId, outDir, ttlDays, expiresAt, fetchImpl = fetch }) {
  const safeSite = validateSiteName(site);
  const cleanPrefix = `${prefix.replace(/^\/+|\/+$/g, "")}/${safeSite}`;
  const runPrefix = `${cleanPrefix}/smoke-runs/${runId}`;
  const files = walkFiles(outDir);
  const uploadedKeys = [];
  const maxAge = Math.max(60, Math.round(ttlDays * 86400));
  for (const file of files) {
    const key = `${runPrefix}/${file.rel}`;
    await writeS3Object(
      s3,
      key,
      fs.readFileSync(file.full),
      contentTypeForFile(file.rel),
      { "cache-control": `private, max-age=${maxAge}` },
      fetchImpl,
    );
    uploadedKeys.push(key);
  }
  const indexKey = `${cleanPrefix}/smoke-runs/index.json`;
  const pruneResult = await pruneExpiredSmokeRuns(s3, indexKey, { runId, expiresAt, keys: uploadedKeys }, { fetchImpl });
  return { runPrefix, uploadedKeys, ...pruneResult };
}
