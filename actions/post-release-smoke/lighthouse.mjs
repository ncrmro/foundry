/**
 * Homepage Lighthouse audit runner with explicit remote-debugging-port Chromium launch
 * and deterministic Playwright CDP/DOM fallback when `lighthouse` is not installed.
 */

import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";

function allocatePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function tryLoadLighthouse(searchRoots = []) {
  for (const root of searchRoots) {
    try {
      const req = createRequire(path.join(root, "package.json"));
      const mod = await import(req.resolve("lighthouse"));
      return mod.default ?? mod;
    } catch {}
  }
  try {
    const mod = await import("lighthouse");
    return mod.default ?? mod;
  } catch {
    return null;
  }
}

async function runRealLighthouse(lighthouseFn, url, chromium) {
  const port = await allocatePort();
  const lhBrowser = await chromium.launch({
    headless: true,
    args: [
      `--remote-debugging-port=${port}`,
      "--no-sandbox",
      "--disable-dev-shm-usage",
    ],
  });
  try {
    const res = await lighthouseFn(url, {
      port,
      output: "json",
      logLevel: "error",
      onlyCategories: ["performance", "accessibility", "best-practices", "seo"],
    });
    const cats = res?.lhr?.categories || {};
    const score = (id) => Math.round((cats[id]?.score ?? 0) * 100);
    return {
      mode: "lighthouse",
      performance: score("performance"),
      accessibility: score("accessibility"),
      best_practices: score("best-practices"),
      seo: score("seo"),
      metrics: {
        fcpMs: Math.round(res?.lhr?.audits?.["first-contentful-paint"]?.numericValue ?? 0),
        lcpMs: Math.round(res?.lhr?.audits?.["largest-contentful-paint"]?.numericValue ?? 0),
        cls: Number((res?.lhr?.audits?.["cumulative-layout-shift"]?.numericValue ?? 0).toFixed(4)),
      },
    };
  } finally {
    await lhBrowser.close();
  }
}

function scorePerformance(metrics) {
  let score = 100;
  if (metrics.fcpMs > 1800) score -= 15;
  if (metrics.domContentLoadedMs > 2500) score -= 15;
  if (metrics.loadEventMs > 4000) score -= 15;
  return Math.max(0, score);
}

function scoreChecks(checks) {
  const total = checks.length || 1;
  return Math.round((checks.filter(Boolean).length / total) * 100);
}

export async function runHomepageLighthouse(
  page,
  url,
  { mode = "auto", searchRoots = [], chromium = null, consoleErrors = [], pageErrors = [] } = {},
) {
  if (mode === "skip") {
    return { mode: "skipped", performance: null, accessibility: null, best_practices: null, seo: null, metrics: {} };
  }

  const lighthouseFn = await tryLoadLighthouse(searchRoots);
  if (lighthouseFn && chromium) {
    try {
      return await runRealLighthouse(lighthouseFn, url, chromium);
    } catch (err) {
      if (mode === "required") throw err;
      console.warn(`Lighthouse fallback to playwright-cdp-audit: ${err?.message || err}`);
    }
  } else if (mode === "required") {
    throw new Error("Lighthouse mode=required but 'lighthouse' package or Chromium launcher is unavailable.");
  }

  const audit = await page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0];
    const paint = performance.getEntriesByType("paint").find((p) => p.name === "first-contentful-paint");
    const htmlEl = document.documentElement;
    const images = [...document.querySelectorAll("img")];
    const buttons = [...document.querySelectorAll("button")];
    const metaDesc = document.querySelector('meta[name="description"]')?.getAttribute("content") || "";
    const metaRobots = document.querySelector('meta[name="robots"]')?.getAttribute("content") || "";
    const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute("href") || "";
    const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute("content") || "";
    return {
      metrics: {
        ttfbMs: Math.round(nav ? nav.responseStart - nav.requestStart : 0),
        domContentLoadedMs: Math.round(nav ? nav.domContentLoadedEventEnd : 0),
        loadEventMs: Math.round(nav ? nav.loadEventEnd : 0),
        fcpMs: Math.round(paint ? paint.startTime : 0),
      },
      a11y: [
        Boolean(htmlEl.getAttribute("lang")),
        Boolean(document.title.trim()),
        Boolean(document.querySelector("main")),
        Boolean(document.querySelector("h1")),
        images.every((img) => img.hasAttribute("alt")),
        buttons.every((btn) => Boolean((btn.textContent || btn.getAttribute("aria-label") || "").trim())),
      ],
      seo: [
        Boolean(document.title.trim()),
        Boolean(metaDesc.trim()),
        !metaRobots.toLowerCase().includes("noindex"),
        Boolean(canonical.trim()),
        Boolean(ogTitle.trim()),
        document.querySelectorAll("a[href]").length > 0,
      ],
      hasDoctype: Boolean(document.doctype),
    };
  });

  const bestPracticesChecks = [audit.hasDoctype, consoleErrors.length === 0, pageErrors.length === 0];
  return {
    mode: "playwright-cdp-audit",
    performance: scorePerformance(audit.metrics),
    accessibility: scoreChecks(audit.a11y),
    best_practices: scoreChecks(bestPracticesChecks),
    seo: scoreChecks(audit.seo),
    metrics: audit.metrics,
  };
}
