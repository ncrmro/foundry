import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import lighthouse from "lighthouse";
import { resolveChromiumExecutable } from "./runtime.js";

export interface CdpMemorySnapshot {
  label: string;
  jsHeapUsedMB: number;
  jsHeapTotalMB: number;
  domNodes: number;
  documents: number;
  layoutDurationMs: number;
  scriptDurationMs: number;
  recalcStyleDurationMs: number;
}

export interface LighthouseSummary {
  url: string;
  performance: number;
  accessibility: number;
  bestPractices: number;
  seo: number;
  fcpMs: number;
  lcpMs: number;
  tbtMs: number;
  cls: number;
  jsonReport: string;
  htmlReport: string;
}

export async function collectCdpMemorySnapshot(
  page: Page,
  label: string
): Promise<CdpMemorySnapshot> {
  const client = await page.context().newCDPSession(page);
  try {
    await client.send("Performance.enable");
    const { metrics } = await client.send("Performance.getMetrics");
    const byName = new Map(metrics.map((m) => [m.name, m.value]));
    const round2 = (n: number) => Math.round(n * 100) / 100;
    return {
      label,
      jsHeapUsedMB: round2((byName.get("JSHeapUsedSize") ?? 0) / (1024 * 1024)),
      jsHeapTotalMB: round2((byName.get("JSHeapTotalSize") ?? 0) / (1024 * 1024)),
      domNodes: Math.round(byName.get("Nodes") ?? 0),
      documents: Math.round(byName.get("Documents") ?? 0),
      layoutDurationMs: round2((byName.get("LayoutDuration") ?? 0) * 1000),
      scriptDurationMs: round2((byName.get("ScriptDuration") ?? 0) * 1000),
      recalcStyleDurationMs: round2((byName.get("RecalcStyleDuration") ?? 0) * 1000),
    };
  } finally {
    await client.detach();
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Failed to allocate free port")));
      }
    });
  });
}

async function waitForDevTools(port: number): Promise<void> {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Chromium remote debugging port ${port} did not open in time`);
}

export async function runLighthouseAudit(
  url: string,
  slug: string,
  rootDir: string
): Promise<LighthouseSummary> {
  const lhDir = path.join(rootDir, "lighthouse");
  fs.mkdirSync(lhDir, { recursive: true });

  const port = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `foundry-lh-${slug}-`));
  const chromeBin = resolveChromiumExecutable() ?? "google-chrome-stable";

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

  try {
    await waitForDevTools(port);
    const runnerResult = await lighthouse(url, {
      port,
      output: ["json", "html"],
      logLevel: "error",
      onlyCategories: ["performance", "accessibility", "best-practices", "seo"],
      formFactor: "desktop",
      screenEmulation: {
        mobile: false,
        width: 1440,
        height: 900,
        deviceScaleFactor: 1,
        disabled: false,
      },
    });

    if (!runnerResult) {
      throw new Error(`Lighthouse returned empty result for ${url}`);
    }

    const [jsonStr, htmlStr] = Array.isArray(runnerResult.report)
      ? runnerResult.report
      : [runnerResult.report, ""];

    const jsonPath = path.join(lhDir, `${slug}.json`);
    const htmlPath = path.join(lhDir, `${slug}.html`);
    fs.writeFileSync(jsonPath, jsonStr, "utf-8");
    if (htmlStr) fs.writeFileSync(htmlPath, htmlStr, "utf-8");

    const lhr = runnerResult.lhr;
    const score = (cat: string) =>
      Math.round(((lhr.categories[cat]?.score ?? 0) as number) * 100);
    const auditMs = (id: string) =>
      Math.round((lhr.audits[id]?.numericValue ?? 0) * 100) / 100;

    return {
      url,
      performance: score("performance"),
      accessibility: score("accessibility"),
      bestPractices: score("best-practices"),
      seo: score("seo"),
      fcpMs: auditMs("first-contentful-paint"),
      lcpMs: auditMs("largest-contentful-paint"),
      tbtMs: auditMs("total-blocking-time"),
      cls: Math.round((lhr.audits["cumulative-layout-shift"]?.numericValue ?? 0) * 1000) / 1000,
      jsonReport: path.relative(rootDir, jsonPath),
      htmlReport: path.relative(rootDir, htmlPath),
    };
  } finally {
    const exited = new Promise<void>((resolve) => {
      if (chrome.exitCode !== null) return resolve();
      chrome.once("exit", () => resolve());
      setTimeout(resolve, 2000);
    });
    chrome.kill("SIGTERM");
    await exited;
    fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
