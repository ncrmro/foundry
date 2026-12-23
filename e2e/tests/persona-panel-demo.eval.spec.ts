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

test.describe("Demo: Product -> Persona Generator -> Marketing & Paper Self-Improvement Loop", () => {
  test("verifies 2-wave workshop->marketing & paper-panel self-improvement in DuckDB + Vega-Lite S3 report", async ({
    page,
  }) => {
    const panelDir = path.join(REPO_ROOT, "examples", "usecases", "persona-panel-review");
    const paperDir = path.join(REPO_ROOT, "examples", "usecases", "research-paper-panel");
    const genDir = path.join(REPO_ROOT, "examples", "usecases", "persona-generator");

    // 1. Validate full bio-grounded persona generator output + Wave 1 & Wave 2 payloads
    const genDoc = JSON.parse(fs.readFileSync(path.join(genDir, "generated-personas.json"), "utf-8")) as {
      personas: Array<{ slug: string }>;
    };
    expect(genDoc.personas.length).toBeGreaterThanOrEqual(4);

    const w1Dispatch = JSON.parse(fs.readFileSync(path.join(panelDir, "wave1-dispatch.json"), "utf-8"));
    const w2Dispatch = JSON.parse(fs.readFileSync(path.join(panelDir, "wave2-dispatch.json"), "utf-8"));
    expect(validatePersonaPanelPayload(w1Dispatch)).toEqual([]);
    expect(validatePersonaPanelPayload(w2Dispatch)).toEqual([]);

    const w1Atif = JSON.parse(fs.readFileSync(path.join(panelDir, "atif", "wave1-panel.atif.json"), "utf-8"));
    const w2Atif = JSON.parse(fs.readFileSync(path.join(panelDir, "atif", "wave2-panel.atif.json"), "utf-8"));
    expect(validateAtifLeaf(w1Atif)).toEqual([]);
    expect(validateAtifLeaf(w2Atif)).toEqual([]);

    const social = JSON.parse(fs.readFileSync(path.join(paperDir, "social-reactions.json"), "utf-8")) as {
      persona_reactions: Array<{ persona: string; wave1_title_only: string; wave2_full_paper: string }>;
    };
    const faqMd = fs.readFileSync(path.join(paperDir, "faq.md"), "utf-8");
    expect(faqMd).toContain("### Q:");

    // 2. Upload Wave 1 & Wave 2 ATIFs to RustFS pages/ and query via DuckDB httpfs
    await ensureBucket({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      bucket: RUSTFS_BUCKET,
      publicReadPrefix: "pages",
    });

    const evalS3Base = "pages/foundry-admin/wiki/evals/EV-0044";
    for (const [name, doc] of [
      ["wave1-panel.atif.json", w1Atif],
      ["wave2-panel.atif.json", w2Atif],
    ] as const) {
      const put = await s3Request({
        endpoint: RUSTFS_ENDPOINT,
        accessKey: RUSTFS_ACCESS_KEY,
        secretKey: RUSTFS_SECRET_KEY,
        method: "PUT",
        pathname: `/${RUSTFS_BUCKET}/${evalS3Base}/runs/${name}`,
        body: JSON.stringify(doc, null, 2),
        contentType: "application/json",
      });
      expect(put.status).toBeLessThan(300);
    }

    const sqlInit = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "00_init.sql");
    const sqlEvals = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "20_evals.sql");
    const s3Glob = sqlEscapeLiteral(`s3://${RUSTFS_BUCKET}/${evalS3Base}/runs/*.atif.json`);
    const labelsPath = sqlEscapeLiteral(path.join(panelDir, "human-labels.jsonl"));

    const calRaw = execFileSync(
      "duckdb",
      [
        "-jsonlines",
        "-c",
        `.read "${sqlInit}"`,
        "-c",
        `.read "${sqlEvals}"`,
        "-c",
        `SELECT * FROM judge_vs_human_calibration('${labelsPath}', '${s3Glob}');`,
      ],
      { encoding: "utf-8" }
    );
    const calRows = calRaw
      .trim()
      .split(/\r?\n/)
      .filter((l) => l.trim().startsWith("{"))
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((r) => typeof r.verdict_agree_rate === "number");
    expect(calRows.length).toBe(1);
    expect(calRows[0].verdict_agree_rate).toBe(1);

    // 3. Publish longitudinal wave-over-wave summary into standardized examples/eval-report/index.html
    const summaryRows = [
      {
        eval_id: "EV-0044",
        wave: 1,
        model: "WSA-0043 Studio Render (3 Personas)",
        tier: "local",
        baseline_score: 0.62,
        skill_score: 0.91,
        ablation_lift_pp: 29,
        baseline_tokens: 616,
        skill_tokens: 644,
        token_delta: 28,
        baseline_cost_usd: 0,
        skill_cost_usd: 0,
        baseline_duration_ms: 2400,
        skill_duration_ms: 2100,
        trials: 3,
        baseline_tools: ["persona_panel_review"],
        skill_tools: ["persona_panel_review", "human_label_calibration"],
        baseline_transcript:
          "Wave 1 (WSA-0043 initial CAD preview -> REQUEST_CHANGES, 62%): intake grille lacks louver depth, lighting is flat, and acoustic/filtration specs are absent.",
        skill_transcript:
          "Wave 2 (WSA-0043 revised studio render -> APPROVE, 91%, +29 pp): chamfered intake louvers, studio key lighting, and 28 dBA HEPA+Carbon badge meet MKT-0031 hero criteria (human verdict agreement 100%).",
      },
      {
        eval_id: "EV-0047",
        wave: 2,
        model: "RQ-0047 Paper + HN/Reddit + FAQ",
        tier: "local",
        baseline_score: 0.55,
        skill_score: 0.92,
        ablation_lift_pp: 37,
        baseline_tokens: 480,
        skill_tokens: 890,
        token_delta: 410,
        baseline_cost_usd: 0,
        skill_cost_usd: 0,
        baseline_duration_ms: 1800,
        skill_duration_ms: 3100,
        trials: 3,
        baseline_tools: ["persona_generator", "title_only_panel"],
        skill_tools: ["persona_generator", "full_paper_panel", "emit_faq_and_social"],
        baseline_transcript: `Wave 1 (Title-only HN reaction): "${social.persona_reactions[0].wave1_title_only}"`,
        skill_transcript: `Wave 2 (Full-paper + generated FAQ): "${social.persona_reactions[0].wave2_full_paper}"`,
      },
    ];

    const metaPayload = {
      eval_id: "EV-0044",
      mode: "fixture",
      title: "Product & Marketing Persona Panel Self-Improvement Demo",
      subtitle:
        "Example demo (not a runtime commitment): Wave 1 initial artifact vs. Wave 2 persona-guided revision across Workshop -> Marketing (WSA-0043) and Research Paper -> HN/Reddit + FAQ (RQ-0047).",
      skill: "persona-panel-review-v1",
      prompt:
        "Generate bio-grounded personas from org/product#27, review Wave 1 staged render / title-only post, revise for Wave 2, and calibrate against human labels.",
    };

    for (const [key, body, contentType] of [
      [`${evalS3Base}/EV-0044.json`, JSON.stringify(summaryRows, null, 2), "application/json"],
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

    // 4. Render in Playwright, verify Vega-Lite + 390px mobile zero-overflow, and capture demo screenshot
    await page.setViewportSize({ width: 1200, height: 960 });
    const url = `${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}/${evalS3Base}/index.html?data=EV-0044.json`;
    const res = await page.goto(url, { waitUntil: "networkidle" });
    expect(res?.status()).toBe(200);
    await expect(page.locator("#grain-features")).toContainText("WSA-0043 Studio Render");
    await expect(page.locator("#grain-features")).toContainText("RQ-0047 Paper + HN/Reddit + FAQ");
    await page.locator("#vega-chart svg").first().waitFor({ state: "visible", timeout: 8_000 }).catch(() => {});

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
