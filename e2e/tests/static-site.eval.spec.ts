import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { getEvidenceRoot, lighthouseEnabled } from "../src/env.js";
import { buildValidatedAtif, callGatewayModel, type EvalCallResult } from "../src/eval-models.js";
import { expect, test } from "../src/fixtures.js";
import { attachLighthouseAudit } from "../src/lighthouse.js";

const PROMPT =
  "Return a single self-contained responsive HTML5 document (<!doctype html>...</html>) for a Foundry v0.1.0 hardware enclosure release page. Include a <main> landmark, an <h1> title mentioning Foundry v0.1.0, a download CTA link, and inline CSS with no external scripts or horizontal overflow at 390px mobile width.";

const ORACLE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Foundry v0.1.0 Release</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; line-height: 1.6; padding: 24px; }
    main { max-width: 720px; margin: 0 auto; background: #1e293b; border-radius: 12px; padding: 28px; }
    h1 { font-size: clamp(1.5rem, 4vw, 2.25rem); margin-bottom: 12px; }
    p { color: #cbd5e1; margin-bottom: 20px; }
    a.cta { display: inline-block; background: #38bdf8; color: #0f172a; font-weight: 600; padding: 10px 18px; border-radius: 8px; text-decoration: none; }
  </style>
</head>
<body>
  <main>
    <h1>Foundry v0.1.0 Enclosure Release</h1>
    <p>Deterministic hardware manifest, geometry verification, and SHA-256 release receipts built in Foundry.</p>
    <a class="cta" href="#assets">Download Release Assets</a>
  </main>
</body>
</html>`;

function extractHtml(raw: string): string {
  const match = raw.match(/<!doctype html>[\s\S]*<\/html>/i) ?? raw.match(/<html[\s\S]*<\/html>/i);
  return match ? match[0] : raw;
}

test.describe("B2: Static Website Authoring & Playwright Oracle", () => {
  test("builds responsive static release page with zero console errors and zero overflow", async ({
    page,
    evalModel,
  }, testInfo) => {
    let result: EvalCallResult;
    if (evalModel.kind === "oracle") {
      result = {
        model: evalModel.id,
        text: ORACLE_HTML,
        durationMs: 5,
        backoffCount: 0,
        backoffMs: 0,
        inputTokens: 48,
        outputTokens: 210,
        httpStatus: 200,
      };
    } else if (evalModel.kind === "nop") {
      result = {
        model: evalModel.id,
        text: "<div>broken empty stub</div>",
        durationMs: 2,
        backoffCount: 0,
        backoffMs: 0,
        inputTokens: 48,
        outputTokens: 6,
        httpStatus: 200,
      };
    } else {
      result = await callGatewayModel({
        model: evalModel,
        system: "Output only valid, self-contained HTML5 with inline CSS and no markdown fences.",
        prompt: PROMPT,
      });
    }

    const html = extractHtml(result.text);
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind static eval server");
    const url = `http://127.0.0.1:${addr.port}/`;

    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });
    page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));

    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(url, { waitUntil: "domcontentloaded" });

      const desktopChecks = await page.evaluate(() => ({
        hasMain: Boolean(document.querySelector("main")),
        h1Text: document.querySelector("h1")?.textContent?.trim() ?? "",
        hasLink: Boolean(document.querySelector("a[href]")),
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
      }));

      const screenshotsDir = path.join(getEvidenceRoot(), "screenshots");
      fs.mkdirSync(screenshotsDir, { recursive: true });
      const desktopShot = path.join(screenshotsDir, `eval-b2-static-site-${evalModel.slug}.png`);
      await page.screenshot({ path: desktopShot, fullPage: true });
      await testInfo.attach(`b2-desktop-${evalModel.slug}.png`, {
        path: desktopShot,
        contentType: "image/png",
      });

      await page.setViewportSize({ width: 390, height: 844 });
      const mobileOverflowX = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth
      );

      if (lighthouseEnabled && evalModel.kind !== "nop") {
        await attachLighthouseAudit(url, `eval-b2-${evalModel.slug}`, testInfo);
      }

      const failures: string[] = [];
      if (errors.length > 0) failures.push(...errors);
      if (!desktopChecks.hasMain) failures.push("missing <main> landmark");
      if (!/foundry/i.test(desktopChecks.h1Text)) failures.push("missing <h1> mentioning Foundry");
      if (!desktopChecks.hasLink) failures.push("missing CTA <a href>");
      if (desktopChecks.overflowX) failures.push("desktop horizontal overflow");
      if (mobileOverflowX) failures.push("mobile (390px) horizontal overflow");

      const passed = failures.length === 0;
      const atif = buildValidatedAtif({
        sessionId: `eval-b2-${evalModel.slug}-${Date.now()}`,
        benchmark: "B2-static-website",
        model: evalModel,
        prompt: PROMPT,
        result,
        passed,
        oracleNotes: passed ? "Desktop+mobile landmarks, CTA, 0 console errors, 0 overflow" : failures.join("; "),
      });
      await testInfo.attach("atif-v1.8.json", {
        body: JSON.stringify(atif, null, 2),
        contentType: "application/json",
      });

      if (evalModel.kind === "nop") {
        expect(passed, "nop arm must fail B2 oracle to prove discriminability").toBe(false);
      } else {
        expect(failures, `B2 oracle failures for ${evalModel.id}`).toEqual([]);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
