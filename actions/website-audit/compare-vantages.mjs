#!/usr/bin/env node
// @ts-check
/**
 * Compare two USC-0028 website-audit evidence bundles from independent vantages
 * across pages, sitemap completeness, `/version.json` release SHA, and Lighthouse scores.
 *
 * Usage:
 *   node actions/website-audit/compare-vantages.mjs \
 *     --primary /path/to/vantage-a-audit-dir \
 *     --secondary /path/to/vantage-b-audit-dir \
 *     [--out /path/to/comparison-dir] \
 *     [--max-lighthouse-delta 15]
 */
import fs from "node:fs";
import path from "node:path";
import { compareVantageAudits } from "./index.mjs";

/** @param {string} target */
function loadAuditBundle(target) {
  const abs = path.resolve(target);
  const atifFile = fs.statSync(abs).isDirectory() ? path.join(abs, "atif.json") : abs;
  return JSON.parse(fs.readFileSync(atifFile, "utf-8"));
}

/** @param {Record<string, any>} report */
function formatMarkdown(report) {
  const p = report.vantages.primary;
  const s = report.vantages.secondary;
  const lh = report.lighthouse;
  const fmt = (v) => (v === null || v === undefined ? "—" : String(v));
  const lines = [
    `# Dual-Vantage Website Verification (${p.vantage} vs ${s.vantage})`,
    "",
    `- **Verdict:** ${report.passed ? "PASS" : "FAIL"}`,
    `- **Primary vantage:** \`${p.vantage}\` (\`${p.host}\`) — ${p.target_url}`,
    `- **Secondary vantage:** \`${s.vantage}\` (\`${s.host}\`) — ${s.target_url}`,
    `- **Release (\`/version.json\`):** ${report.release.parity ? "PARITY" : "MISMATCH"} (\`${fmt(report.release.primary)}\` vs \`${fmt(report.release.secondary)}\`)`,
    `- **Sitemap URLs:** ${report.sitemap.parity ? "PARITY" : "MISMATCH"} (${report.sitemap.primary_url_count} vs ${report.sitemap.secondary_url_count})`,
    `- **Pages HTTP status:** ${report.pages.parity ? "PARITY" : `${report.pages.diffs.length} diff(s)`}`,
    "",
    "## Lighthouse Side-by-Side",
    "",
    `| Category | ${p.vantage} | ${s.vantage} | Delta (${p.vantage} - ${s.vantage}) |`,
    "|---|---:|---:|---:|",
  ];
  for (const cat of ["performance", "accessibility", "best_practices", "seo"]) {
    const row = lh[cat] ?? { primary: null, secondary: null, delta: null };
    lines.push(`| ${cat} | ${fmt(row.primary)} | ${fmt(row.secondary)} | ${fmt(row.delta)} |`);
  }
  if (report.mismatches.length > 0) {
    lines.push("", "## Mismatches", "");
    for (const m of report.mismatches) lines.push(`- ${m}`);
  }
  return `${lines.join("\n")}\n`;
}

const args = process.argv.slice(2);
let primaryPath = "";
let secondaryPath = "";
let outDir = "";
/** @type {number | null} */
let maxLighthouseDelta = null;

for (let i = 0; i < args.length; i += 1) {
  if ((args[i] === "--primary" || args[i] === "--a") && args[i + 1]) primaryPath = args[++i];
  else if ((args[i] === "--secondary" || args[i] === "--b") && args[i + 1]) secondaryPath = args[++i];
  else if (args[i] === "--out" && args[i + 1]) outDir = args[++i];
  else if (args[i] === "--max-lighthouse-delta") {
    const raw = args[++i];
    if (raw === undefined || !/^\d+(?:\.\d+)?$/.test(raw.trim())) {
      console.error(`Invalid --max-lighthouse-delta value: ${raw ?? "(missing)"}. Expected a non-negative number.`);
      process.exit(2);
    }
    maxLighthouseDelta = Number(raw.trim());
  }
}

if (!primaryPath || !secondaryPath) {
  console.error("Usage: compare-vantages.mjs --primary <dir|atif.json> --secondary <dir|atif.json> [--out <dir>] [--max-lighthouse-delta <N>]");
  process.exit(2);
}

const report = compareVantageAudits(loadAuditBundle(primaryPath), loadAuditBundle(secondaryPath), {
  maxLighthouseDelta,
});
const markdown = formatMarkdown(report);

if (outDir) {
  const absOut = path.resolve(outDir);
  fs.mkdirSync(absOut, { recursive: true });
  fs.writeFileSync(path.join(absOut, "dual-vantage-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(path.join(absOut, "dual-vantage-summary.md"), markdown);
}

process.stdout.write(markdown);
if (!report.passed) {
  process.exit(1);
}
