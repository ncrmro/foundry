import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const E2E_ROOT = path.resolve(__dirname, "..");
export const REPO_ROOT = path.resolve(E2E_ROOT, "..");

export const evidenceEnabled =
  process.env.E2E_EVIDENCE === "1" || process.env.E2E_LIGHTHOUSE === "1";
export const lighthouseEnabled = process.env.E2E_LIGHTHOUSE === "1";

export function getEvidenceRoot(): string {
  return process.env.E2E_EVIDENCE_DIR
    ? path.resolve(process.env.E2E_EVIDENCE_DIR)
    : path.join(E2E_ROOT, "evidence", process.env.E2E_RELEASE_ID ?? "latest");
}

export function loadAuthEnv(): {
  url: string;
  sshPort: string;
  user: string;
  password: string;
  token: string;
  botToken: string;
  reviewerToken: string;
} {
  const parsed: Record<string, string> = {};
  const authFile = path.join(REPO_ROOT, ".local", "dev-auth.env");
  if (fs.existsSync(authFile)) {
    for (const line of fs.readFileSync(authFile, "utf-8").split(/\r?\n/)) {
      const m = line.match(/^export\s+([A-Z0-9_]+)="(.*)"$/);
      if (m) parsed[m[1]] = m[2];
    }
  }
  return {
    url: process.env.FORGEJO_URL ?? parsed.FORGEJO_URL ?? "http://127.0.0.1:3000",
    sshPort: process.env.FORGEJO_SSH_PORT ?? parsed.FORGEJO_SSH_PORT ?? "2222",
    user: process.env.FORGEJO_ADMIN_USER ?? parsed.FORGEJO_ADMIN_USER ?? "foundry-admin",
    password: process.env.FORGEJO_ADMIN_PASSWORD ?? parsed.FORGEJO_ADMIN_PASSWORD ?? "",
    token: process.env.FORGEJO_TOKEN ?? parsed.FORGEJO_TOKEN ?? "",
    botToken: process.env.FORGEJO_BOT_TOKEN ?? parsed.FORGEJO_BOT_TOKEN ?? "",
    reviewerToken: process.env.FORGEJO_REVIEWER_TOKEN ?? parsed.FORGEJO_REVIEWER_TOKEN ?? "",
  };
}

export interface RepoSpec {
  owner: string;
  name: string;
  description: string;
  default_branch: string;
  files: Record<string, string>;
  branch_protection: { branch_name: string; required_approvals: number };
  branch_protections?: Array<{ rule_name?: string; branch_name?: string; required_approvals: number }>;
  tag_protections?: Array<{
    name_pattern: string;
    whitelist_usernames?: string[];
    whitelist_teams?: string[];
  }>;
}

export function loadRepoSpec(name: string): RepoSpec {
  const doc = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "config", "repos.json"), "utf-8")
  ) as { defaults?: Partial<RepoSpec>; repositories: Array<Partial<RepoSpec>> };
  const raw = doc.repositories.find((r) => r.name === name);
  if (!raw) throw new Error(`Repository "${name}" not found in config/repos.json`);
  const defaults = doc.defaults ?? {};
  return {
    ...defaults,
    ...raw,
    branch_protection: {
      ...(defaults.branch_protection ?? { branch_name: "main", required_approvals: 1 }),
      ...(raw.branch_protection ?? {}),
    },
  } as RepoSpec;
}

export function resolveChromiumExecutable(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  if (fs.existsSync("/etc/NIXOS")) {
    for (const bin of ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome"]) {
      try {
        const resolved = execFileSync("which", [bin], {
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (resolved && fs.existsSync(resolved)) return resolved;
      } catch {
        // try next
      }
    }
  }
  return undefined;
}
