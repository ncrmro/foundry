import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import {
  getEvidenceRoot,
  isDiagnosticEnabled,
  isEvidenceEnabled,
  loadDevAuthEnv,
  resolveChromiumExecutable,
} from "./src/runtime.js";

const auth = loadDevAuthEnv();
const executablePath = resolveChromiumExecutable();
const diagnostic = isDiagnosticEnabled();
const evidence = isEvidenceEnabled();
const htmlReportDir = evidence
  ? path.join(getEvidenceRoot(), "report")
  : "playwright-report";

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: diagnostic ? 90_000 : 30_000,
  globalSetup: "./src/global-setup.ts",
  globalTeardown: "./src/evidence-teardown.ts",
  reporter: [
    ["list"],
    ["./src/metrics-reporter.ts"],
    ["html", { open: "never", outputFolder: htmlReportDir }],
  ],
  use: {
    baseURL: auth.FORGEJO_AUTOLOGIN_URL,
    viewport: { width: 1440, height: 900 },
    trace: evidence ? "off" : "on-first-retry",
    screenshot: "only-on-failure",
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
  projects: [
    {
      name: "setup",
      testMatch: /.*\.setup\.ts/,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "chromium",
      dependencies: ["setup"],
      testIgnore: /.*\.setup\.ts/,
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
