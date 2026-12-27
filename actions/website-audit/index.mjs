// @ts-check
/**
 * Foundry Website Evidence Audit (`USC-0028`).
 *
 * Standardized audit runner supporting both static S3/RustFS preview bundles
 * (`source_dir` or subpath preview URL) and Astro / Cloudflare Worker deployments
 * (`target_url` or `start_command` local preview).
 *
 * Produces an uncompressed evidence bundle suitable for direct RustFS hosting
 * and DuckDB `httpfs` querying:
 *   - `discovery-audit.json` (robots.txt, sitemap.xml + <lastmod>, canonical,
 *     noindex/X-Robots-Tag, rss.xml, OpenGraph, JSON-LD, /llms.txt, /index.json)
 *   - `network.har` (`{ mode: "minimal", content: "omit" }`) + `har-summary.json`
 *   - `screenshots/desktop-home.png`, `screenshots/mobile-home.png`
 *   - `lighthouse-report.json`, `lighthouse-summary.json`, `lighthouse-report.html`
 *   - `atif.json` (schema-valid `ATIF-v1.8` leaf trajectory with structured metrics)
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const SENSITIVE_ENV_PREFIXES = [
  "ACTIONS_ID_TOKEN_",
  "RUSTFS_",
  "AWS_",
  "INPUT_",
  "FOUNDRY_BOT_",
  "FORGEJO_",
  "GITHUB_TOKEN",
  "OPENBAO_",
  "CLOUDFLARE_",
];

/** @param {string | boolean | undefined} v @param {boolean} fallback */
function parseBool(v, fallback = false) {
  if (typeof v === "boolean") return v;
  const s = String(v ?? "").trim().toLowerCase();
  if (!s) return fallback;
  return s === "1" || s === "true" || s === "yes";
}

/** @param {string | number | undefined} v @param {number} fallback */
function parseIntSafe(v, fallback) {
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Validate calendar date in ISO-8601 string (rejecting V8 rollovers like 2026-02-31).
 * @param {string | null | undefined} val
 */
export function isValidIsoDate(val) {
  if (!val) return false;
  const m = String(val).trim().match(ISO_DATE_RE);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return false;
  }
  return !Number.isNaN(Date.parse(val));
}

/** @param {string} urlStr */
export function normalizePath(urlStr) {
  try {
    const u = new URL(urlStr);
    const p = u.pathname || "/";
    return p.length > 1 ? p.replace(/\/+$/, "") : "/";
  } catch {
    const clean = String(urlStr || "/").split(/[?#]/)[0] || "/";
    const prefixed = clean.startsWith("/") ? clean : `/${clean}`;
    return prefixed.length > 1 ? prefixed.replace(/\/+$/, "") : "/";
  }
}

/**
 * Normalize a preview base URL (supporting subpath-hosted RustFS previews like
 * `https://pages.example.com/org/repo/pr/42/index.html` or `.../pr/42/`).
 * @param {string} baseUrl
 */
export function parseBaseContext(baseUrl) {
  const u = new URL(baseUrl);
  let basePath = u.pathname || "/";
  if (/\/index\.html?$/i.test(basePath)) {
    basePath = basePath.replace(/\/index\.html?$/i, "/");
  }
  if (!basePath.endsWith("/")) {
    basePath = `${basePath}/`;
  }
  const basePathNoSlash = basePath === "/" ? "" : basePath.replace(/\/+$/, "");
  return {
    origin: u.origin,
    basePath,
    basePathNoSlash,
    baseOriginUrl: `${u.origin}${basePath}`,
  };
}

/**
 * Strip preview base path prefix when comparing paths within a subpath-hosted preview.
 * @param {string} urlOrPath
 * @param {string} basePathNoSlash
 */
function stripPreviewBase(urlOrPath, basePathNoSlash) {
  let norm = normalizePath(urlOrPath);
  if (norm === "/index.html") norm = "/";
  else if (norm.endsWith("/index.html")) norm = norm.slice(0, -"/index.html".length) || "/";
  if (!basePathNoSlash) return norm;
  if (norm === basePathNoSlash) return "/";
  if (norm.startsWith(`${basePathNoSlash}/`)) {
    return norm.slice(basePathNoSlash.length) || "/";
  }
  return norm;
}

/**
 * Resolve a route or sitemap `<loc>` URL against the audited preview base URL.
 * Preserves subpath previews (`baseOriginUrl`) while staying on the audited origin.
 * @param {{ origin: string, basePathNoSlash: string }} ctx
 * @param {string} routeOrUrl
 */
function resolveTargetUrl(ctx, routeOrUrl) {
  let relPath = "/";
  let search = "";
  if (/^https?:\/\//i.test(routeOrUrl)) {
    const parsed = new URL(routeOrUrl);
    relPath = parsed.pathname || "/";
    search = parsed.search || "";
  } else {
    const idx = routeOrUrl.indexOf("?");
    relPath = idx === -1 ? routeOrUrl : routeOrUrl.slice(0, idx);
    search = idx === -1 ? "" : routeOrUrl.slice(idx);
    if (!relPath.startsWith("/")) relPath = `/${relPath}`;
  }

  if (ctx.basePathNoSlash && !relPath.startsWith(`${ctx.basePathNoSlash}/`) && relPath !== ctx.basePathNoSlash) {
    relPath = relPath === "/" ? `${ctx.basePathNoSlash}/` : `${ctx.basePathNoSlash}${relPath}`;
  }
  return new URL(`${relPath}${search}`, ctx.origin).toString();
}

/**
 * Parse robots.txt per RFC 9309 group semantics (consecutive User-agent lines share rules).
 * @param {string} text
 */
export function parseRobotsTxt(text) {
  /** @type {string[]} */
  const sitemaps = [];
  /** @type {Array<{ type: "allow" | "disallow", pattern: string }>} */
  const rules = [];
  let inWildcardGroup = false;
  let seenRuleInGroup = false;

  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) {
      inWildcardGroup = false;
      seenRuleInGroup = false;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();

    if (key === "sitemap" && val) {
      sitemaps.push(val);
    } else if (key === "user-agent") {
      if (seenRuleInGroup) {
        inWildcardGroup = false;
        seenRuleInGroup = false;
      }
      if (val === "*") {
        inWildcardGroup = true;
      }
    } else if (key === "disallow" || key === "allow") {
      seenRuleInGroup = true;
      if (inWildcardGroup && val !== "") {
        rules.push({ type: key, pattern: val });
      }
    }
  }
  return { sitemaps, rules };
}

/**
 * Evaluate whether a URL pathname is allowed by parsed `robots.txt` wildcard rules.
 * Supports `*` wildcards and trailing `$` end-of-URL anchor; longest match wins.
 * @param {string} pathname
 * @param {Array<{ type: "allow" | "disallow", pattern: string }>} rules
 */
export function isPathAllowedByRobots(pathname, rules) {
  if (!Array.isArray(rules) || rules.length === 0) return true;
  const target = pathname.startsWith("/") ? pathname : `/${pathname}`;
  let bestLen = -1;
  let allowed = true;
  for (const rule of rules) {
    const pat = rule.pattern;
    if (!pat) continue;
    const hasEndAnchor = pat.endsWith("$");
    const core = hasEndAnchor ? pat.slice(0, -1) : pat;
    const escaped = core.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    const regex = new RegExp(`^${escaped}${hasEndAnchor ? "$" : ""}`);
    if (regex.test(target)) {
      const len = pat.length;
      if (len > bestLen || (len === bestLen && rule.type === "allow")) {
        bestLen = len;
        allowed = rule.type === "allow";
      }
    }
  }
  return allowed;
}

/**
 * Decode XML character entities safely (decoding `&amp;` last to prevent double-unescaping).
 * @param {string} s
 */
function decodeXml(s) {
  return String(s ?? "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&")
    .trim();
}

/**
 * Parse XML `<urlset>` or `<sitemapindex>`.
 * @param {string} xml
 */
export function parseSitemapXml(xml) {
  const src = String(xml ?? "").trim();
  const isSitemapIndex = /<sitemapindex[\s>]/i.test(src);
  const isUrlset = /<urlset[\s>]/i.test(src);

  /** @type {Array<{ loc: string, lastmod: string | null, valid_lastmod: boolean }>} */
  const urls = [];
  /** @type {string[]} */
  const childSitemaps = [];

  if (isSitemapIndex) {
    for (const m of src.matchAll(/<sitemap\b[^>]*>([\s\S]*?)<\/sitemap>/gi)) {
      const block = m[1];
      const locMatch = block.match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/i);
      if (locMatch) childSitemaps.push(decodeXml(locMatch[1]));
    }
  } else if (isUrlset) {
    for (const m of src.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)) {
      const block = m[1];
      const locMatch = block.match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/i);
      if (!locMatch) continue;
      const loc = decodeXml(locMatch[1]);
      const lastmodMatch = block.match(/<lastmod\b[^>]*>([\s\S]*?)<\/lastmod>/i);
      const lastmod = lastmodMatch ? decodeXml(lastmodMatch[1]) : null;
      const validLastmod = isValidIsoDate(lastmod);
      urls.push({ loc, lastmod, valid_lastmod: validLastmod });
    }
  }

  return {
    valid: isSitemapIndex || isUrlset,
    kind: isSitemapIndex ? "sitemapindex" : isUrlset ? "urlset" : "invalid",
    urls,
    childSitemaps,
  };
}

/**
 * Extract link paths from RSS 2.0 (`<item><link>`) or Atom (`<entry><link href="...">`).
 * @param {string} xml
 * @param {string} [basePathNoSlash]
 */
export function parseRssPaths(xml, basePathNoSlash = "") {
  const src = String(xml ?? "").trim();
  const valid = /<rss[\s>]/i.test(src) || /<feed[\s>]/i.test(src);
  /** @type {Set<string>} */
  const paths = new Set();
  for (const m of src.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const linkMatch = m[1].match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
    if (linkMatch) paths.add(stripPreviewBase(decodeXml(linkMatch[1]), basePathNoSlash));
  }
  for (const m of src.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const hrefMatch = m[1].match(/<link\b[^>]*\bhref=["']([^"']+)["']/i);
    if (hrefMatch) paths.add(stripPreviewBase(decodeXml(hrefMatch[1]), basePathNoSlash));
  }
  return { valid, paths };
}

/**
 * Extract paths referenced in `/llms.txt` (markdown links or bare URLs),
 * stripping trailing sentence punctuation and optionally filtering to site host.
 * @param {string} text
 * @param {{ allowedHosts?: Set<string>, basePathNoSlash?: string }} [opts]
 */
export function parseLlmsTxtPaths(text, opts = {}) {
  const src = String(text ?? "");
  const allowedHosts = opts.allowedHosts;
  const basePathNoSlash = opts.basePathNoSlash ?? "";
  /** @type {Set<string>} */
  const paths = new Set();

  /** @param {string} rawTarget */
  const addTarget = (rawTarget) => {
    const cleaned = rawTarget.replace(/[.,;:!?]+$/, "").trim();
    if (!cleaned) return;
    if (/^https?:\/\//i.test(cleaned)) {
      try {
        const u = new URL(cleaned);
        if (allowedHosts && allowedHosts.size > 0 && !allowedHosts.has(u.host.toLowerCase())) {
          return;
        }
        paths.add(stripPreviewBase(u.pathname, basePathNoSlash));
      } catch {
        // ignore invalid URL
      }
    } else if (cleaned.startsWith("/")) {
      paths.add(stripPreviewBase(cleaned, basePathNoSlash));
    }
  };

  for (const m of src.matchAll(/\]\(([^)\s]+)\)/g)) {
    addTarget(m[1]);
  }
  for (const m of src.matchAll(/https?:\/\/[^\s)>"']+/g)) {
    addTarget(m[0]);
  }
  return { paths };
}

/**
 * Extract paths referenced in `/index.json` (array of items or `{ items|pages|entries|posts: [...] }`).
 * @param {string} text
 * @param {string} [basePathNoSlash]
 */
export function parseIndexJsonPaths(text, basePathNoSlash = "") {
  try {
    const parsed = JSON.parse(String(text ?? ""));
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.items)
        ? parsed.items
        : Array.isArray(parsed?.pages)
          ? parsed.pages
          : Array.isArray(parsed?.entries)
            ? parsed.entries
            : Array.isArray(parsed?.posts)
              ? parsed.posts
              : [];
    /** @type {Set<string>} */
    const paths = new Set();
    for (const item of list) {
      if (typeof item === "string") {
        paths.add(stripPreviewBase(item, basePathNoSlash));
      } else if (item && typeof item === "object") {
        const candidate = item.url ?? item.path ?? item.href ?? item.permalink ?? item.slug;
        if (typeof candidate === "string" && candidate.trim()) {
          paths.add(stripPreviewBase(candidate.trim(), basePathNoSlash));
        }
      }
    }
    return { valid: true, count: list.length, paths };
  } catch {
    return { valid: false, count: 0, paths: new Set() };
  }
}

/**
 * Parse HTML SEO/discovery signals from raw HTML + headers (ignoring HTML comments).
 * @param {string} html
 * @param {string} pageUrl
 * @param {string} xRobotsTag
 * @param {string} [basePathNoSlash]
 */
export function parseHtmlMetadata(html, pageUrl, xRobotsTag = "", basePathNoSlash = "") {
  const src = String(html ?? "").replace(/<!--[\s\S]*?-->/g, "");
  const titleMatch = src.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeXml(titleMatch[1]).replace(/\s+/g, " ") : "";

  /** @param {string} tag */
  const getAttrs = (tag) => {
    /** @type {Record<string, string>} */
    const attrs = {};
    for (const m of tag.matchAll(/([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      attrs[m[1].toLowerCase()] = decodeXml(m[2] ?? m[3] ?? m[4] ?? "");
    }
    return attrs;
  };

  let canonical = "";
  for (const m of src.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = getAttrs(m[0]);
    const rels = (attrs.rel ?? "").toLowerCase().split(/\s+/);
    if (rels.includes("canonical") && attrs.href) {
      canonical = attrs.href;
      break;
    }
  }

  let metaDescription = "";
  /** @type {string[]} */
  const metaRobotsList = [];
  /** @type {Record<string, string>} */
  const og = {};
  for (const m of src.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = getAttrs(m[0]);
    const name = (attrs.name ?? "").toLowerCase();
    const prop = (attrs.property ?? "").toLowerCase();
    const content = attrs.content ?? "";
    if (name === "description" && content) metaDescription = content;
    if ((name === "robots" || name === "googlebot") && content) metaRobotsList.push(content);
    if (prop.startsWith("og:") && content) og[prop] = content;
  }

  /** @type {string[]} */
  const jsonLdTypes = [];
  let jsonLdValidCount = 0;
  let jsonLdInvalidCount = 0;
  for (const m of src.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(m[1].trim());
      jsonLdValidCount += 1;
      const nodes = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.["@graph"])
          ? parsed["@graph"]
          : [parsed];
      for (const node of nodes) {
        if (node && typeof node === "object" && node["@type"]) {
          const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]];
          for (const t of types) {
            if (typeof t === "string" && !jsonLdTypes.includes(t)) jsonLdTypes.push(t);
          }
        }
      }
    } catch {
      jsonLdInvalidCount += 1;
    }
  }

  const metaRobotsCombined = metaRobotsList.join(", ");
  const noindex =
    /\bnoindex\b/i.test(metaRobotsCombined) || /\bnoindex\b/i.test(String(xRobotsTag ?? ""));

  let canonicalMatchesSelf = false;
  if (canonical) {
    try {
      const canonUrl = new URL(canonical, pageUrl);
      const selfUrl = new URL(pageUrl);
      canonicalMatchesSelf =
        stripPreviewBase(canonUrl.pathname, basePathNoSlash) ===
        stripPreviewBase(selfUrl.pathname, basePathNoSlash);
    } catch {
      canonicalMatchesSelf = false;
    }
  }

  const hasOg = Boolean(og["og:title"] && (og["og:description"] || og["og:type"] || og["og:image"]));

  return {
    title,
    meta_description: metaDescription,
    canonical: canonical || null,
    canonical_matches_self: canonicalMatchesSelf,
    meta_robots: metaRobotsCombined || null,
    x_robots_tag: xRobotsTag || null,
    noindex,
    og_tags: og,
    has_og: hasOg,
    json_ld_count: jsonLdValidCount,
    json_ld_invalid_count: jsonLdInvalidCount,
    json_ld_types: jsonLdTypes,
    has_json_ld: jsonLdValidCount > 0 && jsonLdInvalidCount === 0,
  };
}

/**
 * Fetch a URL manually tracking redirect hops, loop detection, scheme validation, and TTFB.
 * @param {string} url
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [opts]
 */
async function fetchWithTiming(url, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  let current = url;
  let redirects = 0;
  const maxRedirects = 5;
  const visited = new Set([current]);
  const started = performance.now();

  while (true) {
    const parsedCur = new URL(current);
    if (parsedCur.protocol !== "http:" && parsedCur.protocol !== "https:") {
      return {
        status: 0,
        finalUrl: current,
        redirectCount: redirects,
        redirectLoop: true,
        ttfbMs: Math.round(performance.now() - started),
        contentType: "",
        xRobotsTag: "",
        text: "",
      };
    }

    const res = await fetchImpl(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ttfbMs = Math.round(performance.now() - started);
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      const nextUrl = new URL(loc, current);
      if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
        return {
          status: 0,
          finalUrl: nextUrl.toString(),
          redirectCount: redirects + 1,
          redirectLoop: true,
          ttfbMs,
          contentType: "",
          xRobotsTag: "",
          text: "",
        };
      }
      const nextStr = nextUrl.toString();
      if (visited.has(nextStr) || redirects >= maxRedirects) {
        return {
          status: res.status,
          finalUrl: nextStr,
          redirectCount: redirects + 1,
          redirectLoop: true,
          ttfbMs,
          contentType: res.headers.get("content-type") ?? "",
          xRobotsTag: res.headers.get("x-robots-tag") ?? "",
          text: "",
        };
      }
      visited.add(nextStr);
      current = nextStr;
      redirects += 1;
      continue;
    }

    const text = await res.text();
    return {
      status: res.status,
      finalUrl: current,
      redirectCount: redirects,
      redirectLoop: false,
      ttfbMs,
      contentType: res.headers.get("content-type") ?? "",
      xRobotsTag: res.headers.get("x-robots-tag") ?? "",
      text,
    };
  }
}

/**
 * Start an ephemeral localhost static server for a built directory (`dist/`),
 * enforcing strict root containment (including symlink realpath checks and URI decoding).
 * @param {string} rootDir
 */
export async function startStaticServer(rootDir) {
  const absRoot = fs.realpathSync(path.resolve(rootDir));
  const rootPrefix = absRoot.endsWith(path.sep) ? absRoot : `${absRoot}${path.sep}`;

  /** @param {string} candidate */
  const isContained = (candidate) => candidate === absRoot || candidate.startsWith(rootPrefix);

  const server = http.createServer((req, res) => {
    const reqPath = (req.url ?? "/").split("?")[0];
    let decoded;
    try {
      decoded = decodeURIComponent(reqPath);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }
    const cleanRel = decoded.replace(/^\/+/, "");
    let filePath = path.resolve(absRoot, cleanRel);
    if (!isContained(filePath)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      filePath = path.join(filePath, "index.html");
    } else if (!fs.existsSync(filePath) && fs.existsSync(`${filePath}.html`)) {
      filePath = `${filePath}.html`;
    }
    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    let realFile;
    try {
      realFile = fs.realpathSync(filePath);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!isContained(realFile) || !fs.statSync(realFile).isFile()) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    const ext = path.extname(realFile).toLowerCase();
    const mime = MIME_TYPES[ext] ?? "application/octet-stream";
    res.writeHead(200, { "Content-Type": mime });
    fs.createReadStream(realFile).pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(undefined));
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind ephemeral static audit server.");
  }
  return {
    url: `http://127.0.0.1:${addr.port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}

/**
 * Strip CI OIDC tokens and storage/forge credentials before spawning `start_command`.
 * @param {NodeJS.ProcessEnv} [baseEnv]
 */
export function buildSanitizedPreviewEnv(baseEnv = process.env) {
  /** @type {Record<string, string>} */
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_PREFIXES.some((prefix) => k.startsWith(prefix))) continue;
    clean[k] = v;
  }
  return clean;
}

/**
 * Start a user-supplied local preview server (e.g., Astro preview or Wrangler dev)
 * with stripped credentials and fail-fast exit diagnostics.
 * @param {string} command
 * @param {string} targetUrl
 * @param {string} readyPath
 * @param {number} readyTimeoutMs
 * @param {typeof fetch} fetchImpl
 */
async function startPreviewCommand(command, targetUrl, readyPath, readyTimeoutMs, fetchImpl = fetch) {
  const baseUrl = targetUrl || "http://127.0.0.1:4321/";
  /** @type {string[]} */
  const stderrChunks = [];
  /** @type {number | null} */
  let exitedCode = null;
  /** @type {Error | null} */
  let spawnError = null;

  const child = spawn("sh", ["-c", command], {
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
    env: buildSanitizedPreviewEnv(process.env),
  });
  child.stderr?.on("data", (buf) => {
    if (stderrChunks.length < 32) stderrChunks.push(buf.toString("utf-8"));
  });
  child.once("error", (err) => {
    spawnError = err;
  });
  child.once("exit", (code) => {
    exitedCode = code ?? 1;
  });

  const readyUrl = new URL(readyPath || "/", baseUrl).toString();
  const stopChild = () => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  };

  try {
    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new Error(`start_command failed to spawn: ${spawnError.message}`);
      }
      if (exitedCode !== null) {
        const tail = stderrChunks.join("").trim().slice(-600);
        throw new Error(
          `start_command exited early with code ${exitedCode} before ${readyUrl} became ready.${tail ? `\nstderr: ${tail}` : ""}`
        );
      }
      try {
        const res = await fetchImpl(readyUrl, { signal: AbortSignal.timeout(2000) });
        if (res.status < 500) {
          return { url: baseUrl, close: async () => stopChild() };
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    const tail = stderrChunks.join("").trim().slice(-600);
    throw new Error(
      `Timed out waiting ${readyTimeoutMs}ms for ${readyUrl} to become ready.${tail ? `\nstderr: ${tail}` : ""}`
    );
  } catch (err) {
    stopChild();
    throw err;
  }
}

/**
 * Execute an optional repo-local functional/Playwright E2E command against the
 * live audit target using a credential-stripped environment.
 * @param {string} command
 * @param {{ targetUrl: string, outDir: string, timeoutMs: number }} opts
 */
async function runTestSuiteCommand(command, { targetUrl, outDir, timeoutMs }) {
  const trimmed = String(command || "").trim();
  if (!trimmed) {
    return {
      status: "skipped",
      exit_code: null,
      timed_out: false,
      duration_ms: 0,
    };
  }

  const evidenceDir = path.join(outDir, "test-evidence");
  fs.mkdirSync(evidenceDir, { recursive: true });
  const env = {
    ...buildSanitizedPreviewEnv(process.env),
    TARGET_URL: targetUrl,
    BASE_URL: targetUrl.replace(/\/$/, ""),
    AUDIT_OUT_DIR: outDir,
    EVIDENCE_DIR: evidenceDir,
  };

  const startedAt = Date.now();
  const child = spawn("sh", ["-c", trimmed], {
    stdio: "inherit",
    detached: true,
    env,
  });

  let timedOut = false;
  const stopChild = () => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stopChild();
  }, Math.max(1000, timeoutMs));

  /** @type {number} */
  const exitCode = await new Promise((resolve) => {
    child.once("error", () => resolve(1));
    child.once("exit", (code, signal) => {
      if (typeof code === "number") resolve(code);
      else resolve(signal ? 1 : 0);
    });
  });
  clearTimeout(timer);

  return {
    status: !timedOut && exitCode === 0 ? "ok" : "failed",
    exit_code: exitCode,
    timed_out: timedOut,
    duration_ms: Date.now() - startedAt,
  };
}

/**
 * Summarize a Playwright minimal HAR (`{ mode: "minimal", content: "omit" }`).
 * @param {string} harPath
 */
export function summarizeHar(harPath) {
  if (!harPath || !fs.existsSync(harPath)) {
    return {
      present: false,
      request_count: 0,
      failed_requests: 0,
      transfer_bytes: 0,
      body_bytes: 0,
      status_2xx: 0,
      status_3xx: 0,
      status_4xx: 0,
      status_5xx: 0,
      avg_time_ms: 0,
    };
  }
  const har = JSON.parse(fs.readFileSync(harPath, "utf-8"));
  const entries = Array.isArray(har?.log?.entries) ? har.log.entries : [];
  let transferBytes = 0;
  let bodyBytes = 0;
  let failed = 0;
  let s2 = 0;
  let s3 = 0;
  let s4 = 0;
  let s5 = 0;
  let totalTime = 0;

  for (const e of entries) {
    const status = Number(e?.response?.status ?? 0);
    if (status >= 200 && status < 300) s2 += 1;
    else if (status >= 300 && status < 400) s3 += 1;
    else if (status >= 400 && status < 500) {
      s4 += 1;
      failed += 1;
    } else if (status >= 500 || status === 0) {
      s5 += 1;
      failed += 1;
    }
    const tSize = Number(e?.response?._transferSize ?? e?.response?.bodySize ?? 0);
    const bSize = Number(e?.response?.content?.size ?? e?.response?.bodySize ?? 0);
    if (Number.isFinite(tSize) && tSize > 0) transferBytes += tSize;
    if (Number.isFinite(bSize) && bSize > 0) bodyBytes += bSize;
    const t = Number(e?.time ?? 0);
    if (Number.isFinite(t) && t > 0) totalTime += t;
  }

  return {
    present: true,
    request_count: entries.length,
    failed_requests: failed,
    transfer_bytes: Math.round(transferBytes),
    body_bytes: Math.round(bodyBytes),
    status_2xx: s2,
    status_3xx: s3,
    status_4xx: s4,
    status_5xx: s5,
    avg_time_ms: entries.length > 0 ? Math.round(totalTime / entries.length) : 0,
  };
}

/**
 * Dynamically import an optional runtime dependency (`playwright`, `lighthouse`) without static module resolution.
 * Falls back to resolving from caller workspace `node_modules` (`.` / `code` / `code/web` / `NODE_PATH`)
 * so remote composite-action invocations find the repository's installed Playwright/Lighthouse packages.
 * @param {string} name
 * @returns {Promise<any>}
 */
async function loadOptionalModule(name) {
  try {
    return await import(name);
  } catch (primaryErr) {
    const searchDirs = [
      process.cwd(),
      path.join(process.cwd(), "code"),
      path.join(process.cwd(), "code", "web"),
      ...(process.env.NODE_PATH ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean) : []),
    ];
    for (const dir of searchDirs) {
      try {
        const req = createRequire(path.join(dir, "__foundry_resolver__.cjs"));
        const resolved = req.resolve(name);
        return await import(pathToFileURL(resolved).href);
      } catch {
        // continue searching caller node_modules
      }
    }
    throw primaryErr;
  }
}

/**
 * Run Playwright visual + console/pageerror + minimal HAR capture.
 * @param {{ targetUrl: string, outDir: string, mode: "auto" | "required" | "skip" | string }} opts
 */
async function runPlaywrightCapture({ targetUrl, outDir, mode }) {
  if (mode === "skip") {
    return {
      status: "skipped",
      har_path: "",
      har_summary: summarizeHar(""),
      screenshots: /** @type {string[]} */ ([]),
      console_errors: /** @type {string[]} */ ([]),
      page_errors: /** @type {string[]} */ ([]),
      desktop_overflow_x: false,
      mobile_overflow_x: false,
      http_status: null,
    };
  }

  /** @type {any} */
  let pw = null;
  try {
    pw = await loadOptionalModule("playwright");
  } catch {
    try {
      pw = await loadOptionalModule("@playwright/test");
    } catch {
      if (mode === "required") {
        throw new Error("Playwright is required (run_playwright=required) but neither 'playwright' nor '@playwright/test' is installed.");
      }
      return {
        status: "skipped",
        reason: "playwright_not_installed",
        har_path: "",
        har_summary: summarizeHar(""),
        screenshots: /** @type {string[]} */ ([]),
        console_errors: /** @type {string[]} */ ([]),
        page_errors: /** @type {string[]} */ ([]),
        desktop_overflow_x: false,
        mobile_overflow_x: false,
        http_status: null,
      };
    }
  }

  const harPath = path.join(outDir, "network.har");
  const shotsDir = path.join(outDir, "screenshots");
  fs.mkdirSync(shotsDir, { recursive: true });

  const chromium = pw?.chromium ?? pw?.default?.chromium;
  if (!chromium || typeof chromium.launch !== "function") {
    throw new Error("Resolved Playwright module does not expose chromium.launch().");
  }
  const consoleErrors = /** @type {string[]} */ ([]);
  const pageErrors = /** @type {string[]} */ ([]);
  const launchOpts = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
    : {};
  const browser = await chromium.launch(launchOpts);
  let desktopOverflowX = false;
  let mobileOverflowX = false;
  let httpStatus = null;

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: "reduce",
      recordHar: { path: harPath, mode: "minimal", content: "omit" },
    });
    const page = await context.newPage();
    page.on("pageerror", (/** @type {Error} */ err) => pageErrors.push(err.message));
    page.on("console", (/** @type {any} */ msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    const resp = await page.goto(targetUrl, { waitUntil: "networkidle", timeout: 30_000 });
    httpStatus = resp ? resp.status() : null;
    desktopOverflowX = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    await page.screenshot({ path: path.join(shotsDir, "desktop-home.png"), fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    mobileOverflowX = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    await page.screenshot({ path: path.join(shotsDir, "mobile-home.png"), fullPage: true });

    await context.close();
  } finally {
    await browser.close();
  }

  const harSummary = summarizeHar(harPath);
  fs.writeFileSync(
    path.join(outDir, "har-summary.json"),
    `${JSON.stringify(harSummary, null, 2)}\n`
  );

  return {
    status: "ok",
    har_path: harPath,
    har_summary: harSummary,
    screenshots: ["screenshots/desktop-home.png", "screenshots/mobile-home.png"],
    console_errors: consoleErrors,
    page_errors: pageErrors,
    desktop_overflow_x: desktopOverflowX,
    mobile_overflow_x: mobileOverflowX,
    http_status: httpStatus,
  };
}

/** @returns {Promise<number>} */
function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("No free port"))));
    });
  });
}

/**
 * Resolve an executable Chromium binary from env, Playwright, or PATH.
 * @param {any} [pw]
 * @returns {string | null}
 */
export function resolveChromiumBin(pw) {
  const envBin = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (envBin && fs.existsSync(envBin)) {
    return envBin;
  }
  if (pw?.chromium?.executablePath) {
    try {
      const p = pw.chromium.executablePath();
      if (p && fs.existsSync(p)) return p;
    } catch {
      // fall through to PATH scan
    }
  }
  const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const bin of ["chromium", "google-chrome-stable", "google-chrome", "chromium-browser"]) {
    for (const dir of pathEntries) {
      const candidate = path.join(dir, bin);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

/**
 * Run Lighthouse against targetUrl and write uncompressed JSON + summary + HTML.
 * @param {{ targetUrl: string, outDir: string, mode: "auto" | "required" | "skip" | string }} opts
 */
async function runLighthouseAudit({ targetUrl, outDir, mode }) {
  if (mode === "skip") {
    return { status: "skipped", report_json_path: "", summary: null };
  }

  /** @type {any} */
  let lhMod = null;
  try {
    lhMod = await loadOptionalModule("lighthouse");
  } catch {
    if (mode === "required") {
      throw new Error("Lighthouse is required (run_lighthouse=required) but 'lighthouse' package is not installed.");
    }
    return { status: "skipped", reason: "lighthouse_not_installed", report_json_path: "", summary: null };
  }

  let pw = null;
  try {
    pw = await loadOptionalModule("playwright");
  } catch {
    try {
      pw = await loadOptionalModule("@playwright/test");
    } catch {
      // optional for executable path lookup
    }
  }

  const chromeBin = resolveChromiumBin(pw);
  if (!chromeBin) {
    if (mode === "required") {
      throw new Error("Lighthouse is required (run_lighthouse=required) but no Chromium executable was found.");
    }
    return { status: "skipped", reason: "chromium_not_found", report_json_path: "", summary: null };
  }

  const lighthouseFn = lhMod.default ?? lhMod;
  const port = await findFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-website-audit-lh-"));
  /** @type {Error | null} */
  let chromeErr = null;
  const chrome = spawn(
    chromeBin,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "about:blank",
    ],
    { stdio: "ignore" }
  );
  chrome.once("error", (err) => {
    chromeErr = err;
  });

  try {
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      if (chromeErr) {
        throw new Error(`Failed to launch Chromium (${chromeBin}): ${chromeErr.message}`);
      }
      try {
        if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) {
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!ready) {
      throw new Error(`Chromium DevTools port ${port} did not become ready.`);
    }

    const res = await lighthouseFn(targetUrl, {
      port,
      output: ["json", "html"],
      logLevel: "error",
      onlyCategories: ["performance", "accessibility", "best-practices", "seo"],
      formFactor: "desktop",
      screenEmulation: { mobile: false, width: 1440, height: 900, deviceScaleFactor: 1, disabled: false },
    });
    if (!res) throw new Error(`Lighthouse returned empty result for ${targetUrl}`);

    const [jsonStr, htmlStr] = Array.isArray(res.report) ? res.report : [res.report, ""];
    const lhr = res.lhr;
    /** @param {string} c */
    const score = (c) => Math.round(((lhr.categories[c]?.score ?? 0)) * 100);
    const summary = {
      url: targetUrl,
      performance: score("performance"),
      accessibility: score("accessibility"),
      best_practices: score("best-practices"),
      seo: score("seo"),
      fcp_ms: Math.round(lhr.audits["first-contentful-paint"]?.numericValue ?? 0),
      lcp_ms: Math.round(lhr.audits["largest-contentful-paint"]?.numericValue ?? 0),
      tbt_ms: Math.round(lhr.audits["total-blocking-time"]?.numericValue ?? 0),
      cls: Math.round((lhr.audits["cumulative-layout-shift"]?.numericValue ?? 0) * 1000) / 1000,
      ttfb_ms: Math.round(lhr.audits["server-response-time"]?.numericValue ?? 0),
    };

    const jsonPath = path.join(outDir, "lighthouse-report.json");
    fs.writeFileSync(jsonPath, jsonStr);
    fs.writeFileSync(
      path.join(outDir, "lighthouse-summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`
    );
    if (htmlStr) {
      fs.writeFileSync(path.join(outDir, "lighthouse-report.html"), htmlStr);
    }
    return { status: "ok", report_json_path: jsonPath, summary };
  } finally {
    const exited = new Promise((r) => {
      if (chrome.exitCode !== null || chromeErr) return r(undefined);
      chrome.once("exit", () => r(undefined));
      setTimeout(() => r(undefined), 2000);
    });
    if (!chromeErr) chrome.kill("SIGTERM");
    await exited;
    fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/**
 * Execute the full discovery & sitemap audit against a live/local/subpath base URL.
 * @param {{
 *   baseUrl: string,
 *   routes?: string[],
 *   maxPages?: number,
 *   extraRequiredFiles?: string[],
 *   fetchImpl?: typeof fetch,
 * }} opts
 */
export async function runDiscoveryAudit({
  baseUrl,
  routes = ["/"],
  maxPages = 25,
  extraRequiredFiles = [],
  fetchImpl = fetch,
}) {
  const ctx = parseBaseContext(baseUrl);
  const endpointUrl = (/** @type {string} */ rel) => resolveTargetUrl(ctx, rel);

  // 1. robots.txt
  const robotsRes = await fetchWithTiming(endpointUrl("/robots.txt"), { fetchImpl });
  const robotsOk = robotsRes.status === 200 && !robotsRes.redirectLoop;
  const robotsParsed = robotsOk ? parseRobotsTxt(robotsRes.text) : { sitemaps: [], rules: [] };

  // 2. sitemap.xml (with sitemapindex recursion up to 1 level)
  const sitemapPath = robotsParsed.sitemaps.length > 0
    ? resolveTargetUrl(ctx, robotsParsed.sitemaps[0])
    : endpointUrl("/sitemap.xml");
  let sitemapRes = await fetchWithTiming(sitemapPath, { fetchImpl });
  if (sitemapRes.status !== 200 && sitemapPath !== endpointUrl("/sitemap.xml")) {
    sitemapRes = await fetchWithTiming(endpointUrl("/sitemap.xml"), { fetchImpl });
  }
  const sitemapOk = sitemapRes.status === 200 && !sitemapRes.redirectLoop;
  const sitemapParsed = sitemapOk
    ? parseSitemapXml(sitemapRes.text)
    : { valid: false, kind: "missing", urls: [], childSitemaps: [] };

  /** @type {Array<{ loc: string, lastmod: string | null, valid_lastmod: boolean }>} */
  const sitemapEntries = [...sitemapParsed.urls];
  if (sitemapParsed.kind === "sitemapindex") {
    for (const childLoc of sitemapParsed.childSitemaps.slice(0, 10)) {
      const childUrl = resolveTargetUrl(ctx, childLoc);
      const childRes = await fetchWithTiming(childUrl, { fetchImpl });
      if (childRes.status === 200 && !childRes.redirectLoop) {
        const parsed = parseSitemapXml(childRes.text);
        sitemapEntries.push(...parsed.urls);
      }
    }
  }

  const sitemapPathMap = new Map(
    sitemapEntries.map((u) => [stripPreviewBase(u.loc, ctx.basePathNoSlash), u])
  );
  const validLastmodCount = sitemapEntries.filter((u) => u.valid_lastmod).length;
  const lastmodCoveragePct =
    sitemapEntries.length > 0
      ? Math.round((validLastmodCount / sitemapEntries.length) * 1000) / 10
      : 0;

  // Allowed site hosts (audited origin + sitemap <loc> hosts) for llms.txt host filtering
  const allowedHosts = new Set([new URL(ctx.origin).host.toLowerCase()]);
  for (const entry of sitemapEntries) {
    try {
      allowedHosts.add(new URL(entry.loc).host.toLowerCase());
    } catch {
      // ignore
    }
  }

  // 3. Discovery endpoints: rss.xml, llms.txt, index.json, version.json
  const [rssRes, llmsRes, indexJsonRes, versionRes] = await Promise.all([
    fetchWithTiming(endpointUrl("/rss.xml"), { fetchImpl }),
    fetchWithTiming(endpointUrl("/llms.txt"), { fetchImpl }),
    fetchWithTiming(endpointUrl("/index.json"), { fetchImpl }),
    fetchWithTiming(endpointUrl("/version.json"), { fetchImpl }),
  ]);

  const rssParsed =
    rssRes.status === 200 && !rssRes.redirectLoop
      ? parseRssPaths(rssRes.text, ctx.basePathNoSlash)
      : { valid: false, paths: new Set() };
  const llmsParsed =
    llmsRes.status === 200 && !llmsRes.redirectLoop
      ? parseLlmsTxtPaths(llmsRes.text, { allowedHosts, basePathNoSlash: ctx.basePathNoSlash })
      : { paths: new Set() };
  const indexJsonParsed =
    indexJsonRes.status === 200 && !indexJsonRes.redirectLoop
      ? parseIndexJsonPaths(indexJsonRes.text, ctx.basePathNoSlash)
      : { valid: false, count: 0, paths: new Set() };

  let detectedReleaseId = "";
  if (versionRes.status === 200 && !versionRes.redirectLoop) {
    try {
      const v = JSON.parse(versionRes.text);
      detectedReleaseId = String(v.release_id ?? v.git_sha ?? v.sha ?? v.version ?? "").trim();
    } catch {
      // ignore non-JSON version.json
    }
  }

  // Fetch any custom required discovery files outside the 6 standard keys
  /** @type {Record<string, { status: number, ok: boolean }>} */
  const customFiles = {};
  for (const relFile of extraRequiredFiles) {
    const res = await fetchWithTiming(endpointUrl(`/${relFile}`), { fetchImpl });
    customFiles[relFile] = {
      status: res.status,
      ok: res.status === 200 && !res.redirectLoop && res.text.trim().length > 0,
    };
  }

  // 4. Build bounded crawl queue (explicit routes + sitemap URLs)
  /** @type {string[]} */
  const queuePaths = [];
  const seen = new Set();
  const pushPath = (/** @type {string} */ p) => {
    const norm = stripPreviewBase(p, ctx.basePathNoSlash);
    if (!seen.has(norm) && queuePaths.length < maxPages) {
      seen.add(norm);
      queuePaths.push(norm);
    }
  };
  for (const r of routes) pushPath(r);
  for (const entry of sitemapEntries) pushPath(entry.loc);

  /** @type {Array<Record<string, any>>} */
  const pages = [];
  for (const pagePath of queuePaths) {
    const fullUrl = resolveTargetUrl(ctx, pagePath);
    const res = await fetchWithTiming(fullUrl, { fetchImpl });
    const isHtml = res.contentType.includes("text/html") || /<!doctype html|<html/i.test(res.text);
    const meta = isHtml
      ? parseHtmlMetadata(res.text, res.finalUrl, res.xRobotsTag, ctx.basePathNoSlash)
      : null;
    const smEntry = sitemapPathMap.get(pagePath);
    pages.push({
      path: pagePath,
      url: fullUrl,
      final_url: res.finalUrl,
      http_status: res.status,
      redirect_count: res.redirectCount,
      redirect_loop: Boolean(res.redirectLoop),
      ttfb_ms: res.ttfbMs,
      robots_allowed: isPathAllowedByRobots(pagePath, robotsParsed.rules),
      noindex: meta ? meta.noindex : /\bnoindex\b/i.test(res.xRobotsTag),
      x_robots_tag: res.xRobotsTag || null,
      canonical: meta?.canonical ?? null,
      canonical_matches_self: meta?.canonical_matches_self ?? false,
      title: meta?.title ?? null,
      has_og: meta?.has_og ?? false,
      og_tag_count: meta ? Object.keys(meta.og_tags).length : 0,
      has_json_ld: meta?.has_json_ld ?? false,
      json_ld_types: meta?.json_ld_types ?? [],
      in_sitemap: Boolean(smEntry),
      sitemap_lastmod: smEntry?.lastmod ?? null,
      sitemap_valid_lastmod: Boolean(smEntry?.valid_lastmod),
      in_rss: rssParsed.paths.has(pagePath),
      in_llms_txt: llmsParsed.paths.has(pagePath),
      in_index_json: indexJsonParsed.paths.has(pagePath),
    });
  }

  return {
    base_url: baseUrl,
    origin: ctx.origin,
    base_path: ctx.basePath,
    detected_release_id: detectedReleaseId || null,
    endpoints: {
      robots_txt: {
        status: robotsRes.status,
        ok: robotsOk,
        sitemaps: robotsParsed.sitemaps,
        wildcard_rules: robotsParsed.rules.length,
      },
      sitemap_xml: {
        status: sitemapRes.status,
        ok: sitemapOk && sitemapParsed.valid && sitemapEntries.length > 0,
        kind: sitemapParsed.kind,
        url_count: sitemapEntries.length,
        valid_lastmod_count: validLastmodCount,
        lastmod_coverage_pct: lastmodCoveragePct,
      },
      rss_xml: {
        status: rssRes.status,
        ok: rssRes.status === 200 && !rssRes.redirectLoop && rssParsed.valid,
        item_count: rssParsed.paths.size,
      },
      llms_txt: {
        status: llmsRes.status,
        ok: llmsRes.status === 200 && !llmsRes.redirectLoop && llmsRes.text.trim().length > 0,
        link_count: llmsParsed.paths.size,
      },
      index_json: {
        status: indexJsonRes.status,
        ok: indexJsonRes.status === 200 && !indexJsonRes.redirectLoop && indexJsonParsed.valid,
        item_count: indexJsonParsed.count,
      },
      version_json: {
        status: versionRes.status,
        ok: versionRes.status === 200 && !versionRes.redirectLoop && Boolean(detectedReleaseId),
        release_id: detectedReleaseId || null,
      },
      custom_files: customFiles,
    },
    pages,
  };
}

/**
 * Build a schema-valid ATIF-v1.8 leaf trajectory summarizing the website audit.
 * @param {{
 *   sessionId: string,
 *   repo: string,
 *   actor: string,
 *   targetType: string,
 *   targetUrl: string,
 *   releaseId: string,
 *   prNumber: string,
 *   dryRun: boolean,
 *   passed: boolean,
 *   failures: string[],
 *   stageStatuses: { discovery: string, playwright: string, lighthouse: string, test_suite: string },
 *   discovery: Record<string, any>,
 *   playwrightResult: Record<string, any>,
 *   lighthouseResult: Record<string, any>,
 *   testSuiteResult?: Record<string, any>,
 * }} params
 */
export function buildWebsiteAuditAtif(params) {
  const now = new Date().toISOString();
  const {
    sessionId,
    repo,
    actor,
    targetType,
    targetUrl,
    releaseId,
    prNumber,
    dryRun,
    passed,
    failures,
    stageStatuses,
    discovery,
    playwrightResult,
    lighthouseResult,
    testSuiteResult = { status: "skipped", exit_code: null, timed_out: false, duration_ms: 0 },
  } = params;

  const pages = Array.isArray(discovery?.pages) ? discovery.pages : [];
  const brokenPages = pages.filter((p) => p.http_status >= 400 || p.http_status === 0 || p.redirect_loop).length;
  const canonicalMatches = pages.filter((p) => p.canonical_matches_self).length;
  const noindexPages = pages.filter((p) => p.noindex).length;
  const ogPages = pages.filter((p) => p.has_og).length;
  const jsonLdPages = pages.filter((p) => p.has_json_ld).length;

  return {
    schema_version: "ATIF-v1.8",
    session_id: sessionId,
    agent: {
      name: "foundry-website-audit",
      version: "0.1.0",
      model_name: null,
    },
    steps: [
      {
        step_id: 1,
        timestamp: now,
        source: "user",
        message: `Run website-audit against ${targetUrl} (target_type=${targetType}, dry_run=${dryRun})`,
      },
      {
        step_id: 2,
        timestamp: now,
        source: "agent",
        message: `Discovery audit crawled ${pages.length} page(s): sitemap_urls=${discovery?.endpoints?.sitemap_xml?.url_count ?? 0}, lastmod_coverage_pct=${discovery?.endpoints?.sitemap_xml?.lastmod_coverage_pct ?? 0}, broken_pages=${brokenPages}`,
      },
      {
        step_id: 3,
        timestamp: now,
        source: "system",
        message: passed
          ? `Website audit PASSED (${targetUrl})`
          : `Website audit FAILED (${failures.length} violation(s)): ${failures.join("; ")}`,
      },
    ],
    final_metrics: {
      total_prompt_tokens: 0,
      total_completion_tokens: 0,
      total_cost_usd: 0,
      total_steps: 3,
    },
    extra: {
      benchmark: "website-audit",
      passed,
      failures,
      foundry: {
        flow: "website-audit",
        actor,
        repo,
        commit_sha: releaseId || null,
        pr_number: prNumber ? parseIntSafe(prNumber, 0) || null : null,
        release_id: releaseId || discovery?.detected_release_id || null,
        stages: [
          { id: "discovery", status: stageStatuses.discovery },
          { id: "playwright", status: stageStatuses.playwright },
          { id: "lighthouse", status: stageStatuses.lighthouse },
          { id: "test_suite", status: stageStatuses.test_suite },
        ],
      },
      website_audit: {
        audited_at: now,
        target_type: targetType,
        target_url: targetUrl,
        dry_run: dryRun,
        release_id: releaseId || discovery?.detected_release_id || null,
        endpoints: discovery?.endpoints ?? {},
        page_summary: {
          crawled_pages: pages.length,
          broken_pages: brokenPages,
          canonical_matches: canonicalMatches,
          noindex_pages: noindexPages,
          og_pages: ogPages,
          json_ld_pages: jsonLdPages,
        },
        playwright: {
          status: playwrightResult.status,
          http_status: playwrightResult.http_status ?? null,
          console_error_count: (playwrightResult.console_errors ?? []).length,
          console_errors: (playwrightResult.console_errors ?? []).slice(0, 10),
          page_error_count: (playwrightResult.page_errors ?? []).length,
          page_errors: (playwrightResult.page_errors ?? []).slice(0, 10),
          desktop_overflow_x: Boolean(playwrightResult.desktop_overflow_x),
          mobile_overflow_x: Boolean(playwrightResult.mobile_overflow_x),
          screenshots: playwrightResult.screenshots ?? [],
          har: playwrightResult.har_summary ?? summarizeHar(""),
        },
        lighthouse: {
          status: lighthouseResult.status,
          ...(lighthouseResult.summary ?? {}),
        },
        test_suite: testSuiteResult,
        pages,
      },
    },
  };
}

/**
 * Main programmatic entrypoint for `actions/website-audit`.
 * @param {Record<string, any>} opts
 */
export async function runWebsiteAudit(opts) {
  const dryRun = parseBool(opts.dryRun, false);
  const outDir = path.resolve(opts.outDir || "dist-audit");
  fs.mkdirSync(outDir, { recursive: true });

  const routes = String(opts.routes || "/")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const maxPages = Math.max(1, parseIntSafe(opts.maxPages, 25));
  const requireSitemap = parseBool(opts.requireSitemap, true);
  const requireLastmod = parseBool(opts.requireLastmod, false);
  const requireCanonical = parseBool(opts.requireCanonical, false);
  const requiredFiles = String(opts.requireDiscoveryFiles ?? "robots.txt,sitemap.xml")
    .split(",")
    .map((s) => s.trim().replace(/^\/+/, ""))
    .filter(Boolean);

  const standardFileKeys = {
    "robots.txt": "robots_txt",
    "sitemap.xml": "sitemap_xml",
    "rss.xml": "rss_xml",
    "llms.txt": "llms_txt",
    "index.json": "index_json",
    "version.json": "version_json",
  };
  const extraRequiredFiles = requiredFiles.filter((f) => !(f in standardFileKeys));

  const minPerf = parseIntSafe(opts.minPerformance, 0);
  const minA11y = parseIntSafe(opts.minAccessibility, 0);
  const minBp = parseIntSafe(opts.minBestPractices, 0);
  const minSeo = parseIntSafe(opts.minSeo, 0);

  let targetType = String(opts.targetType || "auto").trim().toLowerCase();
  if (targetType === "auto") {
    if (opts.startCommand) targetType = "worker-preview";
    else if (opts.sourceDir && !opts.targetUrl) targetType = "static-dir";
    else targetType = "url";
  }

  let cleanup = async () => {};
  let resolvedUrl = String(opts.targetUrl || "").trim();

  /** @type {Record<string, any>} */
  let discovery;
  /** @type {Record<string, any>} */
  let playwrightResult;
  /** @type {Record<string, any>} */
  let lighthouseResult;
  /** @type {Record<string, any>} */
  let testSuiteResult = {
    status: "skipped",
    exit_code: null,
    timed_out: false,
    duration_ms: 0,
  };

  if (dryRun && !resolvedUrl && !opts.sourceDir && !opts.startCommand) {
    resolvedUrl = "https://preview.example.com/example-org/website/pr/42/";
    discovery = {
      base_url: resolvedUrl,
      origin: "https://preview.example.com",
      base_path: "/example-org/website/pr/42/",
      detected_release_id: opts.releaseId || "dry-run-0000000",
      endpoints: {
        robots_txt: { status: 200, ok: true, sitemaps: ["https://preview.example.com/example-org/website/pr/42/sitemap.xml"], wildcard_rules: 0 },
        sitemap_xml: { status: 200, ok: true, kind: "urlset", url_count: 1, valid_lastmod_count: 1, lastmod_coverage_pct: 100 },
        rss_xml: { status: 200, ok: true, item_count: 1 },
        llms_txt: { status: 200, ok: true, link_count: 1 },
        index_json: { status: 200, ok: true, item_count: 1 },
        version_json: { status: 200, ok: true, release_id: opts.releaseId || "dry-run-0000000" },
        custom_files: {},
      },
      pages: [
        {
          path: "/",
          url: resolvedUrl,
          final_url: resolvedUrl,
          http_status: 200,
          redirect_count: 0,
          redirect_loop: false,
          ttfb_ms: 12,
          robots_allowed: true,
          noindex: false,
          x_robots_tag: null,
          canonical: resolvedUrl,
          canonical_matches_self: true,
          title: "Example Dry-Run Preview",
          has_og: true,
          og_tag_count: 4,
          has_json_ld: true,
          json_ld_types: ["WebSite"],
          in_sitemap: true,
          sitemap_lastmod: "2026-12-26T00:00:00Z",
          sitemap_valid_lastmod: true,
          in_rss: true,
          in_llms_txt: true,
          in_index_json: true,
        },
      ],
    };
    playwrightResult = {
      status: "skipped",
      har_path: "",
      har_summary: summarizeHar(""),
      screenshots: [],
      console_errors: [],
      page_errors: [],
      desktop_overflow_x: false,
      mobile_overflow_x: false,
      http_status: 200,
    };
    lighthouseResult = {
      status: "skipped",
      report_json_path: "",
      summary: null,
    };
  } else {
    try {
      if (opts.startCommand) {
        const started = await startPreviewCommand(
          opts.startCommand,
          resolvedUrl,
          opts.readyPath || "/",
          parseIntSafe(opts.readyTimeoutMs, 30_000),
          opts.fetchImpl ?? fetch
        );
        resolvedUrl = started.url;
        cleanup = started.close;
      } else if (opts.sourceDir && !resolvedUrl) {
        const srv = await startStaticServer(opts.sourceDir);
        resolvedUrl = srv.url;
        cleanup = srv.close;
      }

      if (!resolvedUrl) {
        throw new Error("One of target_url, source_dir, or start_command is required.");
      }

      discovery = await runDiscoveryAudit({
        baseUrl: resolvedUrl,
        routes,
        maxPages,
        extraRequiredFiles,
        fetchImpl: opts.fetchImpl ?? fetch,
      });

      const pwMode = dryRun ? "skip" : String(opts.runPlaywright || "auto").toLowerCase();
      const lhMode = dryRun ? "skip" : String(opts.runLighthouse || "auto").toLowerCase();

      playwrightResult = await runPlaywrightCapture({
        targetUrl: resolvedUrl,
        outDir,
        mode: pwMode,
      });
      lighthouseResult = await runLighthouseAudit({
        targetUrl: resolvedUrl,
        outDir,
        mode: lhMode,
      });

      if (!dryRun && opts.testCommand) {
        testSuiteResult = await runTestSuiteCommand(opts.testCommand, {
          targetUrl: resolvedUrl,
          outDir,
          timeoutMs: parseIntSafe(opts.testTimeoutMs, 600_000),
        });
      }
    } finally {
      await cleanup();
    }
  }

  // Evaluate deterministic audit gates per stage
  /** @type {string[]} */
  const discoveryFailures = [];
  /** @type {string[]} */
  const playwrightFailures = [];
  /** @type {string[]} */
  const lighthouseFailures = [];

  const ep = discovery.endpoints;
  let sitemapFailed = false;
  for (const file of requiredFiles) {
    const key = standardFileKeys[file];
    if (key) {
      if (!ep[key]?.ok) {
        if (key === "sitemap_xml") sitemapFailed = true;
        discoveryFailures.push(`required discovery file /${file} missing or invalid (HTTP ${ep[key]?.status ?? 0})`);
      }
    } else if (!ep.custom_files?.[file]?.ok) {
      discoveryFailures.push(
        `required discovery file /${file} missing or invalid (HTTP ${ep.custom_files?.[file]?.status ?? 0})`
      );
    }
  }
  if (requireSitemap && !ep.sitemap_xml?.ok && !sitemapFailed) {
    discoveryFailures.push(`sitemap.xml missing, empty, or invalid (HTTP ${ep.sitemap_xml?.status ?? 0})`);
  }
  if (requireLastmod && ep.sitemap_xml?.ok && ep.sitemap_xml.lastmod_coverage_pct < 100) {
    discoveryFailures.push(`sitemap.xml lastmod coverage is ${ep.sitemap_xml.lastmod_coverage_pct}% (expected 100%)`);
  }
  for (const p of discovery.pages) {
    if (p.redirect_loop) {
      discoveryFailures.push(`page ${p.path} exceeded redirect limit or entered redirect loop`);
    } else if (p.http_status >= 400 || p.http_status === 0) {
      discoveryFailures.push(`page ${p.path} returned HTTP ${p.http_status}`);
    }
    if (requireCanonical && p.http_status === 200 && !p.canonical_matches_self) {
      discoveryFailures.push(`page ${p.path} missing self-matching <link rel="canonical">`);
    }
  }

  if ((playwrightResult.console_errors?.length ?? 0) > 0) {
    const sample = String(playwrightResult.console_errors[0] || "").slice(0, 160);
    playwrightFailures.push(
      `Playwright observed ${playwrightResult.console_errors.length} console error(s)${sample ? `: ${sample}` : ""}`
    );
  }
  if ((playwrightResult.page_errors?.length ?? 0) > 0) {
    const sample = String(playwrightResult.page_errors[0] || "").slice(0, 160);
    playwrightFailures.push(
      `Playwright observed ${playwrightResult.page_errors.length} page error(s)${sample ? `: ${sample}` : ""}`
    );
  }
  if (playwrightResult.status === "ok" && (playwrightResult.http_status === null || playwrightResult.http_status >= 400)) {
    playwrightFailures.push(`Playwright navigation returned HTTP ${playwrightResult.http_status}`);
  }
  if (playwrightResult.status === "ok" && playwrightResult.desktop_overflow_x) {
    playwrightFailures.push("Playwright observed desktop (1280px) horizontal overflow");
  }
  if (playwrightResult.status === "ok" && playwrightResult.mobile_overflow_x) {
    playwrightFailures.push("Playwright observed mobile (390px) horizontal overflow");
  }

  const lh = lighthouseResult.summary;
  if (lh) {
    if (minPerf > 0 && lh.performance < minPerf) lighthouseFailures.push(`Lighthouse performance ${lh.performance} < ${minPerf}`);
    if (minA11y > 0 && lh.accessibility < minA11y) lighthouseFailures.push(`Lighthouse accessibility ${lh.accessibility} < ${minA11y}`);
    if (minBp > 0 && lh.best_practices < minBp) lighthouseFailures.push(`Lighthouse best-practices ${lh.best_practices} < ${minBp}`);
    if (minSeo > 0 && lh.seo < minSeo) lighthouseFailures.push(`Lighthouse seo ${lh.seo} < ${minSeo}`);
  }

  /** @type {string[]} */
  const testFailures = [];
  if (testSuiteResult.status === "failed") {
    testFailures.push(
      testSuiteResult.timed_out
        ? `test_command timed out after ${parseIntSafe(opts.testTimeoutMs, 600_000)}ms`
        : `test_command exited with code ${testSuiteResult.exit_code}`
    );
  }

  const failures = [...discoveryFailures, ...playwrightFailures, ...lighthouseFailures, ...testFailures];
  const passed = failures.length === 0;
  const stageStatuses = {
    discovery: discoveryFailures.length === 0 ? "ok" : "failed",
    playwright: playwrightFailures.length === 0 && playwrightResult.status !== "failed" ? "ok" : "failed",
    lighthouse: lighthouseFailures.length === 0 && lighthouseResult.status !== "failed" ? "ok" : "failed",
    test_suite: testSuiteResult.status === "failed" ? "failed" : "ok",
  };

  const discoveryPath = path.join(outDir, "discovery-audit.json");
  fs.writeFileSync(discoveryPath, `${JSON.stringify(discovery, null, 2)}\n`);

  const atif = buildWebsiteAuditAtif({
    sessionId: opts.sessionId || `website-audit-${Date.now()}`,
    repo: opts.repo || process.env.GITHUB_REPOSITORY || "example-org/website",
    actor: opts.actor || process.env.GITHUB_ACTOR || "foundry-bot",
    targetType,
    targetUrl: resolvedUrl,
    releaseId: opts.releaseId || "",
    prNumber: opts.prNumber || "",
    dryRun,
    passed,
    failures,
    stageStatuses,
    discovery,
    playwrightResult,
    lighthouseResult,
    testSuiteResult,
  });
  const atifPath = path.join(outDir, "atif.json");
  fs.writeFileSync(atifPath, `${JSON.stringify(atif, null, 2)}\n`);

  return {
    passed,
    failures,
    outDir,
    atifPath,
    discoveryPath,
    harPath: playwrightResult.har_path || "",
    lighthouseJsonPath: lighthouseResult.report_json_path || "",
    screenshotFiles: playwrightResult.screenshots || [],
    sitemapUrls: ep.sitemap_xml?.url_count ?? 0,
    lastmodCoveragePct: ep.sitemap_xml?.lastmod_coverage_pct ?? 0,
    lighthouseSummary: lh,
    testSuiteResult,
    atif,
    discovery,
  };
}

/** @param {Record<string, string | number | boolean>} outputs */
function writeOutputs(outputs) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const lines = Object.entries(outputs).map(([k, v]) => {
    const clean = String(v ?? "").replace(/[\r\n]+/g, " ");
    return `${k}=${clean}`;
  });
  fs.appendFileSync(outPath, `${lines.join("\n")}\n`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const result = await runWebsiteAudit({
    targetUrl: process.env.INPUT_TARGET_URL || "",
    targetType: process.env.INPUT_TARGET_TYPE || "auto",
    sourceDir: process.env.INPUT_SOURCE_DIR || "",
    startCommand: process.env.INPUT_START_COMMAND || "",
    readyPath: process.env.INPUT_READY_PATH || "/",
    readyTimeoutMs: process.env.INPUT_READY_TIMEOUT_MS || "30000",
    testCommand: process.env.INPUT_TEST_COMMAND || "",
    testTimeoutMs: process.env.INPUT_TEST_TIMEOUT_MS || "600000",
    routes: process.env.INPUT_ROUTES || "/",
    maxPages: process.env.INPUT_MAX_PAGES || "25",
    outDir: process.env.INPUT_OUT_DIR || "dist-audit",
    runPlaywright: process.env.INPUT_RUN_PLAYWRIGHT || "auto",
    runLighthouse: process.env.INPUT_RUN_LIGHTHOUSE || "auto",
    minPerformance: process.env.INPUT_MIN_PERFORMANCE || "0",
    minAccessibility: process.env.INPUT_MIN_ACCESSIBILITY || "0",
    minBestPractices: process.env.INPUT_MIN_BEST_PRACTICES || "0",
    minSeo: process.env.INPUT_MIN_SEO || "0",
    requireSitemap: process.env.INPUT_REQUIRE_SITEMAP || "true",
    requireLastmod: process.env.INPUT_REQUIRE_LASTMOD || "false",
    requireCanonical: process.env.INPUT_REQUIRE_CANONICAL || "false",
    requireDiscoveryFiles: process.env.INPUT_REQUIRE_DISCOVERY_FILES ?? "robots.txt,sitemap.xml",
    releaseId: process.env.INPUT_RELEASE_ID || process.env.GITHUB_SHA || "",
    prNumber: process.env.INPUT_PR_NUMBER || "",
    dryRun: process.env.INPUT_DRY_RUN || "false",
  });

  writeOutputs({
    passed: result.passed,
    out_dir: result.outDir,
    atif_path: result.atifPath,
    discovery_path: result.discoveryPath,
    har_path: result.harPath,
    lighthouse_json_path: result.lighthouseJsonPath,
    screenshot_files: result.screenshotFiles.join(","),
    sitemap_urls: result.sitemapUrls,
    lastmod_coverage_pct: result.lastmodCoveragePct,
    lighthouse_performance: result.lighthouseSummary?.performance ?? "",
    lighthouse_accessibility: result.lighthouseSummary?.accessibility ?? "",
    lighthouse_best_practices: result.lighthouseSummary?.best_practices ?? "",
    lighthouse_seo: result.lighthouseSummary?.seo ?? "",
    test_status: result.testSuiteResult?.status ?? "skipped",
  });

  console.log(
    `[website-audit] passed=${result.passed} sitemap_urls=${result.sitemapUrls} lastmod=${result.lastmodCoveragePct}% atif=${result.atifPath}`
  );
  if (!result.passed) {
    for (const f of result.failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
}
