import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestInfo } from "@playwright/test";
import lighthouse from "lighthouse";
import { lighthouseEnabled, resolveChromiumExecutable } from "./env.js";

async function freePort(): Promise<number> {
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

async function waitForDevTools(port: number): Promise<void> {
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Chromium debugging port ${port} did not open`);
}

/**
 * Opt-in Lighthouse audit (`E2E_LIGHTHOUSE=1`) attached directly to Playwright's
 * native evidence bundle via `testInfo.attach()`.
 */
export async function attachLighthouseAudit(
  url: string,
  slug: string,
  testInfo: TestInfo
): Promise<void> {
  if (!lighthouseEnabled) return;

  await test.step(
    "lighthouse.audit",
    async () => {
      const port = await freePort();
      const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `foundry-lh-${slug}-`));
      const chrome = spawn(
        resolveChromiumExecutable() ?? "google-chrome-stable",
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
        const res = await lighthouse(url, {
          port,
          output: ["json", "html"],
          logLevel: "error",
          onlyCategories: ["performance", "accessibility", "best-practices", "seo"],
          formFactor: "desktop",
          screenEmulation: { mobile: false, width: 1440, height: 900, deviceScaleFactor: 1, disabled: false },
        });
        if (!res) throw new Error(`Lighthouse returned empty result for ${url}`);

        const [jsonStr, htmlStr] = Array.isArray(res.report) ? res.report : [res.report, ""];
        const lhr = res.lhr;
        const score = (c: string) => Math.round(((lhr.categories[c]?.score ?? 0) as number) * 100);
        const summary = {
          url,
          performance: score("performance"),
          accessibility: score("accessibility"),
          bestPractices: score("best-practices"),
          seo: score("seo"),
          fcpMs: Math.round(lhr.audits["first-contentful-paint"]?.numericValue ?? 0),
          lcpMs: Math.round(lhr.audits["largest-contentful-paint"]?.numericValue ?? 0),
          tbtMs: Math.round(lhr.audits["total-blocking-time"]?.numericValue ?? 0),
          cls: Math.round((lhr.audits["cumulative-layout-shift"]?.numericValue ?? 0) * 1000) / 1000,
        };

        await testInfo.attach(`lighthouse-${slug}-summary.json`, {
          body: Buffer.from(JSON.stringify(summary, null, 2) + "\n"),
          contentType: "application/json",
        });
        await testInfo.attach(`lighthouse-${slug}.json`, {
          body: Buffer.from(jsonStr),
          contentType: "application/json",
        });
        if (htmlStr) {
          await testInfo.attach(`lighthouse-${slug}.html`, {
            body: Buffer.from(htmlStr),
            contentType: "text/html",
          });
        }
      } finally {
        const exited = new Promise<void>((r) => {
          if (chrome.exitCode !== null) return r();
          chrome.once("exit", () => r());
          setTimeout(r, 2000);
        });
        chrome.kill("SIGTERM");
        await exited;
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
    { box: true }
  );
}
