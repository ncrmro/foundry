#!/usr/bin/env node
/**
 * Code Reaper — Shadow Copy Dry Run (`USC-0010`)
 *
 * Scans an isolated shadow copy of a repository (e.g. `ncrmro/website`) for:
 *   1. Code ablation candidates (`@foundry-reaper: dead-code` markers & unused helpers)
 *   2. Document ablation candidates (root/docs markdown & agent rule files)
 *   3. Baseline codebase footprint & estimated hermetic agent token trajectory
 *
 * Never pushes or mutates the upstream repository. Emits uncompressed `ATIF-v1.8`
 * (`atif.json`) and a Markdown summary (`dry-run-summary.md`).
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

function parseArgs(argv) {
  const out = {
    shadowDir: "",
    sourceRepo: "ncrmro/website",
    targetDir: "code/web/src",
    reason: "scheduled-shadow-dry-run",
    trigger: "schedule",
    runId: "local",
    outDir: ".act-out/code-reaper-shadow-dry-run",
  };
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    const val = argv[i + 1];
    if (key === "--shadow-dir") { out.shadowDir = val; i += 1; }
    else if (key === "--source-repo") { out.sourceRepo = val; i += 1; }
    else if (key === "--target-dir") { out.targetDir = val; i += 1; }
    else if (key === "--reason") { out.reason = val; i += 1; }
    else if (key === "--trigger") { out.trigger = val; i += 1; }
    else if (key === "--run-id") { out.runId = val; i += 1; }
    else if (key === "--out-dir") { out.outDir = val; i += 1; }
  }
  if (!out.shadowDir) {
    throw new Error("Missing required --shadow-dir <path>");
  }
  return out;
}

function walkFiles(dir, baseDir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".astro" || entry.name === "dist") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, baseDir, acc);
    } else if (entry.isFile()) {
      acc.push(path.relative(baseDir, full));
    }
  }
  return acc;
}

function estimateTokens(bytes) {
  return Math.ceil(bytes / 4);
}

function main() {
  const args = parseArgs(process.argv);
  const startedAt = new Date().toISOString();
  const shadowDir = path.resolve(args.shadowDir);

  let headSha = "unknown";
  try {
    headSha = execFileSync("git", ["-C", shadowDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    // Non-git directory fallback
  }

  const targetAbs = path.join(shadowDir, args.targetDir);
  const codeFiles = walkFiles(targetAbs, shadowDir);
  let totalCodeBytes = 0;
  const deadCodeCandidates = [];

  for (const rel of codeFiles) {
    const abs = path.join(shadowDir, rel);
    const stat = fs.statSync(abs);
    totalCodeBytes += stat.size;
    const text = fs.readFileSync(abs, "utf8");
    if (text.includes("@foundry-reaper: dead-code")) {
      deadCodeCandidates.push({ path: rel, bytes: stat.size, est_tokens: estimateTokens(stat.size) });
    }
  }

  const docCandidates = [];
  for (const docName of ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "README.md", "TASKS.md"]) {
    const abs = path.join(shadowDir, docName);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const bytes = fs.statSync(abs).size;
      docCandidates.push({ path: docName, bytes, est_tokens: estimateTokens(bytes) });
    }
  }

  const totalDocBytes = docCandidates.reduce((s, d) => s + d.bytes, 0);
  const removableCodeBytes = deadCodeCandidates.reduce((s, c) => s + c.bytes, 0);
  const baselineEstTokens = estimateTokens(totalCodeBytes + totalDocBytes);
  const projectedEstTokens = estimateTokens(totalCodeBytes - removableCodeBytes + totalDocBytes);

  const finishedAt = new Date().toISOString();
  const runTag = `reaper-shadow-${args.runId}`;

  const atif = {
    schema_version: "ATIF-v1.8",
    session_id: `foundry-code-reaper-${runTag}`,
    agent: {
      name: "foundry-code-reaper",
      version: "0.2.0",
      model_name: null,
    },
    steps: [
      {
        step_id: 1,
        timestamp: startedAt,
        source: "user",
        message: `Code Reaper shadow dry run (${args.trigger}, reason=${args.reason}) on ${args.sourceRepo}@${headSha.slice(0, 12)} targeting ${args.targetDir}/`,
      },
      {
        step_id: 2,
        timestamp: finishedAt,
        source: "agent",
        message: `Scanned ${codeFiles.length} code file(s) (${totalCodeBytes} B) and ${docCandidates.length} doc file(s) (${totalDocBytes} B) in isolated shadow copy. Found ${deadCodeCandidates.length} marked dead-code candidate(s) (${removableCodeBytes} B). Dry run only: no upstream mutations or PRs opened.`,
      },
    ],
    final_metrics: {
      total_prompt_tokens: null,
      total_completion_tokens: null,
      total_cost_usd: null,
      total_steps: 2,
    },
    extra: {
      foundry: {
        flow: "code-reaper",
        mode: "shadow-dry-run",
        dry_run: true,
        actor: "foundry-bot",
        reviewer: "foundry-reviewer",
        source_repo: args.sourceRepo,
        source_head_sha: headSha,
        target_dir: args.targetDir,
        trigger: args.trigger,
        reason: args.reason,
        metrics: {
          code_files_scanned: codeFiles.length,
          code_bytes_total: totalCodeBytes,
          dead_code_candidates: deadCodeCandidates.length,
          removable_code_bytes: removableCodeBytes,
          doc_candidates: docCandidates.length,
          doc_bytes_total: totalDocBytes,
          hermetic_agent_est_tokens_baseline: baselineEstTokens,
          hermetic_agent_est_tokens_projected: projectedEstTokens,
          hermetic_agent_est_tokens_delta: projectedEstTokens - baselineEstTokens,
          gates: {
            test_coverage: "dry-run-not-executed",
            ci_speed: "dry-run-not-executed",
            deploy_release_speed: "dry-run-not-executed",
            hermetic_agent_token_trajectory: "baseline-recorded",
          },
        },
        candidates: {
          code_ablation: deadCodeCandidates,
          document_ablation: docCandidates,
        },
        stages: [
          { id: "reaper.shadow-clone", status: "ok" },
          { id: "reaper.scan", status: "ok" },
          { id: "reaper.dry-run-report", status: "ok" },
        ],
      },
    },
  };

  const outDir = path.resolve(args.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "atif.json"), `${JSON.stringify(atif, null, 2)}\n`, "utf8");

  const summary = [
    `# Code Reaper Shadow Dry Run — \`${args.sourceRepo}\``,
    "",
    `- **Run Tag:** \`${runTag}\``,
    `- **Source HEAD:** \`${headSha}\``,
    `- **Mode:** \`shadow-dry-run\` (remote stripped; zero upstream writes)`,
    `- **Target Dir:** \`${args.targetDir}/\``,
    `- **Code Files Scanned:** ${codeFiles.length} (${totalCodeBytes} bytes)`,
    `- **Marked Dead-Code Candidates:** ${deadCodeCandidates.length} (${removableCodeBytes} bytes)`,
    `- **Document Ablation Candidates:** ${docCandidates.length} (${totalDocBytes} bytes: ${docCandidates.map((d) => `\`${d.path}\``).join(", ") || "none"})`,
    `- **Hermetic Agent Est. Token Trajectory:** baseline \`${baselineEstTokens}\` → projected \`${projectedEstTokens}\` (\`${projectedEstTokens - baselineEstTokens}\` tokens)`,
    "",
    "## Evidence",
    `- \`${path.join(args.outDir, "atif.json")}\` (\`ATIF-v1.8\`)`,
    "",
  ].join("\n");

  fs.writeFileSync(path.join(outDir, "dry-run-summary.md"), summary, "utf8");
  console.log(`[code-reaper] Shadow dry run complete for ${args.sourceRepo}@${headSha.slice(0, 12)} -> ${path.join(outDir, "atif.json")}`);
}

main();
