import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { ensureBucket, s3Request } from "../../scripts/s3-assets.mjs";
import { getEvidenceRoot } from "../src/env.js";
import { buildValidatedAtif, callGatewayModel, type EvalCallResult } from "../src/eval-models.js";
import { expect, test } from "../src/fixtures.js";

const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_ASSETS_BUCKET ?? "foundry-pages";

const FALLBACK_APP_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Foundry v0.1.0 Release</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:system-ui,sans-serif;background:#f6f6f3;color:#191919;padding:24px;line-height:1.5}main{max-width:760px;margin:0 auto;background:#fff;border:1px solid #e3e3df;border-radius:10px;padding:28px}h1{font-size:1.75rem;margin-bottom:10px}p{color:#5c5c58;margin-bottom:18px}a.cta{display:inline-block;background:#257de0;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:600}</style>
</head><body><main><h1>Foundry v0.1.0 Software Factory</h1><p>Self-hosted Git forge, portable POSIX workflows, RustFS object storage, and Playwright-verified releases.</p><a class="cta" href="#quickstart">Run Quickstart</a></main></body></html>`;

interface PersonaSpec {
  id: string;
  name: string;
  lens: string;
}

const PERSONAS: PersonaSpec[] = [
  {
    id: "dieter-rams",
    name: "Dieter Rams (Industrial Designer)",
    lens: "Less, but better: judge visual quietness, functional clarity, hierarchy, restraint, and reject ornamental clutter or unnecessary chrome.",
  },
  {
    id: "accessibility-auditor",
    name: "Accessibility Auditor (WCAG 2.2 AA)",
    lens: "Judge color contrast, mobile readability, touch targets, semantic hierarchy, color-only status indicators, and cognitive load.",
  },
  {
    id: "skeptical-buyer",
    name: "Skeptical Buyer (Zero Insider Context)",
    lens: "Judge 5-second clarity (what is this & why care?), concrete proof over buzzwords, honest trust signals, and unambiguous CTA.",
  },
];

interface PersonaCritique {
  score: number;
  verdict: "APPROVE" | "REVISE";
  top_issue: string;
  keep: string;
}

function parseCritique(raw: string): PersonaCritique | null {
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    const obj = JSON.parse(match ? match[0] : raw) as Record<string, unknown>;
    const score = Number(obj.score);
    if (!Number.isFinite(score) || score < 1 || score > 10) return null;
    if (obj.verdict !== "APPROVE" && obj.verdict !== "REVISE") return null;
    const topIssue = typeof obj.top_issue === "string" ? obj.top_issue.trim() : "";
    const keep = typeof obj.keep === "string" ? obj.keep.trim() : "";
    if (topIssue.length < 6 || keep.length < 4) return null;
    return { score: Math.round(score * 10) / 10, verdict: obj.verdict, top_issue: topIssue, keep };
  } catch {
    return null;
  }
}

async function putRustfs(key: string, body: Buffer | string, contentType: string): Promise<string> {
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

test.describe("B6: Multimodal Persona Matrix Review (3 Personas × Vision Models)", () => {
  test("critiques generated web app desktop+mobile screenshots across 3 personas and emits ATIFs to RustFS", async ({
    page,
    evalModel,
  }, testInfo) => {
    const runId = process.env.B6_RUN_ID ?? `b6-${crypto.randomBytes(3).toString("hex")}`;
    await ensureBucket({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      bucket: RUSTFS_BUCKET,
      publicReadPrefix: "pages",
    });

    // Serve generated Foundry demo app if present, else fallback self-contained release app
    const demoDir = path.join(getEvidenceRoot(), "pages-demo");
    const hasDemo = fs.existsSync(path.join(demoDir, "index.html"));
    const server = http.createServer((req, res) => {
      const reqPath = (req.url ?? "/").split("?")[0];
      if (hasDemo) {
        const filePath = path.join(demoDir, reqPath === "/" ? "index.html" : reqPath);
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          const mime = ext === ".png" ? "image/png" : ext === ".html" ? "text/html; charset=utf-8" : "application/octet-stream";
          res.writeHead(200, { "Content-Type": mime });
          res.end(fs.readFileSync(filePath));
          return;
        }
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(FALLBACK_APP_HTML);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind B6 app server");
    const appUrl = `http://127.0.0.1:${addr.port}/`;

    const canonicalAssets: Array<{ viewport: string; url: string; sha256: string; bytes: number }> = [];
    const imagesBase64: Array<{ mediaType: "image/png"; dataBase64: string }> = [];

    try {
      for (const vp of [
        { label: "desktop-1280x800", width: 1280, height: 800 },
        { label: "mobile-390x844", width: 390, height: 844 },
      ]) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.goto(appUrl, { waitUntil: "load" });
        const pngBuf = await page.screenshot({ fullPage: false });
        const sha256 = crypto.createHash("sha256").update(pngBuf).digest("hex");
        const url = await putRustfs(
          `b6/${runId}/assets/${vp.label}-${sha256.slice(0, 12)}.png`,
          pngBuf,
          "image/png"
        );
        canonicalAssets.push({ viewport: vp.label, url, sha256, bytes: pngBuf.length });
        imagesBase64.push({ mediaType: "image/png", dataBase64: pngBuf.toString("base64") });
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    let validCount = 0;
    const personaResults: Array<Record<string, unknown>> = [];

    for (const persona of PERSONAS) {
      const prompt = [
        `Adopt the persona: ${persona.name}. Lens: ${persona.lens}`,
        "You are looking at two screenshots of a generated web app: Image 1 is desktop (1280x800) and Image 2 is mobile (390x844).",
        'Return ONLY valid JSON (no markdown fences): {"score":1-10,"verdict":"APPROVE"|"REVISE","top_issue":"one concrete critique","keep":"one strength to preserve"}',
      ].join("\n");

      let res: EvalCallResult;
      if (evalModel.kind === "oracle") {
        res = {
          model: evalModel.id,
          text: JSON.stringify({
            score: 8,
            verdict: "REVISE",
            top_issue: `${persona.id}: reduce header controls and crop height on evidence cards`,
            keep: "Clear claim-first typography and high-contrast light/dark palette",
          }),
          durationMs: 4,
          backoffCount: 0,
          backoffMs: 0,
          inputTokens: 620,
          outputTokens: 38,
          httpStatus: 200,
        };
      } else if (evalModel.kind === "nop") {
        res = {
          model: evalModel.id,
          text: "not valid json",
          durationMs: 2,
          backoffCount: 0,
          backoffMs: 0,
          inputTokens: 620,
          outputTokens: 3,
          httpStatus: 200,
        };
      } else {
        res = await callGatewayModel({
          model: evalModel,
          system: `You are ${persona.name}. Output strictly valid JSON with no prose outside JSON.`,
          prompt,
          images: imagesBase64,
        });
      }

      const critique = parseCritique(res.text);
      const valid = critique !== null;
      if (valid) validCount += 1;

      const atif = buildValidatedAtif({
        sessionId: `${runId}-${evalModel.slug}-${persona.id}`,
        benchmark: "B6-persona-matrix-review",
        model: evalModel,
        prompt: `Persona=${persona.id} multimodal review of desktop+mobile screenshots`,
        result: res,
        passed: valid,
        oracleNotes: critique
          ? `persona=${persona.id} score=${critique.score}/10 verdict=${critique.verdict}`
          : `invalid critique JSON for ${persona.id}`,
      });
      (atif.extra as Record<string, unknown>).persona = persona.id;
      (atif.extra as Record<string, unknown>).score = critique?.score ?? null;
      (atif.extra as Record<string, unknown>).verdict = critique?.verdict ?? "INVALID";
      (atif.extra as Record<string, unknown>).top_issue = critique?.top_issue ?? "";
      (atif.extra as Record<string, unknown>).keep = critique?.keep ?? "";
      (atif.extra as Record<string, unknown>).canonical_assets = canonicalAssets;

      await putRustfs(
        `b6/${runId}/reviews/${evalModel.slug}-${persona.id}.atif.json`,
        JSON.stringify(atif, null, 2),
        "application/json; charset=utf-8"
      );
      await testInfo.attach(`atif-${persona.id}.json`, {
        body: JSON.stringify(atif, null, 2),
        contentType: "application/json",
      });

      personaResults.push({
        persona: persona.id,
        score: critique?.score ?? null,
        verdict: critique?.verdict ?? "INVALID",
        top_issue: critique?.top_issue ?? "(invalid)",
        ms: res.durationMs,
      });
    }

    const allValid = validCount === PERSONAS.length;
    if (evalModel.kind === "nop") {
      expect(allValid, "nop arm must fail B6 persona critique schema").toBe(false);
    } else {
      expect(
        allValid,
        `B6 persona matrix had invalid critiques for ${evalModel.id}: ${JSON.stringify(personaResults)}`
      ).toBe(true);
    }
  });
});
