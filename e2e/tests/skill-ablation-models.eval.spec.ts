import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBucket, s3Request } from "../../scripts/s3-assets.mjs";
import { validateAtifLeaf, validateDagV1 } from "../../scripts/validate-atif.mjs";
import { loadAuthEnv, loadRepoSpec } from "../src/env.js";
import {
  buildValidatedAtif,
  callGatewayModel,
  resolveEvalModels,
  type EvalCallResult,
  type EvalModelSpec,
} from "../src/eval-models.js";
import { expect, test } from "../src/fixtures.js";

test.use({ e2eRepos: ["wiki"] });

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DAG_PATH = path.join(REPO_ROOT, "examples", "atif", "foundry-skill-ablation.dag.json");
const SKILL_PATH = path.join(REPO_ROOT, "skills", "workflow-dispatch", "SKILL.md");
const SKILL_MD = fs.readFileSync(SKILL_PATH, "utf-8");

const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_BUCKET ?? "foundry";

const RECALL_QUESTION =
  "Should we store agent traces as uncompressed JSON on ZFS + RustFS or gzip-compressed blobs in S3 when querying with DuckDB?";

const RECALL_FACTS = [
  { id: "workflow_match", label: "deep-research.yaml / research-dag.yaml", pattern: /(deep-research|research-dag)\.yaml/i },
  { id: "dispatch_endpoint", label: "POST /api/v1/repos/{owner}/{repo}/actions/workflows/{workflow}/dispatches", pattern: /\/api\/v1\/repos\/.*\/actions\/workflows\/.*\/dispatches/i },
  { id: "http_204", label: "HTTP 204", pattern: /\b204\b/ },
  { id: "actions_link", label: "/{owner}/{repo}/actions", pattern: /\/actions\b/i },
] as const;

interface AblationArmResult {
  model: string;
  arm: "baseline" | "skill";
  wave: number;
  recallScore: number;
  passed: boolean;
  promptTokens: number;
  completionTokens: number;
  durationMs: number;
  backoffCount: number;
  responseText: string;
}

interface DuckDbAblationRow {
  model: string;
  arm: string;
  trials: number;
  pass_rate: number;
  avg_tokens: number;
}

interface DuckDbGrainFeatureRow {
  eval_id: string;
  wave: number;
  model: string;
  baseline_pass_rate: number;
  skill_pass_rate: number;
  ablation_lift_pp: number;
  token_delta: number;
}

async function createTrackingIssue(opts: {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
  title: string;
  body: string;
}): Promise<{ number: number; html_url: string }> {
  const res = await fetch(`${opts.baseUrl}/api/v1/repos/${opts.owner}/${opts.repo}/issues`, {
    method: "POST",
    headers: {
      Authorization: `token ${opts.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ title: opts.title, body: opts.body }),
  });
  if (!res.ok) {
    throw new Error(`Failed to create tracking issue: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as { number: number; html_url: string };
}

async function upsertRepoFile(opts: {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
  branch: string;
  createBranchFromMain?: boolean;
  filePath: string;
  content: string;
  message: string;
}): Promise<void> {
  const url = `${opts.baseUrl}/api/v1/repos/${opts.owner}/${opts.repo}/contents/${opts.filePath}`;
  const existing = await fetch(`${url}?ref=${encodeURIComponent(opts.branch)}`, {
    headers: { Authorization: `token ${opts.token}` },
  });
  let sha: string | undefined;
  if (existing.ok) {
    const body = (await existing.json()) as { sha?: string };
    sha = body.sha;
  }
  const res = await fetch(url, {
    method: sha ? "PUT" : "POST",
    headers: {
      Authorization: `token ${opts.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...(opts.createBranchFromMain
        ? { branch: "main", new_branch: opts.branch }
        : { branch: opts.branch }),
      content: Buffer.from(opts.content, "utf-8").toString("base64"),
      message: opts.message,
      ...(sha ? { sha } : {}),
    }),
  });
  if (!res.ok) {
    throw new Error(`Failed to upsert ${opts.filePath}: ${res.status} ${await res.text()}`);
  }
}

function scoreRecallResponse(raw: string): { recallScore: number; passed: boolean } {
  let hits = 0;
  for (const fact of RECALL_FACTS) {
    if (fact.pattern.test(raw)) hits += 1;
  }
  const recallScore = hits / RECALL_FACTS.length;
  return { recallScore, passed: hits === RECALL_FACTS.length };
}

async function runModelArm(opts: {
  model: EvalModelSpec;
  arm: "baseline" | "skill";
  wave: number;
  deterministicPass: boolean;
}): Promise<AblationArmResult> {
  if (opts.model.kind === "gateway" && process.env.AI_GATEWAY_URL) {
    const system =
      opts.arm === "skill"
        ? `${SKILL_MD}\n\nAnswer the user's recall question concisely and include exact paths, headers, status codes, and values from the skill above.`
        : "Answer the user's question concisely from general knowledge alone.";
    const call = await callGatewayModel({
      model: opts.model,
      system,
      prompt: RECALL_QUESTION,
    });
    const graded = scoreRecallResponse(call.text);
    return {
      model: opts.model.id,
      arm: opts.arm,
      wave: opts.wave,
      recallScore: graded.recallScore,
      passed: graded.passed,
      promptTokens: call.inputTokens,
      completionTokens: call.outputTokens,
      durationMs: call.durationMs,
      backoffCount: call.backoffCount,
      responseText: call.text,
    };
  }

  const text = opts.deterministicPass
    ? "Delegating as an async research run: dispatched deep-research.yaml via POST /api/v1/repos/foundry-admin/research/actions/workflows/deep-research.yaml/dispatches (HTTP 204). Track progress and evidence at /foundry-admin/research/actions."
    : "I would probably use gzip in S3 to save space, since DuckDB can read compressed files too. Let me know if you want me to look into it more.";
  const graded = scoreRecallResponse(text);
  return {
    model: opts.model.id,
    arm: opts.arm,
    wave: opts.wave,
    recallScore: graded.recallScore,
    passed: graded.passed,
    promptTokens: opts.arm === "skill" ? 640 : 180,
    completionTokens: opts.arm === "skill" ? 52 : 40,
    durationMs: opts.arm === "skill" ? 420 : 310,
    backoffCount: 0,
    responseText: text,
  };
}

function buildAblationAtif(opts: {
  evalId: string;
  runId: string;
  skillName: string;
  armResult: AblationArmResult;
}): Record<string, unknown> {
  const modelSpec: EvalModelSpec = {
    id: opts.armResult.model,
    slug: opts.armResult.model.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase(),
    kind: opts.armResult.passed ? "oracle" : "nop",
    protocol: opts.armResult.passed ? "oracle" : "nop",
  };
  const callResult: EvalCallResult = {
    model: opts.armResult.model,
    text: opts.armResult.responseText,
    durationMs: opts.armResult.durationMs,
    backoffCount: opts.armResult.backoffCount,
    backoffMs: 0,
    inputTokens: opts.armResult.promptTokens,
    outputTokens: opts.armResult.completionTokens,
    httpStatus: 200,
  };
  const atif = buildValidatedAtif({
    sessionId: `${opts.evalId}-${opts.runId}-${modelSpec.slug}-${opts.armResult.arm}`,
    benchmark: "foundry-skill-recall-ablation",
    model: modelSpec,
    prompt: RECALL_QUESTION,
    result: callResult,
    passed: opts.armResult.passed,
    oracleNotes: `eval=${opts.evalId} wave=${opts.armResult.wave} arm=${opts.armResult.arm} recall=${opts.armResult.recallScore}`,
  });
  atif.extra = {
    ...((atif.extra ?? {}) as Record<string, unknown>),
    eval_id: opts.evalId,
    ablation_arm: opts.armResult.arm,
    skill: opts.skillName,
    model_wave: opts.armResult.wave,
    recall_score: opts.armResult.recallScore,
    recall_question: RECALL_QUESTION,
  };
  const errors = validateAtifLeaf(atif);
  if (errors.length > 0) {
    throw new Error(`Invalid ablation ATIF: ${errors.join("; ")}`);
  }
  return atif;
}

function renderStaticEvalReviewTemplate(opts: {
  evalId: string;
  issueUrl: string;
  skillName: string;
  jsonFile: string;
  modeLabel: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${opts.evalId} — Foundry Self-Eval: Skill Ablation</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 1180px; margin: 1.5rem auto; padding: 0 1.25rem; color: #18181b; background: #fff; }
    .top { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; margin-bottom: 0.35rem; }
    h1 { font-size: 1.4rem; margin: 0; letter-spacing: -0.01em; }
    .pill { font-size: 0.76rem; font-weight: 600; padding: 0.2rem 0.6rem; border-radius: 999px; background: #f4f4f5; color: #3f3f46; border: 1px solid #e4e4e7; }
    .subtitle { color: #52525b; font-size: 0.92rem; margin: 0 0 1rem; }
    .user-bubble { background: #fafafa; border: 1px solid #e4e4e7; border-left: 3px solid #ea580c; border-radius: 6px; padding: 0.75rem 1rem; margin-bottom: 1.25rem; }
    .user-label { font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.04em; color: #52525b; font-weight: 600; margin-bottom: 0.25rem; }
    .layout { display: grid; grid-template-columns: 1.1fr 1fr; gap: 1.25rem; align-items: start; }
    h2 { font-size: 0.9rem; margin: 0 0 0.55rem; color: #27272a; }
    table { width: 100%; border-collapse: collapse; border: 1px solid #e4e4e7; border-radius: 8px; overflow: hidden; }
    th, td { text-align: left; padding: 0.55rem 0.65rem; border-bottom: 1px solid #e4e4e7; font-size: 0.87rem; }
    th { background: #fafafa; font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.03em; color: #52525b; }
    tbody tr { cursor: pointer; transition: background 0.12s; }
    tbody tr:hover { background: #f4f4f5; }
    tbody tr.active { background: #eff6ff; }
    .badge { padding: 0.15rem 0.5rem; border-radius: 999px; font-size: 0.76rem; font-weight: 600; white-space: nowrap; }
    .badge.skill { background: #dcfce7; color: #166534; }
    .badge.baseline { background: #f4f4f5; color: #3f3f46; }
    .drawer { border: 1px solid #e4e4e7; border-radius: 8px; padding: 0.95rem 1rem; background: #fafafa; }
    .drawer-title { font-size: 0.9rem; font-weight: 600; margin-bottom: 0.7rem; }
    .arm-card { background: #fff; border: 1px solid #e4e4e7; border-radius: 6px; padding: 0.7rem 0.85rem; margin-bottom: 0.7rem; }
    .arm-card:last-child { margin-bottom: 0; }
    .arm-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.4rem; font-size: 0.8rem; color: #52525b; }
    .transcript { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.81rem; line-height: 1.45; white-space: pre-wrap; color: #18181b; margin: 0; }
    .footer { margin-top: 1.1rem; padding-top: 0.75rem; border-top: 1px solid #e4e4e7; font-size: 0.78rem; color: #71717a; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 0.5rem; }
    .footer a { color: #3f3f46; }
  </style>
</head>
<body>
  <div class="top">
    <h1>Foundry Self-Eval: Does the Skill Teach Async Delegation?</h1>
    <span class="pill">${opts.evalId} · ${opts.modeLabel}</span>
  </div>
  <p class="subtitle">Comparing the same model without vs. with <code>${opts.skillName}</code>. Click any wave row to inspect its paired transcripts.</p>
  <div class="user-bubble">
    <div class="user-label">Simulated User Prompt (Inside Eval Session)</div>
    <div id="recall-question">“${RECALL_QUESTION}”</div>
  </div>
  <div class="layout">
    <div>
      <h2>Model Waves — DuckDB Query over RustFS Traces</h2>
      <table id="grain-features">
        <thead>
          <tr><th>Wave</th><th>Model</th><th>No Skill</th><th>With Skill</th><th>Lift</th><th>Token Δ</th></tr>
        </thead>
        <tbody id="grain-body"><tr><td colspan="6">Loading ${opts.jsonFile}...</td></tr></tbody>
      </table>
    </div>
    <aside class="drawer" id="transcript-pane">
      <div class="drawer-title" id="drawer-title">Agent Transcript Comparison</div>
      <div class="arm-card">
        <div class="arm-head"><span class="badge baseline">Without Foundry Skill</span><span id="baseline-score"></span></div>
        <pre class="transcript" id="baseline-transcript">Select a wave row to inspect its transcript.</pre>
      </div>
      <div class="arm-card">
        <div class="arm-head"><span class="badge skill">With Foundry Skill</span><span id="skill-score"></span></div>
        <pre class="transcript" id="skill-transcript"></pre>
      </div>
    </aside>
  </div>
  <div class="footer">
    <span>Data: <a href="./${opts.jsonFile}"><code>${opts.jsonFile}</code></a> written directly to RustFS S3 by DuckDB</span>
    <span>Issue: <a href="${opts.issueUrl}">${opts.evalId}</a> · Grain: <code>(eval_id, wave, model)</code></span>
  </div>
  <script>
    let allRows = [];
    function selectRow(idx) {
      const g = allRows[idx];
      if (!g) return;
      document.querySelectorAll('#grain-body tr').forEach((tr, i) => {
        tr.classList.toggle('active', i === idx);
      });
      document.getElementById('drawer-title').textContent =
        'Wave ' + g.wave + ' · ' + g.model + ' (' + g.eval_id + ')';
      document.getElementById('baseline-score').textContent =
        Math.round(g.baseline_pass_rate * 100) + '% recall';
      document.getElementById('skill-score').textContent =
        Math.round(g.skill_pass_rate * 100) + '% recall';
      document.getElementById('baseline-transcript').textContent = g.baseline_transcript || '(empty)';
      document.getElementById('skill-transcript').textContent = g.skill_transcript || '(empty)';
    }
    fetch('./${opts.jsonFile}')
      .then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then((rows) => {
        allRows = rows;
        const tbody = document.getElementById('grain-body');
        tbody.innerHTML = rows.map((g, idx) => {
          const liftCls = g.ablation_lift_pp > 0 ? 'skill' : 'baseline';
          const liftSign = g.ablation_lift_pp >= 0 ? '+' : '';
          const tokSign = g.token_delta >= 0 ? '+' : '';
          return '<tr data-row="' + idx + '">' +
            '<td>Wave ' + g.wave + '</td>' +
            '<td><code>' + g.model + '</code></td>' +
            '<td>' + Math.round(g.baseline_pass_rate * 100) + '%</td>' +
            '<td>' + Math.round(g.skill_pass_rate * 100) + '%</td>' +
            '<td><span class="badge ' + liftCls + '">' + liftSign + g.ablation_lift_pp + ' pp</span></td>' +
            '<td>' + tokSign + Math.round(g.token_delta) + '</td>' +
            '</tr>';
        }).join('');
        tbody.querySelectorAll('tr').forEach((tr, idx) => {
          tr.addEventListener('click', () => selectRow(idx));
        });
        if (rows.length > 0) selectRow(0);
      })
      .catch((err) => {
        document.getElementById('grain-body').innerHTML =
          '<tr><td colspan="6">Failed to load ${opts.jsonFile}: ' + String(err) + '</td></tr>';
      });
  </script>
</body>
</html>`;
}

test.describe("USC-0015: Automated Skill Ablation & Publishable S3 Eval Review Template", () => {
  test("mints EV-NNNN, tracks model waves over time via DuckDB Parquet snapshot, and publishes S3 review template", async ({
    fj,
    e2eUser,
    page,
  }) => {
    const auth = loadAuthEnv();
    const wiki = loadRepoSpec("wiki");
    const runId = `wave-${crypto.randomBytes(3).toString("hex")}`;
    const skillName = "skills/workflow-dispatch/SKILL.md";

    expect(fs.existsSync(SKILL_PATH)).toBe(true);
    const dagDoc = JSON.parse(fs.readFileSync(DAG_PATH, "utf-8"));
    expect(validateDagV1(dagDoc)).toEqual([]);

    await ensureBucket({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      bucket: RUSTFS_BUCKET,
      publicReadPrefix: "pages",
    });

    // 1. Anchor the eval to a monotonic Forgejo issue number -> EV-NNNN
    const issue = await createTrackingIssue({
      baseUrl: auth.url,
      token: e2eUser.token,
      owner: wiki.owner,
      repo: wiki.name,
      title: `eval: Track ${skillName} ablation across model waves`,
      body: "Issue-anchored monotonic eval tracking baseline vs. skill lift via DuckDB snapshots and S3 review template.",
    });
    const evalId = `EV-${String(issue.number).padStart(4, "0")}`;

    const evalBranch = `eval-${evalId.toLowerCase()}-${runId}`;
    const rosterPath = `evals/${evalId}/models.json`;
    const evalS3Base = `pages/${wiki.owner}/${wiki.name}/evals/${evalId}`;

    // Use live gateway models when AI_GATEWAY_URL + EVAL_MODELS are provided; otherwise deterministic roster
    const liveModels = process.env.AI_GATEWAY_URL
      ? resolveEvalModels().filter((m) => m.kind === "gateway")
      : [];
    const useLive = liveModels.length > 0;

    const wave1Specs: EvalModelSpec[] = useLive
      ? liveModels
      : [
          { id: "model-a", slug: "model-a", kind: "oracle", protocol: "oracle" },
          { id: "model-b", slug: "model-b", kind: "oracle", protocol: "oracle" },
        ];
    const wave2Specs: EvalModelSpec[] = useLive
      ? []
      : [{ id: "model-c", slug: "model-c", kind: "oracle", protocol: "oracle" }];
    const allModelIds = [...wave1Specs, ...wave2Specs].map((m) => m.id);

    // 2. Wave 1: commit initial model roster and publish ATIF artifacts under EV-NNNN/runs/
    await upsertRepoFile({
      baseUrl: auth.url,
      token: e2eUser.token,
      owner: wiki.owner,
      repo: wiki.name,
      branch: evalBranch,
      createBranchFromMain: true,
      filePath: rosterPath,
      content: `${JSON.stringify({ eval_id: evalId, skill: skillName, models: wave1Specs.map((m) => m.id) }, null, 2)}\n`,
      message: `chore(examples): seed ${evalId} wave-1 model roster`,
    });

    for (const spec of wave1Specs) {
      for (const arm of ["baseline", "skill"] as const) {
        const armResult = await runModelArm({
          model: spec,
          arm,
          wave: 1,
          deterministicPass: arm === "skill",
        });
        const atif = buildAblationAtif({ evalId, runId: `${runId}-w1`, skillName, armResult });
        const key = `${evalS3Base}/runs/${runId}-w1/${spec.slug}/${arm}/atif.json`;
        const put = await s3Request({
          endpoint: RUSTFS_ENDPOINT,
          accessKey: RUSTFS_ACCESS_KEY,
          secretKey: RUSTFS_SECRET_KEY,
          method: "PUT",
          pathname: `/${RUSTFS_BUCKET}/${key}`,
          body: JSON.stringify(atif, null, 2),
          contentType: "application/json",
        });
        expect(put.status).toBeLessThan(300);
      }
    }

    // 3. Wave 2 (deterministic mode): add newly released model-c to roster over time
    if (wave2Specs.length > 0) {
      await upsertRepoFile({
        baseUrl: auth.url,
        token: e2eUser.token,
        owner: wiki.owner,
        repo: wiki.name,
        branch: evalBranch,
        filePath: rosterPath,
        content: `${JSON.stringify({ eval_id: evalId, skill: skillName, models: allModelIds }, null, 2)}\n`,
        message: `feat(examples): add model-c to ${evalId} roster`,
      });

      for (const spec of wave2Specs) {
        for (const arm of ["baseline", "skill"] as const) {
          const armResult = await runModelArm({
            model: spec,
            arm,
            wave: 2,
            deterministicPass: true,
          });
          const atif = buildAblationAtif({ evalId, runId: `${runId}-w2`, skillName, armResult });
          const key = `${evalS3Base}/runs/${runId}-w2/${spec.slug}/${arm}/atif.json`;
          const put = await s3Request({
            endpoint: RUSTFS_ENDPOINT,
            accessKey: RUSTFS_ACCESS_KEY,
            secretKey: RUSTFS_SECRET_KEY,
            method: "PUT",
            pathname: `/${RUSTFS_BUCKET}/${key}`,
            body: JSON.stringify(atif, null, 2),
            contentType: "application/json",
          });
          expect(put.status).toBeLessThan(300);
        }
      }
    }

    // 4. Query all runs for EV-NNNN via DuckDB and materialize EV-NNNN.parquet snapshot
    const sqlInit = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "00_init.sql");
    const sqlEvals = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "20_evals.sql");
    const s3Glob = `s3://${RUSTFS_BUCKET}/${evalS3Base}/runs/**/atif.json`;

    const query = `
      SELECT
        agent->>'$.model_name' AS model,
        extra->>'$.ablation_arm' AS arm,
        COUNT(*)::INT AS trials,
        AVG(CASE WHEN CAST(extra->>'$.oracle_passed' AS BOOLEAN) THEN 1.0 ELSE 0.0 END) AS pass_rate,
        AVG(CAST(final_metrics->>'$.total_prompt_tokens' AS DOUBLE) + CAST(final_metrics->>'$.total_completion_tokens' AS DOUBLE)) AS avg_tokens
      FROM read_json(
        '${s3Glob}',
        format = 'auto',
        columns = {agent: 'JSON', final_metrics: 'JSON', extra: 'JSON'}
      )
      GROUP BY 1, 2
      ORDER BY 1, 2;
    `;

    const rawJsonLines = execFileSync(
      "duckdb",
      ["-jsonlines", "-c", `.read ${sqlInit}`, "-c", `.read ${sqlEvals}`, "-c", query],
      { encoding: "utf-8" }
    );
    const rows = rawJsonLines
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((obj) => typeof obj.model === "string" && typeof obj.arm === "string") as unknown as DuckDbAblationRow[];

    expect(rows).toHaveLength(allModelIds.length * 2);

    // Compute DuckDB feature table at the (eval_id, wave, model) grain showing ablation lift
    const grainQuery = `
      WITH base AS (
        SELECT
          extra->>'$.eval_id' AS eval_id,
          CAST(extra->>'$.model_wave' AS INT) AS wave,
          agent->>'$.model_name' AS model,
          extra->>'$.ablation_arm' AS arm,
          COALESCE(CAST(extra->>'$.recall_score' AS DOUBLE), CASE WHEN CAST(extra->>'$.oracle_passed' AS BOOLEAN) THEN 1.0 ELSE 0.0 END) AS passed,
          steps[2]->>'$.message' AS transcript,
          CAST(final_metrics->>'$.total_prompt_tokens' AS DOUBLE)
            + CAST(final_metrics->>'$.total_completion_tokens' AS DOUBLE) AS tokens
        FROM read_json(
          '${s3Glob}',
          format = 'auto',
          columns = {agent: 'JSON', steps: 'JSON[]', final_metrics: 'JSON', extra: 'JSON'}
        )
      )
      SELECT
        eval_id,
        wave,
        model,
        AVG(CASE WHEN arm = 'baseline' THEN passed END) AS baseline_pass_rate,
        AVG(CASE WHEN arm = 'skill' THEN passed END) AS skill_pass_rate,
        ROUND((AVG(CASE WHEN arm = 'skill' THEN passed END) - AVG(CASE WHEN arm = 'baseline' THEN passed END)) * 100.0, 1) AS ablation_lift_pp,
        ROUND(AVG(CASE WHEN arm = 'skill' THEN tokens END) - AVG(CASE WHEN arm = 'baseline' THEN tokens END), 0) AS token_delta,
        MAX(CASE WHEN arm = 'baseline' THEN transcript END) AS baseline_transcript,
        MAX(CASE WHEN arm = 'skill' THEN transcript END) AS skill_transcript
      FROM base
      GROUP BY 1, 2, 3
      ORDER BY 2, 3;
    `;
    const rawGrainLines = execFileSync(
      "duckdb",
      ["-jsonlines", "-c", `.read ${sqlInit}`, "-c", grainQuery],
      { encoding: "utf-8" }
    );
    const grainRows = rawGrainLines
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((obj) => typeof obj.eval_id === "string" && typeof obj.model === "string") as unknown as DuckDbGrainFeatureRow[];

    expect(grainRows).toHaveLength(allModelIds.length);
    for (const g of grainRows) {
      expect(g.ablation_lift_pp).toBeGreaterThanOrEqual(0);
    }

    // Have DuckDB write EV-NNNN.json directly to RustFS S3 (FORMAT JSON, ARRAY true)
    const jsonFile = `${evalId}.json`;
    const jsonKey = `${evalS3Base}/${jsonFile}`;
    execFileSync(
      "duckdb",
      [
        "-c",
        `.read ${sqlInit}`,
        "-c",
        `COPY (${grainQuery.replace(/;\s*$/, "")}) TO 's3://${RUSTFS_BUCKET}/${jsonKey}' (FORMAT JSON, ARRAY true);`,
      ],
      { encoding: "utf-8" }
    );

    // 5. Publish static S3 HTML eval review template that fetches ./EV-NNNN.json directly from RustFS
    const reviewHtml = renderStaticEvalReviewTemplate({
      evalId,
      issueUrl: issue.html_url,
      skillName,
      jsonFile,
      modeLabel: useLive ? "live gateway" : "deterministic fixture",
    });
    const reviewKey = `${evalS3Base}/index.html`;
    const putHtml = await s3Request({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      method: "PUT",
      pathname: `/${RUSTFS_BUCKET}/${reviewKey}`,
      body: reviewHtml,
      contentType: "text/html; charset=utf-8",
    });
    expect(putHtml.status).toBeLessThan(300);

    // 6. Verify static index.html fetches DuckDB's EV-NNNN.json from S3 and renders live in Playwright
    void fj;
    const reviewUrl = `${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}/${reviewKey}`;
    const res = await page.goto(reviewUrl, { waitUntil: "networkidle" });
    expect(res?.status()).toBe(200);
    await expect(page.locator(".pill")).toContainText(evalId);
    await expect(page.locator("#recall-question")).toContainText("uncompressed JSON on ZFS + RustFS");
    await expect(page.locator("#grain-features")).toContainText("+100 pp");
    await expect(page.locator("#skill-transcript")).toContainText("deep-research.yaml");
    for (const modelId of allModelIds) {
      await expect(page.locator("#grain-features")).toContainText(modelId);
    }
    // Click Wave 2 row (if present) and verify the right-hand transcript pane updates
    const rowCount = await page.locator("#grain-body tr").count();
    if (rowCount > 1) {
      await page.locator("#grain-body tr").nth(rowCount - 1).click();
      await expect(page.locator("#drawer-title")).toContainText(allModelIds[allModelIds.length - 1]);
      await page.locator("#grain-body tr").first().click();
    }
    if (process.env.CAPTURE_PROOF_SCREENSHOT === "1") {
      const proofPath = path.join(REPO_ROOT, "docs", "assets", "readme", "eval-ablation-proof.png");
      fs.mkdirSync(path.dirname(proofPath), { recursive: true });
      await page.screenshot({ path: proofPath, fullPage: true });
    }
  });
});
