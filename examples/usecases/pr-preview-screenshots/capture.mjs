#!/usr/bin/env node
/**
 * Minimal copy-pasteable Playwright capture script for PR preview visual evidence.
 * Usage:
 *   PREVIEW_URL="https://pages.example.com/example-org/docs/pr/42/index.html" \
 *   OUT_DIR="dist-screenshots" \
 *   node capture.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const previewUrl = process.env.PREVIEW_URL;
const outDir = process.env.OUT_DIR ?? "dist-screenshots";
if (!previewUrl) {
  console.error("ERROR: PREVIEW_URL is required");
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch();
try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });

  const resp = await page.goto(previewUrl, { waitUntil: "networkidle" });
  if (!resp || resp.status() >= 400) {
    throw new Error(`Preview returned HTTP ${resp?.status() ?? "none"} for ${previewUrl}`);
  }
  await page.screenshot({ path: path.join(outDir, "home.png"), fullPage: true });
  if (errors.length > 0) {
    throw new Error(`Console/page errors on ${previewUrl}:\n${errors.join("\n")}`);
  }
} finally {
  await browser.close();
}
