import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildEtlJobFromCronJob,
  runDataLakeEtlSync,
  sanitizePodLogSummary,
  validateAtifUrl,
  validateOwner,
  validateReleaseSha,
  validateRenderedEtlJob,
  validateSources,
} from "./index.mjs";

function makeRestrictedCronJob(owner = "ncrmro") {
  return {
    apiVersion: "batch/v1",
    kind: "CronJob",
    metadata: { name: `etl-${owner}`, namespace: "data-lake" },
    spec: {
      jobTemplate: {
        metadata: { labels: { "kueue.x-k8s.io/queue-name": "etl" } },
        spec: {
          suspend: true,
          template: {
            metadata: { labels: { app: "lake-etl", "data-lake/owner": owner } },
            spec: {
              automountServiceAccountToken: false,
              restartPolicy: "Never",
              securityContext: {
                runAsNonRoot: true,
                seccompProfile: { type: "RuntimeDefault" },
              },
              containers: [
                {
                  name: "etl",
                  image: "lake-quack",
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

test("validators accept clean inputs and reject injection/invalid inputs", () => {
  assert.equal(validateOwner("Keystone"), "keystone");
  assert.throws(() => validateOwner("../etc"));
  assert.throws(() => validateOwner("owner;rm -rf"));

  assert.equal(validateSources("site_audit, pagespeed"), "site_audit,pagespeed");
  assert.throws(() => validateSources("site_audit;cat /etc/passwd"));

  assert.equal(validateReleaseSha("40db19ff86ae3ea8913a7e9e020b6c47ea805816"), "40db19ff86ae3ea8913a7e9e020b6c47ea805816");
  assert.throws(() => validateReleaseSha("not-a-sha!"));

  assert.equal(validateAtifUrl("https://wiki.ncrmro.com/site-audit.atif.json"), "https://wiki.ncrmro.com/site-audit.atif.json");
  assert.throws(() => validateAtifUrl("file:///etc/passwd"));
});

test("buildEtlJobFromCronJob injects ETL_SOURCE_FILTER, SITE_AUDIT_FORCE, and annotations", () => {
  const job = buildEtlJobFromCronJob(makeRestrictedCronJob("keystone"), {
    owner: "keystone",
    sources: "site_audit",
    site: "ks.systems",
    releaseSha: "54abeecf64bcc872e8a1096df6441cd7865810d3",
    siteAuditForce: true,
    siteAuditAtifUrl: "https://wiki.ncrmro.com/latest.atif.json",
    runId: "42",
  });
  assert.equal(job.kind, "Job");
  assert.equal(job.metadata.namespace, "data-lake");
  assert.equal(job.metadata.name, "etl-keystone-pr-42");
  assert.equal(job.metadata.labels["data-lake/owner"], "keystone");
  assert.equal(job.metadata.annotations["data-lake.ncrmro.com/site"], "ks.systems");

  const envMap = Object.fromEntries(job.spec.template.spec.containers[0].env.map((e) => [e.name, e.value]));
  assert.equal(envMap.ETL_SOURCE_FILTER, "site_audit");
  assert.equal(envMap.SITE_AUDIT_FORCE, "true");
  assert.equal(envMap.SITE_AUDIT_RELEASE_SHA, "54abeecf64bcc872e8a1096df6441cd7865810d3");
  assert.equal(envMap.SITE_AUDIT_ATIF_URL, "https://wiki.ncrmro.com/latest.atif.json");
});

test("validateRenderedEtlJob fails closed on hostPath or weakened PodSecurity", () => {
  const withHostPath = buildEtlJobFromCronJob(makeRestrictedCronJob("ncrmro"), { owner: "ncrmro", runId: "1" });
  withHostPath.spec.template.spec.volumes = [{ name: "bad", hostPath: { path: "/etc" } }];
  assert.throws(() => validateRenderedEtlJob(withHostPath), /hostPath/i);

  const rootContainer = buildEtlJobFromCronJob(makeRestrictedCronJob("ncrmro"), { owner: "ncrmro", runId: "2" });
  rootContainer.spec.template.spec.securityContext.runAsNonRoot = false;
  assert.throws(() => validateRenderedEtlJob(rootContainer), /runAsNonRoot/i);

  const saToken = buildEtlJobFromCronJob(makeRestrictedCronJob("ncrmro"), { owner: "ncrmro", runId: "3" });
  saToken.spec.template.spec.automountServiceAccountToken = true;
  assert.throws(() => validateRenderedEtlJob(saToken), /automountServiceAccountToken/i);

  const writableRoot = buildEtlJobFromCronJob(makeRestrictedCronJob("ncrmro"), { owner: "ncrmro", runId: "4" });
  writableRoot.spec.template.spec.containers[0].securityContext.readOnlyRootFilesystem = false;
  assert.throws(() => validateRenderedEtlJob(writableRoot), /securityContext/i);
});

test("sanitizePodLogSummary allowlists only safe count/status keys", () => {
  const rawLogs = [
    "starting etl...",
    JSON.stringify({
      owner: "ncrmro",
      total_rows: 1204,
      site_audit: { facts_collected: 12, dims_observed: 12, secret_note: "DO NOT LEAK" },
      tables: { fact_sitemap_crawl_daily: 48, dim_site_page: 24 },
      private_email: "alice@example.com",
      errors: { bing: "timeout detail with token" },
    }),
  ].join("\n");
  const clean = sanitizePodLogSummary(rawLogs);
  assert.equal(clean.owner, "ncrmro");
  assert.equal(clean.total_rows, 1204);
  assert.equal(clean.site_audit.facts_collected, 12);
  assert.equal(clean.site_audit.secret_note, undefined);
  assert.equal(clean.private_email, undefined);
  assert.deepEqual(clean.error_sources, ["bing"]);
});

test("runDataLakeEtlSync dry_run renders valid Job and writes GITHUB_OUTPUT", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "etl-sync-test-"));
  const ghOut = path.join(tmpDir, "github_output");
  const ghSum = path.join(tmpDir, "github_summary");
  fs.writeFileSync(ghOut, "");
  fs.writeFileSync(ghSum, "");
  const prevOut = process.env.GITHUB_OUTPUT;
  const prevSum = process.env.GITHUB_STEP_SUMMARY;
  process.env.GITHUB_OUTPUT = ghOut;
  process.env.GITHUB_STEP_SUMMARY = ghSum;
  try {
    const res = await runDataLakeEtlSync({
      owner: "eonmun",
      sources: "site_audit",
      site: "eonmun.com",
      releaseSha: "0914eab9d7f3cb4f19c1131e793a011e2d7620e4",
      dryRun: true,
      runId: "99",
    });
    assert.equal(res.status, "dry-run");
    assert.equal(res.job.metadata.name, "etl-eonmun-pr-99");
    const outText = fs.readFileSync(ghOut, "utf8");
    assert.match(outText, /etl_status=dry-run/);
    assert.match(outText, /etl_owner=eonmun/);
    assert.match(outText, /etl_job_name=etl-eonmun-pr-99/);
  } finally {
    if (prevOut === undefined) delete process.env.GITHUB_OUTPUT;
    else process.env.GITHUB_OUTPUT = prevOut;
    if (prevSum === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = prevSum;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
