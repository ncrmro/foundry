import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBucket, s3Request } from "../../scripts/s3-assets.mjs";
import { validateAtifLeaf } from "../../scripts/validate-atif.mjs";
import { validatePersonaPanelPayload } from "../../scripts/validate-persona-panel.mjs";
import { expect, test } from "../src/fixtures.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const REPORT_TEMPLATE_HTML = fs.readFileSync(
  path.join(REPO_ROOT, "examples", "eval-report", "index.html"),
  "utf-8"
);

const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_BUCKET ?? "foundry";

function sqlEscapeLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

test.describe("Demo: 3-Iteration Parent-DAG Persona Panel RSI Trajectory (DuckDB-Only)", () => {
  test("computes 3-wave workshop->marketing trajectory purely via DuckDB iteration_trajectory() and renders Vega-Lite report", async ({
    page,
  }) => {
    const panelDir = path.join(REPO_ROOT, "examples", "usecases", "persona-panel-review");
    const genDir = path.join(REPO_ROOT, "examples", "usecases", "persona-generator");

    // 1. Validate full bio-grounded persona generator output + Wave 1 & Wave 2 payloads + 3-wave ATIFs
    const genDoc = JSON.parse(fs.readFileSync(path.join(genDir, "generated-personas.json"), "utf-8")) as {
      personas: Array<{ slug: string }>;
    };
    expect(genDoc.personas.length).toBeGreaterThanOrEqual(4);

    const w1Dispatch = JSON.parse(fs.readFileSync(path.join(panelDir, "wave1-dispatch.json"), "utf-8"));
    const w2Dispatch = JSON.parse(fs.readFileSync(path.join(panelDir, "wave2-dispatch.json"), "utf-8"));
    expect(validatePersonaPanelPayload(w1Dispatch)).toEqual([]);
    expect(validatePersonaPanelPayload(w2Dispatch)).toEqual([]);

    const atifFiles = ["wave1-panel.atif.json", "wave2-panel.atif.json", "wave3-panel.atif.json"] as const;
    const atifDocs = atifFiles.map((f) => {
      const doc = JSON.parse(fs.readFileSync(path.join(panelDir, "atif", f), "utf-8"));
      expect(validateAtifLeaf(doc), f).toEqual([]);
      return { name: f, doc };
    });

    // 2. Upload all 3 wave ATIFs to RustFS pages/ and compute EV-0044.json purely in DuckDB
    await ensureBucket({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      bucket: RUSTFS_BUCKET,
      publicReadPrefix: "pages",
    });

    const evalS3Base = "pages/foundry-admin/wiki/evals/EV-0044";
    for (const item of atifDocs) {
      const put = await s3Request({
        endpoint: RUSTFS_ENDPOINT,
        accessKey: RUSTFS_ACCESS_KEY,
        secretKey: RUSTFS_SECRET_KEY,
        method: "PUT",
        pathname: `/${RUSTFS_BUCKET}/${evalS3Base}/runs/${item.name}`,
        body: JSON.stringify(item.doc, null, 2),
        contentType: "application/json",
      });
      expect(put.status).toBeLessThan(300);
    }

    const sqlInit = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "00_init.sql");
    const sqlEvals = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "20_evals.sql");
    const s3Glob = sqlEscapeLiteral(`s3://${RUSTFS_BUCKET}/${evalS3Base}/runs/*.atif.json`);
    const s3Out = sqlEscapeLiteral(`s3://${RUSTFS_BUCKET}/${evalS3Base}/EV-0044.json`);
    const labelsPath = sqlEscapeLiteral(path.join(panelDir, "human-labels.jsonl"));

    const rawOut = execFileSync(
      "duckdb",
      [
        "-jsonlines",
        "-c",
        `.read "${sqlInit}"`,
        "-c",
        `.read "${sqlEvals}"`,
        "-c",
        `COPY (SELECT * FROM iteration_trajectory('${s3Glob}')) TO '${s3Out}' (FORMAT JSON, ARRAY true);`,
        "-c",
        `SELECT * FROM iteration_trajectory('${s3Glob}');`,
        "-c",
        `SELECT * FROM judge_vs_human_calibration('${labelsPath}', '${s3Glob}');`,
      ],
      { encoding: "utf-8" }
    );
    const jsonLines = rawOut
      .trim()
      .split(/\r?\n/)
      .filter((l) => l.trim().startsWith("{"))
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    const trajRows = jsonLines.filter((r) => typeof r.eval_id === "string" && typeof r.wave === "number");
    expect(trajRows).toHaveLength(3);
    expect(Number(trajRows[2].skill_score)).toBeGreaterThan(Number(trajRows[0].skill_score));

    const calRows = jsonLines.filter((r) => typeof r.verdict_agree_rate === "number");
    expect(calRows.length).toBe(1);
    expect(calRows[0].verdict_agree_rate).toBe(1);

    // 3. Publish metadata-driven trajectory config + untouched standardized examples/eval-report/index.html
    const metaPayload = {
      eval_id: "EV-0044",
      mode: "fixture",
      view: "trajectory",
      title: "Report Layout: 3-Iteration Workshop → Marketing RSI Trajectory",
      subtitle:
        "Fixture ATIF-v1.8 traces queried purely via DuckDB iteration_trajectory() over RustFS S3 (WSA-0043 Iter 1 -> Iter 2 -> Iter 3).",
      skill: "persona-panel-review-v1",
      prompt:
        "Generate bio-grounded personas from org/product#27, review staged WSA-0043 studio renders across 3 parent-DAG iterations, and calibrate against human labels.",
      baseline_label: "Prior Iteration",
      treatment_label: "Current Iteration",
      baseline_short: "Prior",
      treatment_short: "Current",
      metric_label: "Panel Score (%)",
      chart_title: "WSA-0043 Panel Score Across Parent-DAG Iterations (%)",
      chart_meta: "Vega-Lite v5 · DuckDB iteration_trajectory() · n=1 fixture per wave",
      data_source: "Data: EV-0044.json (DuckDB iteration_trajectory macro over RustFS ATIF-v1.8)",
    };

    for (const [key, body, contentType] of [
      [`${evalS3Base}/meta.json`, JSON.stringify(metaPayload, null, 2), "application/json"],
      [`${evalS3Base}/index.html`, REPORT_TEMPLATE_HTML, "text/html; charset=utf-8"],
    ] as const) {
      const put = await s3Request({
        endpoint: RUSTFS_ENDPOINT,
        accessKey: RUSTFS_ACCESS_KEY,
        secretKey: RUSTFS_SECRET_KEY,
        method: "PUT",
        pathname: `/${RUSTFS_BUCKET}/${key}`,
        body,
        contentType,
      });
      expect(put.status).toBeLessThan(300);
    }

    // 4. Hard-assert Vega-Lite SVG chart renders + zero 390px mobile overflow + capture screenshot
    await page.setViewportSize({ width: 1200, height: 960 });
    const url = `${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}/${evalS3Base}/index.html?data=EV-0044.json`;
    const res = await page.goto(url, { waitUntil: "networkidle" });
    expect(res?.status()).toBe(200);
    await expect(page.locator("#baseline-arm-label")).toContainText("Prior Iteration");
    await expect(page.locator("#treatment-arm-label")).toContainText("Current Iteration");
    await expect(page.locator("#grain-body tr")).toHaveCount(3);
    await expect(page.locator("#vega-chart svg").first()).toBeVisible({ timeout: 10_000 });

    if (process.env.CAPTURE_PROOF_SCREENSHOT === "1") {
      const outPath = path.join(REPO_ROOT, "docs", "assets", "readme", "persona-panel-demo.png");
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      await page.locator("#report-root").screenshot({ path: outPath });
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(2);
  });
});
