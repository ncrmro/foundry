import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  AUTH_FILE,
  BOOTSTRAP_TIMINGS_FILE,
  INIT_TIMINGS_FILE,
  LOCAL_DIR,
  REPO_ROOT,
  getInitMode,
  loadDevAuthEnv,
  type InitMode,
} from "./runtime.js";

export interface InitTimings {
  mode: InitMode;
  recordedAt: string;
  totalMs: number;
  phases: Record<string, number>;
  bootstrap?: Record<string, unknown>;
}

function runCmd(
  cmd: string,
  args: string[],
  envExtra: Record<string, string> = {},
  allowExitCodes: number[] = [0]
): { status: number; stdout: string; durationMs: number } {
  const start = Date.now();
  try {
    const stdout = execFileSync(cmd, args, {
      cwd: REPO_ROOT,
      env: { ...process.env, ...envExtra },
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, durationMs: Date.now() - start };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    const status = e.status ?? 1;
    if (allowExitCodes.includes(status)) {
      return { status, stdout: e.stdout ?? "", durationMs: Date.now() - start };
    }
    throw new Error(
      `Command failed (${status}): ${cmd} ${args.join(" ")}\n${e.stderr ?? ""}\n${e.stdout ?? ""}`
    );
  }
}

async function apiRequest(
  baseUrl: string,
  token: string,
  method: string,
  apiPath: string,
  body?: unknown
): Promise<Response> {
  return fetch(`${baseUrl.replace(/\/$/, "")}/api/v1${apiPath}`, {
    method,
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function waitForForgejo(baseUrl: string): Promise<number> {
  const start = Date.now();
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${baseUrl.replace(/\/$/, "")}/api/v1/version`);
      if (r.ok) return Date.now() - start;
    } catch {
      // retry
    }
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error(`Forgejo did not respond at ${baseUrl}/api/v1/version`);
}

/**
 * Playwright-driven environment orchestrator supporting 3 modes via E2E_INIT_MODE:
 *  - warm (default): preflight audit against the running stack
 *  - reset-repos: delete & re-reconcile declarative repos (pass 1 create + pass 2 idempotency)
 *  - fresh: full cold-start (`docker compose down -v` + bootstrap.sh + idempotency + drift test)
 */
export default async function globalSetup(): Promise<void> {
  const mode = getInitMode();
  const overallStart = Date.now();
  const phases: Record<string, number> = {};
  const composeFile = path.join(REPO_ROOT, "deploy/compose/compose.yaml");
  const bootstrapScript = path.join(REPO_ROOT, "deploy/compose/bootstrap.sh");
  const reconcileScript = path.join(REPO_ROOT, "scripts/reconcile-repos.py");
  const reposSpec = path.join(REPO_ROOT, "config/repos.json");

  fs.mkdirSync(LOCAL_DIR, { recursive: true });

  if (mode === "fresh") {
    const down = runCmd("docker", ["compose", "-f", composeFile, "down", "-v"], {
      AUTO_LOGIN_HEADER_SECRET: "teardown",
    });
    phases.composeDownMs = down.durationMs;
    if (fs.existsSync(AUTH_FILE)) fs.rmSync(AUTH_FILE);
    if (fs.existsSync(BOOTSTRAP_TIMINGS_FILE)) fs.rmSync(BOOTSTRAP_TIMINGS_FILE);

    const boot = runCmd("bash", [bootstrapScript]);
    phases.bootstrapMs = boot.durationMs;

    const auth = loadDevAuthEnv();
    // Pass 2: verify idempotency (drift=0)
    const pass2 = runCmd(
      "python3",
      [reconcileScript, "--spec", reposSpec, "--mode", "reconcile", "--json"],
      { FORGEJO_URL: auth.FORGEJO_URL, FORGEJO_TOKEN: auth.FORGEJO_TOKEN }
    );
    phases.reconcileIdempotencyMs = pass2.durationMs;
    const pass2Json = JSON.parse(pass2.stdout) as { drift_count: number };
    if (pass2Json.drift_count !== 0) {
      throw new Error(`Expected drift_count=0 on second reconcile pass, got ${pass2Json.drift_count}`);
    }

    // Live drift-detection & remediation check on wiki branch protection
    const driftStart = Date.now();
    const patchRes = await apiRequest(
      auth.FORGEJO_URL,
      auth.FORGEJO_TOKEN,
      "PATCH",
      `/repos/${auth.FORGEJO_ADMIN_USER}/wiki/branch_protections/main`,
      { required_approvals: 0 }
    );
    if (!patchRes.ok) {
      throw new Error(`Failed to inject drift for fresh-init verification: ${patchRes.status}`);
    }
    const auditDrift = runCmd(
      "python3",
      [reconcileScript, "--spec", reposSpec, "--mode", "audit"],
      { FORGEJO_URL: auth.FORGEJO_URL, FORGEJO_TOKEN: auth.FORGEJO_TOKEN },
      [2]
    );
    if (auditDrift.status !== 2) {
      throw new Error(`Expected --mode audit to exit 2 on injected drift, got ${auditDrift.status}`);
    }
    runCmd(
      "python3",
      [reconcileScript, "--spec", reposSpec, "--mode", "reconcile"],
      { FORGEJO_URL: auth.FORGEJO_URL, FORGEJO_TOKEN: auth.FORGEJO_TOKEN }
    );
    runCmd(
      "python3",
      [reconcileScript, "--spec", reposSpec, "--mode", "audit"],
      { FORGEJO_URL: auth.FORGEJO_URL, FORGEJO_TOKEN: auth.FORGEJO_TOKEN }
    );
    phases.driftVerificationMs = Date.now() - driftStart;
  } else if (mode === "reset-repos") {
    const auth = loadDevAuthEnv();
    phases.forgejoCheckMs = await waitForForgejo(auth.FORGEJO_URL);

    const spec = JSON.parse(fs.readFileSync(reposSpec, "utf-8")) as {
      repositories: Array<{ owner: string; name: string }>;
    };
    const delStart = Date.now();
    for (const r of spec.repositories) {
      const res = await apiRequest(
        auth.FORGEJO_URL,
        auth.FORGEJO_TOKEN,
        "DELETE",
        `/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.name)}`
      );
      if (!res.ok && res.status !== 404) {
        throw new Error(`Failed to delete ${r.owner}/${r.name}: ${res.status}`);
      }
    }
    phases.repoDeleteMs = Date.now() - delStart;

    const pass1 = runCmd(
      "python3",
      [reconcileScript, "--spec", reposSpec, "--mode", "reconcile"],
      { FORGEJO_URL: auth.FORGEJO_URL, FORGEJO_TOKEN: auth.FORGEJO_TOKEN }
    );
    phases.reconcileCreateMs = pass1.durationMs;

    const pass2 = runCmd(
      "python3",
      [reconcileScript, "--spec", reposSpec, "--mode", "audit"],
      { FORGEJO_URL: auth.FORGEJO_URL, FORGEJO_TOKEN: auth.FORGEJO_TOKEN }
    );
    phases.reconcileAuditMs = pass2.durationMs;
  } else {
    // warm mode: fast preflight audit (auto-reconciles if drifted)
    const auth = loadDevAuthEnv();
    phases.forgejoCheckMs = await waitForForgejo(auth.FORGEJO_URL);
    if (auth.FORGEJO_TOKEN) {
      const audit = runCmd(
        "python3",
        [reconcileScript, "--spec", reposSpec, "--mode", "audit"],
        { FORGEJO_URL: auth.FORGEJO_URL, FORGEJO_TOKEN: auth.FORGEJO_TOKEN },
        [0, 2]
      );
      phases.preflightAuditMs = audit.durationMs;
      if (audit.status === 2) {
        const fix = runCmd(
          "python3",
          [reconcileScript, "--spec", reposSpec, "--mode", "reconcile"],
          { FORGEJO_URL: auth.FORGEJO_URL, FORGEJO_TOKEN: auth.FORGEJO_TOKEN }
        );
        phases.preflightReconcileMs = fix.durationMs;
      }
    }
  }

  let bootstrap: Record<string, unknown> | undefined;
  if (mode === "fresh" && fs.existsSync(BOOTSTRAP_TIMINGS_FILE)) {
    bootstrap = JSON.parse(fs.readFileSync(BOOTSTRAP_TIMINGS_FILE, "utf-8")) as Record<
      string,
      unknown
    >;
  }

  const timings: InitTimings = {
    mode,
    recordedAt: new Date().toISOString(),
    totalMs: Date.now() - overallStart,
    phases,
    ...(bootstrap ? { bootstrap } : {}),
  };
  fs.writeFileSync(INIT_TIMINGS_FILE, JSON.stringify(timings, null, 2) + "\n", "utf-8");
}
