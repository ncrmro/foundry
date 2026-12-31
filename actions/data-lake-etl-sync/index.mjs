#!/usr/bin/env node
/**
 * Foundry Shared Data Lake ETL Sync Action (`actions/data-lake-etl-sync`).
 *
 * Triggers a scoped one-shot `batch/v1` Job from `CronJob/etl-<owner>` in the
 * `data-lake` namespace on Ocean Kubernetes using zero-secret Forgejo Actions
 * OIDC (`audience=kubernetes-ocean`).
 *
 * Security invariants (fail-closed):
 *  - Strict RFC-1123 owner/namespace validation and regex-checked source filter
 *  - Zero stored tokens (Forgejo OIDC token exchanged at runtime, temp 0600 kubeconfig)
 *  - Live `kubectl auth can-i` preflight verifies narrow Job dispatch rights and
 *    rejects Secrets / RBAC permissions
 *  - Restricted PodSecurity validation on rendered Job (no hostPaths, non-root,
 *    RuntimeDefault seccomp, readOnlyRootFilesystem, drop ALL, no SA token mount)
 *  - Strictly allowlisted count/status summary extracted from Job logs
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCliArgs } from "node:util";

const RFC1123_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const SOURCES_RE = /^[a-z0-9_]+(,[a-z0-9_]+)*$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const SITE_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i;

const SAFE_SUMMARY_KEYS = new Set([
  "owner",
  "status",
  "total_rows",
  "run_id",
  "facts_collected",
  "dims_observed",
  "facts_upserted",
  "dims_inserted",
  "dims_closed",
  "status_updated",
]);

function parseBool(val, fallback = false) {
  if (typeof val === "boolean") return val;
  const s = String(val ?? "").trim().toLowerCase();
  if (!s) return fallback;
  return s === "1" || s === "true" || s === "yes";
}

function parseBoundedInt(raw, fallback, min, max, name) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`Invalid ${name}: expected integer in [${min}, ${max}], got ${JSON.stringify(raw)}`);
  }
  return n;
}

export function validateOwner(raw) {
  const owner = String(raw || "").trim().toLowerCase();
  if (!owner || !RFC1123_RE.test(owner) || owner.length > 32) {
    throw new Error(`Invalid Data Lake owner ${JSON.stringify(raw)}: expected lowercase RFC-1123 slug`);
  }
  return owner;
}

export function validateNamespace(raw) {
  const ns = String(raw || "data-lake").trim().toLowerCase();
  if (!ns || !RFC1123_RE.test(ns)) {
    throw new Error(`Invalid Kubernetes namespace ${JSON.stringify(raw)}`);
  }
  return ns;
}

export function validateSources(raw) {
  const sources = String(raw || "site_audit")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .join(",");
  if (!sources || !SOURCES_RE.test(sources)) {
    throw new Error(`Invalid ETL sources filter ${JSON.stringify(raw)}: expected comma-separated [a-z0-9_]+`);
  }
  return sources;
}

export function validateReleaseSha(raw) {
  const sha = String(raw || "").trim();
  if (!sha) return "";
  if (!SHA_RE.test(sha)) {
    throw new Error(`Invalid release_sha ${JSON.stringify(raw)}: expected 7..40 hex chars`);
  }
  return sha.toLowerCase();
}

export function validateSite(raw) {
  const site = String(raw || "").trim().toLowerCase();
  if (!site) return "";
  if (!SITE_RE.test(site) || site.includes("..")) {
    throw new Error(`Invalid site hostname ${JSON.stringify(raw)}`);
  }
  return site;
}

export function validateAtifUrl(raw) {
  const u = String(raw || "").trim();
  if (!u) return "";
  const parsed = new URL(u);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Invalid site_audit_atif_url protocol: ${parsed.protocol}`);
  }
  return parsed.href;
}

export function sanitizeRfc1123(raw, maxLen = 63) {
  let clean = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  if (clean.length > maxLen) {
    clean = clean.slice(0, maxLen).replace(/-+$/g, "");
  }
  if (!clean || !RFC1123_RE.test(clean)) {
    throw new Error(`Unable to form valid RFC-1123 name from ${JSON.stringify(raw)}`);
  }
  return clean;
}

function setEnvOverrides(container, overrides) {
  const existing = Array.isArray(container.env) ? container.env : [];
  const seen = new Set();
  const next = existing.map((entry) => {
    if (entry && typeof entry.name === "string" && Object.hasOwn(overrides, entry.name)) {
      seen.add(entry.name);
      return { name: entry.name, value: overrides[entry.name] };
    }
    return entry;
  });
  for (const [k, v] of Object.entries(overrides)) {
    if (!seen.has(k)) next.push({ name: k, value: v });
  }
  container.env = next;
}

export function buildEtlJobFromCronJob(cronjob, opts) {
  const owner = validateOwner(opts.owner);
  const namespace = validateNamespace(opts.namespace || "data-lake");
  const sources = validateSources(opts.sources || "site_audit");
  const site = validateSite(opts.site || "");
  const releaseSha = validateReleaseSha(opts.releaseSha || "");
  const atifUrl = validateAtifUrl(opts.siteAuditAtifUrl || "");
  const force = parseBool(opts.siteAuditForce, true);

  const template = structuredClone(cronjob?.spec?.jobTemplate);
  if (!template?.spec?.template?.spec?.containers?.length) {
    throw new Error("CronJob is missing spec.jobTemplate.spec.template.spec.containers");
  }

  const jobSpec = template.spec;
  const containers = jobSpec.template.spec.containers;
  const envOverrides = {
    ETL_SOURCE_FILTER: sources,
    SITE_AUDIT_FORCE: force ? "true" : "false",
  };
  if (releaseSha) envOverrides.SITE_AUDIT_RELEASE_SHA = releaseSha;
  if (atifUrl) envOverrides.SITE_AUDIT_ATIF_URL = atifUrl;
  setEnvOverrides(containers[0], envOverrides);

  const cronjobName = cronjob?.metadata?.name || `etl-${owner}`;
  const runSuffix = String(opts.runId || Date.now()).replace(/[^a-z0-9]/gi, "").slice(0, 14) || "run";
  const jobName = sanitizeRfc1123(`${cronjobName}-pr-${runSuffix}`);

  const labels = {
    ...(template.metadata?.labels || {}),
    "data-lake/dispatch": "post-release-smoke",
    "data-lake/target": "etl-owner",
    "data-lake/owner": owner,
  };
  const annotations = {
    "cronjob.kubernetes.io/instantiate": "manual",
    "data-lake.ncrmro.com/source-cronjob": cronjobName,
    "data-lake.ncrmro.com/dispatch-sources": sources,
  };
  if (site) annotations["data-lake.ncrmro.com/site"] = site;
  if (releaseSha) annotations["data-lake.ncrmro.com/release-sha"] = releaseSha;

  const job = {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name: jobName, namespace, labels, annotations },
    spec: jobSpec,
  };
  validateRenderedEtlJob(job, namespace);
  return job;
}

export function validateRenderedEtlJob(job, expectedNamespace = "data-lake") {
  if (job?.apiVersion !== "batch/v1" || job?.kind !== "Job") {
    throw new Error("Manifest must be a batch/v1 Job");
  }
  const name = String(job?.metadata?.name || "");
  if (!RFC1123_RE.test(name)) {
    throw new Error(`Invalid RFC-1123 Job name: ${JSON.stringify(name)}`);
  }
  if (job?.metadata?.namespace !== expectedNamespace) {
    throw new Error(`Expected namespace ${expectedNamespace}, got ${job?.metadata?.namespace}`);
  }
  const podSpec = job?.spec?.template?.spec || {};
  if (podSpec.automountServiceAccountToken !== false) {
    throw new Error("Job pod must set automountServiceAccountToken: false");
  }
  const psec = podSpec.securityContext || {};
  if (psec.runAsNonRoot !== true) {
    throw new Error("Job pod must set securityContext.runAsNonRoot: true");
  }
  if (psec.seccompProfile?.type !== "RuntimeDefault") {
    throw new Error("Job pod must set securityContext.seccompProfile.type: RuntimeDefault");
  }
  for (const vol of podSpec.volumes || []) {
    if (vol?.hostPath) {
      throw new Error(`Job pod must not mount hostPath volumes (found ${vol.hostPath.path || vol.name})`);
    }
  }
  const allContainers = [...(podSpec.initContainers || []), ...(podSpec.containers || [])];
  if (allContainers.length === 0) {
    throw new Error("Job pod must declare at least one container");
  }
  for (const c of allContainers) {
    const csec = c?.securityContext || {};
    const dropped = csec?.capabilities?.drop || [];
    if (
      csec.readOnlyRootFilesystem !== true ||
      csec.allowPrivilegeEscalation !== false ||
      !dropped.includes("ALL")
    ) {
      throw new Error(`Container ${c?.name || "<unnamed>"} fails restricted securityContext check`);
    }
  }
}

export function sanitizePodLogSummary(rawText) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .reverse();
  for (const line of lines) {
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      return filterSafeObject(parsed);
    } catch {}
  }
  return {};
}

function filterSafeObject(obj) {
  const out = {};
  for (const key of Object.keys(obj).sort()) {
    if (!SAFE_SUMMARY_KEYS.has(key)) continue;
    const val = obj[key];
    if (typeof val === "number" || typeof val === "boolean" || val === null) {
      out[key] = val;
    } else if (typeof val === "string") {
      out[key] = val.slice(0, 80);
    }
  }
  if (obj.site_audit && typeof obj.site_audit === "object" && !Array.isArray(obj.site_audit)) {
    out.site_audit = filterSafeObject(obj.site_audit);
  }
  if (obj.tables && typeof obj.tables === "object" && !Array.isArray(obj.tables)) {
    const tables = {};
    for (const [k, v] of Object.entries(obj.tables)) {
      if (typeof v === "number" && Number.isFinite(v)) tables[String(k).slice(0, 64)] = v;
    }
    if (Object.keys(tables).length > 0) out.tables = tables;
  }
  if (obj.errors && typeof obj.errors === "object" && !Array.isArray(obj.errors)) {
    out.error_sources = Object.keys(obj.errors).slice(0, 16);
  }
  return out;
}

export function writeGitHubOutputs(outputs, outPath = process.env.GITHUB_OUTPUT) {
  if (!outPath) return;
  const lines = Object.entries(outputs).map(([k, v]) => {
    const clean = String(v ?? "").replace(/[\r\n]+/g, " ").trim();
    return `${k}=${clean}`;
  });
  fs.appendFileSync(outPath, `${lines.join("\n")}\n`);
}

function appendStepSummary(markdown, summaryPath = process.env.GITHUB_STEP_SUMMARY) {
  if (!summaryPath) return;
  fs.appendFileSync(summaryPath, `${markdown}\n`);
}

function buildSyntheticCronJobFixture(owner) {
  return {
    apiVersion: "batch/v1",
    kind: "CronJob",
    metadata: { name: `etl-${owner}`, namespace: "data-lake" },
    spec: {
      jobTemplate: {
        metadata: {
          labels: {
            "kueue.x-k8s.io/queue-name": "etl",
            "kueue.x-k8s.io/priority-class": "cron-low",
          },
        },
        spec: {
          suspend: true,
          backoffLimit: 0,
          activeDeadlineSeconds: 1800,
          ttlSecondsAfterFinished: 86400,
          template: {
            metadata: { labels: { app: "lake-etl", "data-lake/owner": owner } },
            spec: {
              automountServiceAccountToken: false,
              restartPolicy: "Never",
              securityContext: {
                runAsNonRoot: true,
                runAsUser: 1000,
                runAsGroup: 1000,
                fsGroup: 1000,
                seccompProfile: { type: "RuntimeDefault" },
              },
              containers: [
                {
                  name: "etl",
                  image: "lake-quack",
                  command: ["python", "-u", "/lake/etl.py", owner],
                  env: [{ name: "OWNER", value: owner }],
                  securityContext: {
                    allowPrivilegeEscalation: false,
                    readOnlyRootFilesystem: true,
                    capabilities: { drop: ["ALL"] },
                  },
                },
              ],
            },
          },
        },
      },
    },
  };
}

async function fetchOidcJwt(requestUrl, requestToken, audience, fetchImpl = fetch) {
  const sep = requestUrl.includes("?") ? "&" : "?";
  const url = `${requestUrl}${sep}audience=${encodeURIComponent(audience)}`;
  const resp = await fetchImpl(url, {
    headers: { authorization: `bearer ${requestToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
    throw new Error(`OIDC token exchange failed (${resp.status})`);
  }
  const body = await resp.json();
  if (!body?.value || typeof body.value !== "string") {
    throw new Error("OIDC token response missing value");
  }
  return body.value;
}

function runKubectl(kubectl, kubeconfig, args, input = undefined) {
  return execFileSync(kubectl, ["--kubeconfig", kubeconfig, ...args], {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function verifyRbacPreflight(kubectl, kubeconfig, namespace, cronjobName) {
  const allowedChecks = [
    ["auth", "can-i", "get", `cronjobs/${cronjobName}`, "-n", namespace],
    ["auth", "can-i", "create", "jobs", "-n", namespace],
    ["auth", "can-i", "get", "pods", "-n", namespace],
  ];
  for (const args of allowedChecks) {
    let out = "";
    try {
      out = runKubectl(kubectl, kubeconfig, args).trim();
    } catch {}
    if (out !== "yes") {
      throw new Error(`RBAC preflight failed: missing permission (${args.slice(2).join(" ")})`);
    }
  }
  const deniedChecks = [
    ["auth", "can-i", "get", "secrets", "-n", namespace],
    ["auth", "can-i", "create", "roles", "-n", namespace],
    ["auth", "can-i", "create", "rolebindings", "-n", namespace],
  ];
  for (const args of deniedChecks) {
    let out = "";
    try {
      out = runKubectl(kubectl, kubeconfig, args).trim();
    } catch (err) {
      out = String(err?.stdout || "").trim();
    }
    if (out !== "no") {
      throw new Error(`RBAC preflight failed: forbidden permission present (${args.slice(2).join(" ")})`);
    }
  }
}

export async function runDataLakeEtlSync(opts) {
  const owner = validateOwner(opts.owner);
  const namespace = validateNamespace(opts.namespace || "data-lake");
  const sources = validateSources(opts.sources || "site_audit");
  const site = validateSite(opts.site || "");
  const releaseSha = validateReleaseSha(opts.releaseSha || "");
  const atifUrl = validateAtifUrl(opts.siteAuditAtifUrl || "");
  const force = parseBool(opts.siteAuditForce, true);
  const wait = parseBool(opts.wait, true);
  const dryRun = parseBool(opts.dryRun, false);
  const timeoutSeconds = parseBoundedInt(opts.timeoutSeconds, 900, 30, 1800, "timeout_seconds");
  const cronjobName = `etl-${owner}`;

  if (dryRun) {
    const cronjob = opts.cronjobFixture
      ? JSON.parse(fs.readFileSync(opts.cronjobFixture, "utf8"))
      : buildSyntheticCronJobFixture(owner);
    const job = buildEtlJobFromCronJob(cronjob, {
      owner,
      namespace,
      sources,
      site,
      releaseSha,
      siteAuditForce: force,
      siteAuditAtifUrl: atifUrl,
      runId: opts.runId || process.env.GITHUB_RUN_ID || "dryrun",
    });
    const out = {
      etl_job_name: job.metadata.name,
      etl_status: "dry-run",
      etl_owner: owner,
    };
    writeGitHubOutputs(out);
    appendStepSummary(
      `### Data Lake ETL Sync (dry-run)\n- Owner: \`${owner}\`\n- Sources: \`${sources}\`\n- Site: \`${site || "n/a"}\`\n- Job: \`${job.metadata.name}\`\n`,
    );
    return { status: "dry-run", job, summary: {} };
  }

  const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL || "";
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || "";
  if (!requestUrl || !requestToken) {
    throw new Error("Forgejo Actions OIDC environment unavailable (use dry_run=true offline)");
  }
  const caCertB64 = String(opts.kubeCaCertB64 || process.env.OCEAN_CA_CERT_B64 || "").trim();
  if (!caCertB64) {
    throw new Error("Missing Ocean Kubernetes CA certificate (set kube_ca_cert_b64 input or OCEAN_CA_CERT_B64 var)");
  }
  const kubeServer = String(opts.kubeServer || "https://100.64.0.6:6443").trim();
  const audience = String(opts.kubeOidcAudience || "kubernetes-ocean").trim();
  const kubectl = process.env.KUBECTL || "kubectl";

  const oidcToken = await fetchOidcJwt(requestUrl, requestToken, audience);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-etl-sync-"));
  try {
    const caPath = path.join(tmpDir, "ca.crt");
    const kubeconfig = path.join(tmpDir, "kubeconfig");
    fs.writeFileSync(caPath, Buffer.from(caCertB64, "base64"), { mode: 0o600 });
    runKubectl(kubectl, kubeconfig, ["config", "set-cluster", "ocean", `--server=${kubeServer}`, `--certificate-authority=${caPath}`]);
    runKubectl(kubectl, kubeconfig, ["config", "set-credentials", "forgejo", `--token=${oidcToken}`]);
    runKubectl(kubectl, kubeconfig, ["config", "set-context", "ocean", "--cluster=ocean", "--user=forgejo"]);
    runKubectl(kubectl, kubeconfig, ["config", "use-context", "ocean"]);
    fs.chmodSync(kubeconfig, 0o600);

    verifyRbacPreflight(kubectl, kubeconfig, namespace, cronjobName);

    const cronjobRaw = runKubectl(kubectl, kubeconfig, ["-n", namespace, "get", "cronjob", cronjobName, "-o", "json"]);
    const cronjob = JSON.parse(cronjobRaw);
    const job = buildEtlJobFromCronJob(cronjob, {
      owner,
      namespace,
      sources,
      site,
      releaseSha,
      siteAuditForce: force,
      siteAuditAtifUrl: atifUrl,
      runId: opts.runId || process.env.GITHUB_RUN_ID || String(Date.now()),
    });

    runKubectl(kubectl, kubeconfig, ["apply", "-f", "-"], JSON.stringify(job));
    const jobName = job.metadata.name;
    let status = "dispatched";
    let summary = {};

    if (wait) {
      try {
        runKubectl(kubectl, kubeconfig, [
          "-n",
          namespace,
          "wait",
          "--for=condition=Complete",
          `job/${jobName}`,
          `--timeout=${timeoutSeconds}s`,
        ]);
        status = "complete";
      } catch {
        status = "failed";
      }
      try {
        const logs = runKubectl(kubectl, kubeconfig, ["-n", namespace, "logs", `job/${jobName}`]);
        summary = sanitizePodLogSummary(logs);
      } catch {}
    }

    writeGitHubOutputs({ etl_job_name: jobName, etl_status: status, etl_owner: owner });
    appendStepSummary(
      `### Data Lake ETL Sync\n- Owner: \`${owner}\`\n- Sources: \`${sources}\`\n- Site: \`${site || "n/a"}\`\n- Job: \`${namespace}/${jobName}\`\n- Status: \`${status}\`\n- Summary: \`${JSON.stringify(summary)}\`\n`,
    );

    if (status === "failed") {
      throw new Error(`Data Lake ETL Job ${namespace}/${jobName} did not complete within ${timeoutSeconds}s`);
    }
    return { status, job, summary };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseCliArgs({
    options: {
      owner: { type: "string" },
      sources: { type: "string" },
      site: { type: "string" },
      "release-sha": { type: "string" },
      "site-audit-force": { type: "string" },
      "site-audit-atif-url": { type: "string" },
      namespace: { type: "string" },
      "kube-server": { type: "string" },
      "kube-oidc-audience": { type: "string" },
      "kube-ca-cert-b64": { type: "string" },
      wait: { type: "string" },
      "timeout-seconds": { type: "string" },
      "dry-run": { type: "string" },
      "cronjob-fixture": { type: "string" },
    },
  });

  const result = await runDataLakeEtlSync({
    owner: values.owner ?? process.env.INPUT_OWNER,
    sources: values.sources ?? process.env.INPUT_SOURCES ?? "site_audit",
    site: values.site ?? process.env.INPUT_SITE ?? "",
    releaseSha: values["release-sha"] ?? process.env.INPUT_RELEASE_SHA ?? "",
    siteAuditForce: values["site-audit-force"] ?? process.env.INPUT_SITE_AUDIT_FORCE ?? "true",
    siteAuditAtifUrl: values["site-audit-atif-url"] ?? process.env.INPUT_SITE_AUDIT_ATIF_URL ?? "",
    namespace: values.namespace ?? process.env.INPUT_NAMESPACE ?? "data-lake",
    kubeServer: values["kube-server"] ?? process.env.INPUT_KUBE_SERVER ?? "https://100.64.0.6:6443",
    kubeOidcAudience: values["kube-oidc-audience"] ?? process.env.INPUT_KUBE_OIDC_AUDIENCE ?? "kubernetes-ocean",
    kubeCaCertB64: values["kube-ca-cert-b64"] ?? process.env.INPUT_KUBE_CA_CERT_B64 ?? "",
    wait: values.wait ?? process.env.INPUT_WAIT ?? "true",
    timeoutSeconds: values["timeout-seconds"] ?? process.env.INPUT_TIMEOUT_SECONDS ?? "900",
    dryRun: values["dry-run"] ?? process.env.INPUT_DRY_RUN ?? "false",
    cronjobFixture: values["cronjob-fixture"] ?? process.env.INPUT_CRONJOB_FIXTURE ?? "",
  });

  console.log(
    `data-lake-etl-sync ok: owner=${result.job.metadata.labels["data-lake/owner"]} job=${result.job.metadata.name} status=${result.status}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    writeGitHubOutputs({ etl_status: "failed" });
    console.error(`data-lake-etl-sync failed: ${err?.stack || err}`);
    process.exit(1);
  });
}
