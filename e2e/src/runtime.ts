import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const E2E_ROOT = path.resolve(__dirname, "..");
export const REPO_ROOT = path.resolve(E2E_ROOT, "..");
export const LOCAL_DIR = path.join(REPO_ROOT, ".local");
export const AUTH_FILE = path.join(LOCAL_DIR, "dev-auth.env");
export const BOOTSTRAP_TIMINGS_FILE = path.join(LOCAL_DIR, "bootstrap-timings.json");
export const INIT_TIMINGS_FILE = path.join(LOCAL_DIR, "init-timings.json");

export type InitMode = "warm" | "reset-repos" | "fresh";
export type RunProfile = "fast" | "evidence" | "diagnostic";

export function getInitMode(): InitMode {
  const raw = (process.env.E2E_INIT_MODE ?? "warm").toLowerCase();
  if (raw === "fresh" || raw === "reset-repos" || raw === "warm") {
    return raw;
  }
  throw new Error(`Unsupported E2E_INIT_MODE="${raw}". Expected warm | reset-repos | fresh.`);
}

export function isDiagnosticEnabled(): boolean {
  return process.env.E2E_DIAGNOSTIC === "1" || process.env.E2E_DIAGNOSTIC === "true";
}

export function isEvidenceEnabled(): boolean {
  return (
    isDiagnosticEnabled() ||
    process.env.E2E_EVIDENCE === "1" ||
    process.env.E2E_EVIDENCE === "true"
  );
}

export function getRunProfile(): RunProfile {
  if (isDiagnosticEnabled()) return "diagnostic";
  if (isEvidenceEnabled()) return "evidence";
  return "fast";
}

export function getEvidenceRoot(): string {
  if (process.env.E2E_EVIDENCE_DIR) {
    return path.resolve(process.env.E2E_EVIDENCE_DIR);
  }
  const releaseId = process.env.E2E_RELEASE_ID ?? "latest";
  return path.join(E2E_ROOT, "evidence", releaseId);
}

export function getMetricsLogPath(): string {
  return path.join(E2E_ROOT, "evidence", "metrics.jsonl");
}

export function resolveChromiumExecutable(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  if (fs.existsSync("/etc/NIXOS")) {
    for (const bin of [
      "chromium",
      "chromium-browser",
      "google-chrome-stable",
      "google-chrome",
    ]) {
      try {
        const resolved = execFileSync("which", [bin], {
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (resolved && fs.existsSync(resolved)) {
          return resolved;
        }
      } catch {
        // try next candidate
      }
    }
  }
  return undefined;
}

export interface DevAuthEnv {
  FORGEJO_URL: string;
  FORGEJO_AUTOLOGIN_URL: string;
  FORGEJO_ADMIN_USER: string;
  AUTO_LOGIN_HEADER_SECRET: string;
  FORGEJO_TOKEN: string;
}

export function loadDevAuthEnv(): DevAuthEnv {
  const parsed: Record<string, string> = {};
  if (fs.existsSync(AUTH_FILE)) {
    const content = fs.readFileSync(AUTH_FILE, "utf-8");
    for (const line of content.split(/\r?\n/)) {
      const m = line.match(/^export\s+([A-Z0-9_]+)="(.*)"$/);
      if (m) {
        parsed[m[1]] = m[2];
      }
    }
  }
  return {
    FORGEJO_URL: process.env.FORGEJO_URL ?? parsed.FORGEJO_URL ?? "http://127.0.0.1:3000",
    FORGEJO_AUTOLOGIN_URL:
      process.env.FORGEJO_AUTOLOGIN_URL ??
      parsed.FORGEJO_AUTOLOGIN_URL ??
      "http://127.0.0.1:3001",
    FORGEJO_ADMIN_USER:
      process.env.FORGEJO_ADMIN_USER ?? parsed.FORGEJO_ADMIN_USER ?? "foundry-admin",
    AUTO_LOGIN_HEADER_SECRET:
      process.env.AUTO_LOGIN_HEADER_SECRET ?? parsed.AUTO_LOGIN_HEADER_SECRET ?? "",
    FORGEJO_TOKEN: process.env.FORGEJO_TOKEN ?? parsed.FORGEJO_TOKEN ?? "",
  };
}
