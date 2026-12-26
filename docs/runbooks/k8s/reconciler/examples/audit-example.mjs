#!/usr/bin/env node
/**
 * Minimal standalone read-only policy auditor demonstrating Foundry's exported
 * reconciler library surface (`loadSpecs`, `createClient`, `listWorkflowFiles`,
 * `probeServerSigningKeys`).
 *
 * Run this in a separate CronJob with a READ-ONLY Forgejo token so policy lint
 * stays completely isolated from the reconciler's write token and Flux rollouts.
 *
 * Checks demonstrated:
 *   1. `gobwas/glob` path protection check (flags `.forgejo/workflows/*` single-star
 *      trap and missing `.gitea/` / `.github/` / `CODEOWNERS` shadow paths).
 *   2. Scheduled-job (`schedule:` / cron) hygiene (requires `concurrency:` and optional
 *      `timeout-minutes:` to prevent runaway cron pileups).
 *   3. OIDC Cosign signing check (verifies `--tlog-upload=false` and `hashivault://`
 *      key URIs whenever a workflow invokes `cosign sign`).
 *   4. Read-only Forgejo instance public signing-key inventory (`/api/v1/signing-key.{gpg,ssh}`).
 */

import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  createClient,
  listWorkflowFiles,
  loadSpecs,
  probeServerSigningKeys,
} from "../files/reconcile-repos.mjs";

const REQUIRED_WORKFLOW_GLOBS = [
  ".forgejo/workflows/**",
  ".gitea/workflows/**",
  ".github/workflows/**",
];
const REQUIRED_CODEOWNERS_PATHS = [
  "CODEOWNERS",
  "docs/CODEOWNERS",
  ".gitea/CODEOWNERS",
  ".forgejo/CODEOWNERS",
];

function splitPatterns(raw) {
  return String(raw ?? "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Audit a fleet described by a layered spec directory or file using read-only GETs.
 */
export async function runReadOnlyAudit({ specPath, client }) {
  const loaded = loadSpecs(specPath);
  const signingKeys = await probeServerSigningKeys(client);
  const findings = [];

  for (const repoSpec of loaded.repositories) {
    const owner = repoSpec.owner;
    const name = repoSpec.name;
    const slug = `${owner}/${name}`;
    const auditCfg = repoSpec.audit ?? {};
    const rp = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

    const repo = await client.request("GET", rp, null, { allow404: true });
    if (!repo) {
      findings.push({ repo: slug, check: "repo_exists", severity: "error", message: "Repository not found" });
      continue;
    }
    if (repo.archived || repo.mirror || repo.empty) {
      continue;
    }

    const defaultBranch = repoSpec.settings?.default_branch ?? repo.default_branch ?? "main";

    // 1. `gobwas/glob` path protection check + signing-key readiness check
    const bps = await client.paginate(`${rp}/branch_protections`);
    const mainBp = bps.find((b) => b.rule_name === defaultBranch || b.branch_name === defaultBranch) ?? null;

    if (auditCfg.require_globstar_workflow_protection) {
      const patterns = splitPatterns(mainBp?.protected_file_patterns);
      for (const pat of patterns) {
        if (/\/workflows\/\*$/.test(pat)) {
          findings.push({
            repo: slug,
            check: "globstar_trap",
            severity: "error",
            message: `protected_file_patterns uses single-star "${pat}" (Forgejo gobwas/glob '*' does not cross '.'); use "**"`,
          });
        }
      }
      for (const required of [...REQUIRED_WORKFLOW_GLOBS, ...REQUIRED_CODEOWNERS_PATHS]) {
        if (!patterns.includes(required)) {
          findings.push({
            repo: slug,
            check: "protected_paths_incomplete",
            severity: "warning",
            message: `protected_file_patterns on "${defaultBranch}" missing "${required}"`,
          });
        }
      }
    }

    if ((auditCfg.require_server_signing_keys || mainBp?.require_signed_commits) && !signingKeys.configured) {
      findings.push({
        repo: slug,
        check: "server_signing_keys",
        severity: "warning",
        message: "require_signed_commits enabled/expected but Forgejo /api/v1/signing-key.{gpg,ssh} is unconfigured",
      });
    }

    // 2 & 3. Workflow-level scheduled-job hygiene and OIDC Cosign signing checks
    const wfFiles = await listWorkflowFiles(client, owner, name, defaultBranch);
    for (const wf of wfFiles) {
      const encodedRel = wf.path.split("/").map(encodeURIComponent).join("/");
      const fileObj = await client.request(
        "GET",
        `${rp}/contents/${encodedRel}?ref=${encodeURIComponent(defaultBranch)}`,
        null,
        { allow404: true }
      );
      if (!fileObj?.content) continue;
      const yamlText = Buffer.from(fileObj.content.replace(/\s+/g, ""), "base64").toString("utf-8");

      const isScheduled = /^\s*schedule\s*:/m.test(yamlText);
      if (isScheduled && auditCfg.require_cron_concurrency && !/^concurrency\s*:/m.test(yamlText)) {
        findings.push({
          repo: slug,
          check: "cron_concurrency",
          severity: "warning",
          message: `Scheduled workflow ${wf.path} is missing a top-level concurrency: block`,
        });
      }
      if (isScheduled && auditCfg.require_cron_timeout && !/^\s*timeout-minutes\s*:/m.test(yamlText)) {
        findings.push({
          repo: slug,
          check: "cron_timeout",
          severity: "warning",
          message: `Scheduled workflow ${wf.path} is missing timeout-minutes:`,
        });
      }

      const usesCosignSign = /\bcosign\s+sign\b/.test(yamlText);
      if (usesCosignSign) {
        if (auditCfg.require_oidc_tlog_disabled && !/--tlog-upload=false\b/.test(yamlText)) {
          findings.push({
            repo: slug,
            check: "oidc_cosign_tlog",
            severity: "error",
            message: `Workflow ${wf.path} runs 'cosign sign' without '--tlog-upload=false'`,
          });
        }
        if (auditCfg.require_oidc_hashivault_key && !/hashivault:\/\//.test(yamlText)) {
          findings.push({
            repo: slug,
            check: "oidc_cosign_kms",
            severity: "warning",
            message: `Workflow ${wf.path} runs 'cosign sign' without a KMS 'hashivault://' key URI`,
          });
        }
      }
    }
  }

  return {
    reposAudited: loaded.repositories.length,
    signingKeys: {
      configured: signingKeys.configured,
      hasGpg: Boolean(signingKeys.gpg),
      hasSsh: Boolean(signingKeys.ssh),
    },
    findings,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      spec: { type: "string", default: process.env.REPOS_SPEC ?? "/spec" },
      url: { type: "string", default: process.env.FORGEJO_URL ?? "http://127.0.0.1:3000" },
      token: { type: "string", default: process.env.FORGEJO_READ_TOKEN ?? process.env.FORGEJO_TOKEN ?? "" },
    },
  });

  if (!values.token) {
    console.error("ERROR: FORGEJO_READ_TOKEN (or --token) is required.");
    process.exit(1);
  }

  const client = createClient({ baseUrl: values.url, token: values.token });
  const report = await runReadOnlyAudit({ specPath: values.spec, client });
  console.log(JSON.stringify(report, null, 2));
  const hasErrors = report.findings.some((f) => f.severity === "error");
  process.exit(hasErrors ? 2 : 0);
}

const isEntrypoint =
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
}
