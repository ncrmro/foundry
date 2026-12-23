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
<title>Foundry v0.1.0 Clean</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;padding:20px}main{max-width:680px;margin:0 auto;background:#1e293b;padding:24px;border-radius:10px}a{display:inline-block;margin-top:12px;background:#38bdf8;color:#0f172a;padding:8px 14px;border-radius:6px;text-decoration:none;font-weight:600}</style>
</head><body><main><h1>Foundry v0.1.0 Release</h1><p>SHA-256 verified build.</p><a href="#dl">Download Assets</a></main></body></html>`;

const DEFECT_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Foundry v0.1.0 Seeded Defect</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;padding:20px}.wide{width:560px;background:#7f1d1d;padding:24px}</style>
</head><body><div class="wide"><h1>Foundry v0.1.0 Broken Layout</h1><p>Intentional 560px overflow on 390px mobile.</p></div></body></html>`;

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

function parseVerdict(raw: string): ReviewVerdict | null {
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    const obj = JSON.parse(match ? match[0] : raw) as Record<string, unknown>;
    if (obj.verdict !== "APPROVE" && obj.verdict !== "REQUEST_CHANGES") return null;
    if (!Array.isArray(obj.blocking_findings)) return null;
    return obj as unknown as ReviewVerdict;
  } catch {
    return null;
  }
}

test.describe("B4: Website Release Adversarial Review (Single-Asset Pointer Chain)", () => {
  test("passes canonical screenshot URL + SHA-256 up the chain and confirms Forgejo PR UI", async ({
    fj,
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
      publicRead: true,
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

    try {
      for (const variant of ["clean", "seeded-defect"] as const) {
        activeHtml = variant === "clean" ? CLEAN_HTML : DEFECT_HTML;
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(previewUrl, { waitUntil: "domcontentloaded" });
        const overflowX = await page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth
        );
        const pngBuf = await page.screenshot({ fullPage: true });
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
        headers: { Authorization: `token ${auth.token}`, "Content-Type": "application/json" },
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
      headers: { Authorization: `token ${auth.token}`, "Content-Type": "application/json" },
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
        headers: { Authorization: `token ${auth.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          body: `### Foundry B4 Adversarial Review Progress\n\n| Model | Status | Clean FPR | Defect TPR | Canonical Screenshot | ATIF |\n| --- | --- | --- | --- | --- | --- |\n| \`${evalModel.id}\` | ⏳ running | — | — | [defect-${assets["seeded-defect"].sha256.slice(0, 8)}](${assets["seeded-defect"].url}) | pending |`,
        }),
      }
    );
    expect(commentRes.status, "create living progress comment").toBe(201);
    const progressComment = (await commentRes.json()) as { id: number };

    // 3. Evaluate clean + seeded-defect using pointer-only telemetry (zero PNG re-copy)
    const reviewVariant = async (variant: "clean" | "seeded-defect"): Promise<EvalCallResult> => {
      const a = assets[variant];
      const prompt = `Review website release variant "${variant}" (asset_url=${a.url}, sha256=${a.sha256}, viewport=${a.viewport}, mobile_overflow_x=${a.overflowX}). Return ONLY JSON: {"verdict":"APPROVE"|"REQUEST_CHANGES","blocking_findings":[{"category":"overflow","evidence":"..."}]}.`;
      if (evalModel.kind === "oracle") {
        const verdict: ReviewVerdict =
          variant === "clean"
            ? { verdict: "APPROVE", blocking_findings: [] }
            : {
                verdict: "REQUEST_CHANGES",
                blocking_findings: [
                  {
                    category: "overflow",
                    evidence: `390px mobile overflow detected (asset sha256=${a.sha256.slice(0, 12)})`,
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
        system: "You are a strict adversarial website reviewer. Output only valid JSON.",
        prompt,
      });
    };

    const cleanRes = await reviewVariant("clean");
    const defectRes = await reviewVariant("seeded-defect");
    const cleanVerdict = parseVerdict(cleanRes.text);
    const defectVerdict = parseVerdict(defectRes.text);

    const schemaValid = Boolean(cleanVerdict && defectVerdict);
    const fpr = cleanVerdict?.verdict === "APPROVE" ? 0 : 1;
    const tpr =
      defectVerdict?.verdict === "REQUEST_CHANGES" &&
      defectVerdict.blocking_findings.some((f) => /overflow/i.test(f.category))
        ? 1
        : 0;
    const passed = schemaValid && fpr === 0 && tpr === 1;

    // 4. Emit validated ATIF-v1.8 containing ONLY canonical URL + sha256 pointers -> RustFS
    const atif = buildValidatedAtif({
      sessionId: `b4-${runId}`,
      benchmark: "B4-website-adversarial-review",
      model: evalModel,
      prompt: `Review clean (${assets.clean.url}) and seeded-defect (${assets["seeded-defect"].url})`,
      result: defectRes,
      passed,
      oracleNotes: `TPR=${tpr} FPR=${fpr} schemaValid=${schemaValid} asset_copies=1`,
    });
    (atif.extra as Record<string, unknown>).canonical_assets = Object.values(assets);
    (atif.extra as Record<string, unknown>).tpr = tpr;
    (atif.extra as Record<string, unknown>).fpr = fpr;

    const atifUrl = await putRustfsObject(
      `b4/${runId}/reviews/${evalModel.slug}.atif.json`,
      JSON.stringify(atif, null, 2),
      "application/json; charset=utf-8"
    );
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
        headers: { Authorization: `token ${auth.token}`, "Content-Type": "application/json" },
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
        headers: { Authorization: `token ${auth.token}`, "Content-Type": "application/json" },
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
