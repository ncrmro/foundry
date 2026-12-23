#!/usr/bin/env node
/**
 * Captures clean, reproducible Forgejo homescreen screenshots for README.md
 * from the running local Docker Compose stack (http://127.0.0.1:3000).
 *
 * Usage:
 *   node scripts/capture-readme-screenshots.mjs
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureUser } from "./provision-user.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("../e2e/node_modules/@playwright/test");

function resolveChromium() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  for (const bin of ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome"]) {
    try {
      const found = execFileSync("which", [bin], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (found) return found;
    } catch {
      // try next
    }
  }
  return undefined;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AUTH_ENV_PATH = path.join(REPO_ROOT, ".local", "dev-auth.env");
const OUT_DIR = path.join(REPO_ROOT, "docs", "assets", "readme");

function parseEnvFile(filePath) {
  const vars = {};
  if (!fs.existsSync(filePath)) return vars;
  for (const line of fs.readFileSync(filePath, "utf-8").split(/\r?\n/)) {
    const m = line.match(/^(?:export\s+)?([A-Z0-9_]+)=(.*)$/);
    if (!m) continue;
    vars[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
  return vars;
}

async function main() {
  const env = parseEnvFile(AUTH_ENV_PATH);
  const baseUrl = (env.FORGEJO_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
  const adminToken = env.FORGEJO_TOKEN || "";
  if (!adminToken) {
    throw new Error(`FORGEJO_TOKEN missing in ${AUTH_ENV_PATH} (run ./compose/bootstrap.mjs first)`);
  }

  const demoSuffix = Date.now().toString(36).slice(-4);
  const demoUser = await ensureUser({
    baseUrl,
    adminToken,
    username: `foundry-demo-${demoSuffix}`,
    email: `foundry-demo-${demoSuffix}@foundry.localhost`,
    repos: ["foundry-admin/wiki", "foundry-admin/research"],
    permission: "write",
  });

  fs.mkdirSync(OUT_DIR, { recursive: true });

  const executablePath = resolveChromium();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();

    // 1. Public Forgejo landing / homescreen (signed out)
    await page.goto(`${baseUrl}/`, { waitUntil: "networkidle" });
    await page.screenshot({
      path: path.join(OUT_DIR, "forgejo-home-public.png"),
      fullPage: false,
    });

    // 2. Sign in and capture the authenticated Forgejo dashboard homescreen
    await page.goto(`${baseUrl}/user/login`, { waitUntil: "domcontentloaded" });
    await page.locator('input[name="user_name"]').fill(demoUser.username);
    await page.locator('input[name="password"]').fill(demoUser.password);
    await Promise.all([
      page.waitForURL((url) => !url.pathname.startsWith("/user/login"), { timeout: 15000 }),
      page.getByRole("button", { name: /sign in/i }).click(),
    ]);
    await page.waitForLoadState("load");
    await page.waitForTimeout(500);
    await page.screenshot({
      path: path.join(OUT_DIR, "forgejo-home.png"),
      fullPage: false,
    });

    // 3. Capture the Forgejo "New Issue" UI (Deep Research form)
    await page.goto(`${baseUrl}/foundry-admin/research/issues/new`, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("load");
    await page.waitForTimeout(400);
    // If Forgejo shows the issue template chooser, open the first template or blank form
    const templateBtn = page.locator('a[href*="issues/new?template="]').first();
    if ((await templateBtn.count()) > 0) {
      await templateBtn.click();
      await page.waitForLoadState("load");
      await page.waitForTimeout(400);
    }
    const titleInput = page.locator('input[name="title"]');
    if ((await titleInput.count()) > 0) {
      await titleInput.fill("[Deep Research] Compare 9B local models vs hosted tiers on MCP issue templates");
    }
    const bodyTextarea = page.locator('textarea[name="content"]').first();
    if ((await bodyTextarea.count()) > 0) {
      await bodyTextarea.fill(
        [
          "### Question",
          "Do warm 9B local models achieve >=95% first-try JSON-Schema issue accuracy compared to hosted tiers?",
          "",
          "### Scope",
          "Compare model-a, model-b, and model-c on Foundry local Forgejo with and without the Foundry skill.",
          "",
          "### Priority",
          "high",
        ].join("\n")
      );
    }
    await page.screenshot({
      path: path.join(OUT_DIR, "forgejo-issue-create-ui.png"),
      fullPage: false,
    });

    // 4. Submit the issue and capture the resulting durable Forgejo issue thread
    const createBtn = page.getByRole("button", { name: /create issue/i });
    if ((await createBtn.count()) > 0) {
      await Promise.all([
        page.waitForURL(/\/foundry-admin\/research\/issues\/\d+/, { timeout: 15000 }),
        createBtn.click(),
      ]);
      await page.waitForLoadState("load");
      await page.waitForTimeout(400);
      await page.screenshot({
        path: path.join(OUT_DIR, "forgejo-issue-created.png"),
        fullPage: false,
      });
    }

    console.log(`Captured screenshots in ${OUT_DIR}:`);
    console.log("  - forgejo-home.png");
    console.log("  - forgejo-home-public.png");
    console.log("  - forgejo-issue-create-ui.png");
    console.log("  - forgejo-issue-created.png");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
