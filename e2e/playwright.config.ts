import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import {
  evidenceEnabled,
  getEvidenceRoot,
  loadAuthEnv,
  resolveChromiumExecutable,
} from "./src/env.js";
import { resolveEvalModels } from "./src/eval-models.js";

const auth = loadAuthEnv();
const executablePath = resolveChromiumExecutable();
const evidenceRoot = getEvidenceRoot();
const evalModels = resolveEvalModels();

export default defineConfig({
  testDir: "./tests",
  outputDir: path.join(evidenceRoot, "artifacts"),
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: 90_000,
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: path.join(evidenceRoot, "report") }],
    ["json", { outputFile: path.join(evidenceRoot, "results.json") }],
  ],
  use: {
    baseURL: auth.url,
    viewport: { width: 1440, height: 900 },
    video: evidenceEnabled ? "on" : "off",
    trace: evidenceEnabled ? "on" : "on-first-retry",
    screenshot: evidenceEnabled ? "on" : "only-on-failure",
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
  projects: [
    {
      name: "chromium",
      testIgnore: [/.*\.release\.spec\.ts/, /.*\.eval\.spec\.ts/],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "release",
      testMatch: /.*\.release\.spec\.ts/,
      use: { ...devices["Desktop Chrome"] },
    },
    ...evalModels.map((evalModel) => ({
      name: `eval:${evalModel.slug}`,
      testMatch: /.*\.eval\.spec\.ts/,
      fullyParallel: false,
      timeout: 180_000,
      use: {
        ...devices["Desktop Chrome"],
        evalModel,
      },
    })),
  ],
});
