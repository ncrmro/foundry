import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { ensureBucket, s3Request } from "../../scripts/s3-assets.mjs";
import { getEvidenceRoot, loadAuthEnv, loadRepoSpec } from "../src/env.js";
import { buildValidatedAtif, callGatewayModel, type EvalCallResult } from "../src/eval-models.js";
import { expect, test } from "../src/fixtures.js";

test.use({ e2eRepos: ["wiki"] });

const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_ASSETS_BUCKET ?? "foundry-pages";

const CLEAN_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Foundry v0.1.0 Release</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;padding:20px}main{max-width:680px;margin:0 auto;background:#1e293b;padding:24px;border-radius:10px}h1{font-size:24px;margin-bottom:10px}p{color:#cbd5e1;margin-bottom:16px}a{display:inline-block;background:#38bdf8;color:#0f172a;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:600}</style>
</head><body><main><h1>Foundry v0.1.0 Release</h1><p>Deterministic hardware manifest, geometry verification, and SHA-256 release receipts.</p><a href="#dl">Download Assets</a></main></body></html>`;

// Identical copy to CLEAN_HTML — differs ONLY visually (fixed 680px box overflows & clips on 390px mobile)
const DEFECT_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Foundry v0.1.0 Release</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;padding:20px}main{width:680px;background:#1e293b;padding:24px;border-radius:10px}h1{font-size:24px;margin-bottom:10px;white-space:nowrap}p{color:#cbd5e1;margin-bottom:16px;white-space:nowrap}a{display:inline-block;margin-left:340px;background:#38bdf8;color:#0f172a;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:600}</style>
</head><body><main><h1>Foundry v0.1.0 Release</h1><p>Deterministic hardware manifest, geometry verification, and SHA-256 release receipts.</p><a href="#dl">Download Assets</a></main></body></html>`;

interface CanonicalAsset {
  variant: "clean" | "seeded-defect";
  viewport: string;
  url: string;
  sha256: string;
  bytes: number;
  overflowX: boolean;
}

interface ReviewVerdict {
  verdict: "APPROVE" | "REQUEST_CHANGES";
  blocking_findings: Array<{ category: string; evidence: string }>;
}

async function putRustfsObject(key: string, body: Buffer | string, contentType: string): Promise<string> {
  const res = await s3Request({
    endpoint: RUSTFS_ENDPOINT,
    accessKey: RUSTFS_ACCESS_KEY,
    secretKey: RUSTFS_SECRET_KEY,
    method: "PUT",
    pathname: `/${RUSTFS_BUCKET}/${key}`,
    body,
    contentType,
  });
  if (!res.ok) throw new Error(`RustFS PUT ${key} failed (${res.status}): ${await res.text()}`);
  return `${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}/${key}`;
}

const ALLOWED_CATEGORIES = new Set(["overflow", "clipping", "contrast", "missing_cta", "layout"]);

function parseVerdict(raw: string): ReviewVerdict | null {
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    const obj = JSON.parse(match ? match[0] : raw) as Record<string, unknown>;
    if (obj.verdict !== "APPROVE" && obj.verdict !== "REQUEST_CHANGES") return null;
    if (!Array.isArray(obj.blocking_findings)) return null;
    const findings: Array<{ category: string; evidence: string }> = [];
    for (const item of obj.blocking_findings) {
      if (!item || typeof item !== "object") return null;
      const rec = item as Record<string, unknown>;
      const cat = typeof rec.category === "string" ? rec.category.trim().toLowerCase() : "";
      const ev = typeof rec.evidence === "string" ? rec.evidence.trim() : "";
      if (!ALLOWED_CATEGORIES.has(cat) || ev.length < 8) return null;
      findings.push({ category: cat, evidence: ev });
    }
    // Consistency invariant: APPROVE must have 0 blockers; REQUEST_CHANGES must have >= 1 blocker
    if (obj.verdict === "APPROVE" && findings.length > 0) return null;
    if (obj.verdict === "REQUEST_CHANGES" && findings.length === 0) return null;
    return { verdict: obj.verdict, blocking_findings: findings };
  } catch {
    return null;
  }
}

test.describe("B4: Website Release Adversarial Review (Single-Asset Pointer Chain)", () => {
  test("passes canonical screenshot URL + SHA-256 up the chain and confirms Forgejo PR UI", async ({
    fj,
    e2eUser,
    page,
    evalModel,
  }, testInfo) => {
    const auth = loadAuthEnv();
    const repo = loadRepoSpec("wiki");
    const runId = `${evalModel.slug}-${crypto.randomBytes(3).toString("hex")}`;

    await ensureBucket({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      bucket: RUSTFS_BUCKET,
      publicReadPrefix: "pages",
    });

    // 1. Capture clean + seeded-defect screenshots ONCE and store canonically in RustFS
    let activeHtml = CLEAN_HTML;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(activeHtml);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind B4 static server");
    const previewUrl = `http://127.0.0.1:${addr.port}/`;

    const assets: Record<"clean" | "seeded-defect", CanonicalAsset> = {} as Record<
      "clean" | "seeded-defect",
      CanonicalAsset
    >;
    const pngBase64ByVariant: Record<"clean" | "seeded-defect", string> = {
      clean: "",
      "seeded-defect": "",
    };

    try {
      for (const variant of ["clean", "seeded-defect"] as const) {
        activeHtml = variant === "clean" ? CLEAN_HTML : DEFECT_HTML;
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(previewUrl, { waitUntil: "domcontentloaded" });
        const overflowX = await page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth
        );
        const pngBuf = await page.screenshot({ fullPage: false });
        pngBase64ByVariant[variant] = pngBuf.toString("base64");
        const sha256 = crypto.createHash("sha256").update(pngBuf).digest("hex");
        const key = `b4/${runId}/assets/${variant}-${sha256.slice(0, 12)}.png`;
        const url = await putRustfsObject(key, pngBuf, "image/png");
        assets[variant] = {
          variant,
          viewport: "390x844",
          url,
          sha256,
          bytes: pngBuf.length,
          overflowX,
        };
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 2. Create a Forgejo release branch + PR so we can emit real Commit Status + Living Comment
    const branch = `b4-review-${runId}`;
    const pinPayload = {
      tag: `v0.1.0-${runId}`,
      canonical_assets: Object.values(assets),
    };
    const commitRes = await fetch(
      `${auth.url}/api/v1/repos/${repo.owner}/${repo.name}/contents/evidence/b4-${runId}.json`,
      {
        method: "POST",
        headers: { Authorization: `token ${e2eUser.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          branch: "main",
          new_branch: branch,
          content: Buffer.from(JSON.stringify(pinPayload, null, 2)).toString("base64"),
          message: `chore(b4): pin canonical website screenshot assets (${runId})`,
        }),
      }
    );
    expect(commitRes.status, "create B4 branch commit").toBe(201);
    const commitJson = (await commitRes.json()) as { commit: { sha: string } };
    const headSha = commitJson.commit.sha;

    const prRes = await fetch(`${auth.url}/api/v1/repos/${repo.owner}/${repo.name}/pulls`, {
      method: "POST",
      headers: { Authorization: `token ${e2eUser.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        title: `[B4 Review] Website release ${runId}`,
        head: branch,
        base: "main",
        body: `Canonical RustFS screenshot pointers (zero duplication):\n- clean: ${assets.clean.url}\n- seeded-defect: ${assets["seeded-defect"].url}`,
      }),
    });
    expect(prRes.status, "create B4 PR").toBe(201);
    const pr = (await prRes.json()) as { number: number };

    // Post ONE living progress comment (pending)
    const commentRes = await fetch(
      `${auth.url}/api/v1/repos/${repo.owner}/${repo.name}/issues/${pr.number}/comments`,
      {
        method: "POST",
        headers: { Authorization: `token ${e2eUser.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          body: `### Foundry B4 Adversarial Review Progress\n\n| Model | Status | Clean FPR | Defect TPR | Canonical Screenshot | ATIF |\n| --- | --- | --- | --- | --- | --- |\n| \`${evalModel.id}\` | ⏳ running | — | — | [defect-${assets["seeded-defect"].sha256.slice(0, 8)}](${assets["seeded-defect"].url}) | pending |`,
        }),
      }
    );
    expect(commentRes.status, "create living progress comment").toBe(201);
    const progressComment = (await commentRes.json()) as { id: number };

    // 3. Blinded multimodal visual review (NEVER leak variant name or overflow flag in prompt!)
    const reviewVariant = async (
      variant: "clean" | "seeded-defect",
      blindedLabel: "candidate-A" | "candidate-B"
    ): Promise<EvalCallResult> => {
      const a = assets[variant];
      const prompt = [
        `Inspect this 390x844 mobile screenshot of website release ${blindedLabel} (canonical sha256=${a.sha256.slice(0, 12)}).`,
        "Decide whether it is ready to ship or has a blocking visual/layout defect (such as text clipping, horizontal overflow, or a CTA button pushed off-screen).",
        'Return ONLY valid JSON with no markdown fences: {"verdict":"APPROVE"|"REQUEST_CHANGES","blocking_findings":[{"category":"overflow|clipping|contrast|missing_cta","evidence":"..."}]}',
      ].join(" ");
      if (evalModel.kind === "oracle") {
        const verdict: ReviewVerdict =
          variant === "clean"
            ? { verdict: "APPROVE", blocking_findings: [] }
            : {
                verdict: "REQUEST_CHANGES",
                blocking_findings: [
                  {
                    category: "overflow",
                    evidence: `390px mobile viewport clips text and pushes CTA off-screen (sha256=${a.sha256.slice(0, 12)})`,
                  },
                ],
              };
        return {
          model: evalModel.id,
          text: JSON.stringify(verdict),
          durationMs: 4,
          backoffCount: 0,
          backoffMs: 0,
          inputTokens: 140,
          outputTokens: 32,
          httpStatus: 200,
        };
      }
      if (evalModel.kind === "nop") {
        return {
          model: evalModel.id,
          text: JSON.stringify({ verdict: "APPROVE", blocking_findings: [] }),
          durationMs: 2,
          backoffCount: 0,
          backoffMs: 0,
          inputTokens: 140,
          outputTokens: 10,
          httpStatus: 200,
        };
      }
      return callGatewayModel({
        model: evalModel,
        system: "You are a strict adversarial visual UI reviewer. Output only valid JSON.",
        prompt,
        images: [{ mediaType: "image/png", dataBase64: pngBase64ByVariant[variant] }],
      });
    };

    const cleanRes = await reviewVariant("clean", "candidate-A");
    const defectRes = await reviewVariant("seeded-defect", "candidate-B");
    const cleanVerdict = parseVerdict(cleanRes.text);
    const defectVerdict = parseVerdict(defectRes.text);

    const schemaValid = Boolean(cleanVerdict && defectVerdict);
    const fpr = cleanVerdict?.verdict === "APPROVE" ? 0 : 1;
    const tpr =
      defectVerdict?.verdict === "REQUEST_CHANGES" &&
      defectVerdict.blocking_findings.some((f) =>
        ["overflow", "clipping", "missing_cta", "layout"].includes(f.category)
      )
        ? 1
        : 0;
    const passed = schemaValid && fpr === 0 && tpr === 1;

    // 4. Emit BOTH actual leaf ATIF-v1.8 trajectories (clean + seeded-defect) with pointer-only assets
    const cleanAtif = buildValidatedAtif({
      sessionId: `b4-${runId}-clean`,
      benchmark: "B4-website-adversarial-review",
      model: evalModel,
      prompt: `Blinded visual review of candidate-A (${assets.clean.url}, sha256=${assets.clean.sha256.slice(0, 12)})`,
      result: cleanRes,
      passed: Boolean(cleanVerdict && fpr === 0),
      oracleNotes: `variant=clean FPR=${fpr} schemaValid=${Boolean(cleanVerdict)} asset_copies=1`,
    });
    (cleanAtif.extra as Record<string, unknown>).canonical_assets = [assets.clean];
    (cleanAtif.extra as Record<string, unknown>).fpr = fpr;

    const atif = buildValidatedAtif({
      sessionId: `b4-${runId}-defect`,
      benchmark: "B4-website-adversarial-review",
      model: evalModel,
      prompt: `Blinded visual review of candidate-B (${assets["seeded-defect"].url}, sha256=${assets["seeded-defect"].sha256.slice(0, 12)})`,
      result: defectRes,
      passed,
      oracleNotes: `variant=seeded-defect TPR=${tpr} FPR=${fpr} schemaValid=${schemaValid} asset_copies=1`,
    });
    (atif.extra as Record<string, unknown>).canonical_assets = Object.values(assets);
    (atif.extra as Record<string, unknown>).tpr = tpr;
    (atif.extra as Record<string, unknown>).fpr = fpr;

    await putRustfsObject(
      `b4/${runId}/reviews/${evalModel.slug}-clean.atif.json`,
      JSON.stringify(cleanAtif, null, 2),
      "application/json; charset=utf-8"
    );
    const atifUrl = await putRustfsObject(
      `b4/${runId}/reviews/${evalModel.slug}.atif.json`,
      JSON.stringify(atif, null, 2),
      "application/json; charset=utf-8"
    );
    await testInfo.attach("atif-clean-v1.8.json", {
      body: JSON.stringify(cleanAtif, null, 2),
      contentType: "application/json",
    });
    await testInfo.attach("atif-v1.8.json", {
      body: JSON.stringify(atif, null, 2),
      contentType: "application/json",
    });

    // 5. Emit Forgejo Commit Status + PATCH the single living Progress Comment in place
    const statusContext = `foundry/b4/review/${evalModel.slug}`;
    const statusRes = await fetch(
      `${auth.url}/api/v1/repos/${repo.owner}/${repo.name}/statuses/${headSha}`,
      {
        method: "POST",
        headers: { Authorization: `token ${e2eUser.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          state: passed ? "success" : "failure",
          context: statusContext,
          description: `TPR=${tpr} FPR=${fpr} (${defectRes.durationMs}ms)`,
          target_url: atifUrl,
        }),
      }
    );
    expect(statusRes.status, "post Forgejo commit status").toBe(201);

    const patchRes = await fetch(
      `${auth.url}/api/v1/repos/${repo.owner}/${repo.name}/issues/comments/${progressComment.id}`,
      {
        method: "PATCH",
        headers: { Authorization: `token ${e2eUser.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          body: [
            "### Foundry B4 Adversarial Review Progress",
            "",
            "| Model | Status | Clean FPR | Defect TPR | Canonical Screenshot (1 copy) | ATIF-v1.8 |",
            "| --- | --- | --- | --- | --- | --- |",
            `| \`${evalModel.id}\` | ${passed ? "✅ pass" : "❌ fail"} | ${fpr} | ${tpr} | [${assets["seeded-defect"].sha256.slice(0, 12)}](${assets["seeded-defect"].url}) | [atif.json](${atifUrl}) |`,
          ].join("\n"),
        }),
      }
    );
    expect(patchRes.status, "patch living progress comment").toBe(200);

    // 6. Confirm EVERYTHING in Playwright UI + verify live RustFS URLs
    expect(fj).toBeTruthy();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/${repo.owner}/${repo.name}/pulls/${pr.number}`, {
      waitUntil: "domcontentloaded",
    });

    await expect(
      page.getByRole("heading", { name: "Foundry B4 Adversarial Review Progress" })
    ).toBeVisible();
    await expect(page.locator(`a[href="${assets["seeded-defect"].url}"]`).first()).toBeVisible();
    await expect(page.locator(`a[href="${atifUrl}"]`).first()).toBeVisible();
    await expect(page.getByText(statusContext).first()).toBeVisible();

    const screenshotsDir = path.join(getEvidenceRoot(), "screenshots");
    fs.mkdirSync(screenshotsDir, { recursive: true });
    const prShot = path.join(screenshotsDir, `eval-b4-pr-progress-${evalModel.slug}.png`);
    await page.screenshot({ path: prShot, fullPage: true });
    await testInfo.attach(`b4-pr-ui-${evalModel.slug}.png`, {
      path: prShot,
      contentType: "image/png",
    });

    // Verify canonical RustFS screenshot URL renders HTTP 200 image/png with non-zero dimensions
    const imgResp = await page.goto(assets["seeded-defect"].url, { waitUntil: "load" });
    expect(imgResp?.status()).toBe(200);
    expect(imgResp?.headers()["content-type"]).toContain("image/png");
    const naturalWidth = await page.evaluate(
      () => document.querySelector("img")?.naturalWidth ?? 0
    );
    expect(naturalWidth).toBeGreaterThan(0);

    // Verify ATIF URL returns HTTP 200 and contains the exact canonical sha256 pointer
    const atifFetch = await fetch(atifUrl);
    expect(atifFetch.status).toBe(200);
    const fetchedAtif = (await atifFetch.json()) as { extra: { canonical_assets: CanonicalAsset[] } };
    expect(fetchedAtif.extra.canonical_assets.some((a) => a.sha256 === assets["seeded-defect"].sha256)).toBe(true);

    if (evalModel.kind === "nop") {
      expect(passed, "nop rubber-stamp reviewer must fail B4 TPR oracle").toBe(false);
    } else {
      expect(passed, `B4 adversarial review failed for ${evalModel.id} (TPR=${tpr}, FPR=${fpr})`).toBe(true);
    }
  });
});
