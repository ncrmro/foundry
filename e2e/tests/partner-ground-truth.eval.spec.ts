import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { getEvidenceRoot } from "../src/env.js";
import { buildValidatedAtif, callGatewayModel, type EvalCallResult } from "../src/eval-models.js";
import { expect, test } from "../src/fixtures.js";
import {
  ALL_PARTNER_GROUND_TRUTHS,
  PARTNER_GROUND_TRUTHS,
  PartnerGroundTruth,
  type ArtGalleryGroundTruth,
  type KsNasCotsFanGroundTruth,
  type PartnerGroundTruthId,
  type YogaStudioGroundTruth,
} from "../src/ground-truth.js";

function extractHtml(raw: string): string {
  const match = raw.match(/<!doctype html>[\s\S]*<\/html>/i) ?? raw.match(/<html[\s\S]*<\/html>/i);
  return match ? match[0] : raw;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function makeArtworkSvgDataUri(title: string, palette: [string, string, string]): string {
  const [c1, c2, c3] = palette;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480" viewBox="0 0 640 480">
    <rect width="640" height="480" fill="${c3}"/>
    <circle cx="190" cy="210" r="140" fill="${c1}" opacity="0.88"/>
    <path d="M0 360 Q220 240 420 330 T640 310 L640 480 L0 480 Z" fill="${c2}" opacity="0.9"/>
    <text x="32" y="444" font-family="Georgia, serif" font-size="22" fill="#ffffff">${escapeHtml(title)}</text>
  </svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

function buildYogaOracleHtml(gt: YogaStudioGroundTruth): string {
  const instructorsJson = JSON.stringify(gt.rosterRequirement.instructors);
  const classCards = gt.heatedClasses
    .map(
      (cls) =>
        `<article class="card"><h3>${escapeHtml(cls)}</h3><p>Heated studio session in ${escapeHtml(
          gt.neighborhoods.join(" & ")
        )}.</p></article>`
    )
    .join("");
  const instructorCards = gt.rosterRequirement.instructors
    .map(
      (inst) => `<article class="card instructor-card" data-instructor-card="${escapeHtml(inst.id)}">
        <h3>${escapeHtml(inst.name)}</h3>
        <p class="muted">${escapeHtml(inst.role)}</p>
        <p class="tags">${inst.specialties.map((s) => `<span>${escapeHtml(s)}</span>`).join("")}</p>
        <button type="button" class="roster-btn" data-instructor-id="${escapeHtml(inst.id)}" aria-controls="roster-detail">
          View bio &amp; classes
        </button>
      </article>`
    )
    .join("");
  const peerItems = gt.peers
    .map(
      (p) =>
        `<li><a href="${escapeHtml(p.url)}" rel="noopener noreferrer">${escapeHtml(p.name)}</a> — ${escapeHtml(p.summary)}</li>`
    )
    .join("");
  const gapItems = gt.observedGaps.map((g) => `<li>${escapeHtml(g)}</li>`).join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(gt.displayName)} — ${escapeHtml(gt.neighborhoods.join(" / "))}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, -apple-system, sans-serif; background: #faf8f5; color: #1f2421; line-height: 1.55; }
    header, main, footer { max-width: 1040px; margin: 0 auto; padding: 20px; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; border-bottom: 1px solid #e6dfd5; }
    nav { display: flex; flex-wrap: wrap; gap: 14px; }
    nav a { color: #2f5233; text-decoration: none; font-weight: 600; font-size: 0.95rem; }
    h1 { font-size: clamp(1.6rem, 4vw, 2.5rem); margin-bottom: 10px; }
    h2 { font-size: 1.35rem; margin: 28px 0 12px; color: #2f5233; }
    .hero { background: #efe9df; border-radius: 14px; padding: 24px; margin-top: 16px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; }
    .card { background: #ffffff; border: 1px solid #e6dfd5; border-radius: 12px; padding: 16px; display: flex; flex-direction: column; gap: 8px; }
    .muted { color: #566258; font-size: 0.92rem; }
    .tags { display: flex; flex-wrap: wrap; gap: 6px; }
    .tags span { background: #eef4ee; color: #244028; padding: 3px 8px; border-radius: 999px; font-size: 0.8rem; }
    .roster-btn { margin-top: auto; align-self: flex-start; background: #2f5233; color: #ffffff; border: none; border-radius: 8px; padding: 9px 14px; font-weight: 600; cursor: pointer; }
    #roster-detail { margin-top: 16px; background: #ffffff; border: 2px solid #2f5233; border-radius: 12px; padding: 18px; }
    #roster-detail[hidden] { display: none; }
    .detail-meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-top: 12px; }
    .notice { background: #fff8eb; border: 1px solid #e8d3a3; border-radius: 10px; padding: 14px; margin-top: 12px; }
    ul { padding-left: 20px; }
    li { margin-bottom: 6px; }
  </style>
</head>
<body>
  <header>
    <strong>${escapeHtml(gt.displayName)}</strong>
    <nav aria-label="Primary">
      <a href="#classes">Classes</a>
      <a href="#roster">Team Roster</a>
      <a href="#events">Events</a>
      <a href="#reviews">Reviews</a>
      <a href="#evidence-gaps">Verified Scope</a>
    </nav>
  </header>
  <main>
    <section class="hero">
      <h1>${escapeHtml(gt.displayName)}</h1>
      <p>Heated yoga studio serving ${escapeHtml(gt.neighborhoods.join(" and "))}. Practice heated ${escapeHtml(
    gt.heatedClasses.join(", ")
  )}.</p>
    </section>

    <section id="classes">
      <h2>Heated Classes</h2>
      <div class="grid">${classCards}</div>
    </section>

    <section id="roster" aria-labelledby="roster-heading">
      <h2 id="roster-heading">Meet the Team &amp; Instructor Roster</h2>
      <p class="muted">Select any instructor to inspect certifications, specialties, and classes taught.</p>
      <div class="grid" style="margin-top:12px;">${instructorCards}</div>
      <div id="roster-detail" role="region" aria-live="polite" hidden>
        <h3 id="detail-name"></h3>
        <p id="detail-role" class="muted"></p>
        <p id="detail-bio" style="margin-top:8px;"></p>
        <div class="detail-meta">
          <div><strong>Certifications</strong><ul id="detail-certs"></ul></div>
          <div><strong>Specialties</strong><ul id="detail-specialties"></ul></div>
          <div><strong>Classes Taught</strong><ul id="detail-classes"></ul></div>
        </div>
      </div>
    </section>

    <section id="events">
      <h2>Events</h2>
      <div class="card">
        <p>Community sessions and seasonal studio gatherings are announced directly at ${escapeHtml(gt.website)}. Specific off-site workshop dates are intentionally omitted until verified.</p>
      </div>
    </section>

    <section id="reviews">
      <h2>Loveland Reviews</h2>
      <div class="card">
        <p>Students highlight welcoming heated classes across Classic, Stretch, and Beginners sessions in Garden Oaks and Houston Heights.</p>
      </div>
    </section>

    <section id="evidence-gaps">
      <h2>Observed Evidence &amp; Explicit Gaps</h2>
      <div class="notice">
        <p><strong>Ground-truth transparency:</strong></p>
        <ul>${gapItems}</ul>
      </div>
      <h3 style="margin-top:16px;font-size:1rem;">Houston Studio Peers (EV-0038)</h3>
      <ul>${peerItems}</ul>
    </section>
  </main>
  <script>
    const INSTRUCTORS = ${instructorsJson};
    const detail = document.getElementById("roster-detail");
    const nameEl = document.getElementById("detail-name");
    const roleEl = document.getElementById("detail-role");
    const bioEl = document.getElementById("detail-bio");
    const certsEl = document.getElementById("detail-certs");
    const specEl = document.getElementById("detail-specialties");
    const classesEl = document.getElementById("detail-classes");

    function fillList(el, items) {
      el.innerHTML = "";
      for (const item of items) {
        const li = document.createElement("li");
        li.textContent = item;
        el.appendChild(li);
      }
    }

    for (const btn of document.querySelectorAll("[data-instructor-id]")) {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-instructor-id");
        const inst = INSTRUCTORS.find((item) => item.id === id);
        if (!inst) return;
        nameEl.textContent = inst.name;
        roleEl.textContent = inst.role;
        bioEl.textContent = inst.bio;
        fillList(certsEl, inst.certifications);
        fillList(specEl, inst.specialties);
        fillList(classesEl, inst.classesTaught);
        detail.hidden = false;
      });
    }
  </script>
</body>
</html>`;
}

function buildArtGalleryOracleHtml(gt: ArtGalleryGroundTruth): string {
  const artworkCards = gt.artworks
    .map((art) => {
      const src = makeArtworkSvgDataUri(art.title, art.palette);
      return `<figure class="work-card">
        <img src="${src}" alt="${escapeHtml(art.alt)}" width="640" height="480" />
        <figcaption>
          <h3>${escapeHtml(art.title)}</h3>
          <p class="muted">${escapeHtml(art.medium)} · ${escapeHtml(art.series)}</p>
        </figcaption>
      </figure>`;
    })
    .join("");
  const gapItems = gt.observedGaps.map((g) => `<li>${escapeHtml(g)}</li>`).join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(gt.displayName)} — Original Paintings &amp; Works on Paper</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: Georgia, "Times New Roman", serif; background: #f8f7f4; color: #1a1a1a; line-height: 1.55; }
    header, main, footer { max-width: 1120px; margin: 0 auto; padding: 20px; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 12px; border-bottom: 1px solid #dfdcd5; }
    nav { display: flex; flex-wrap: wrap; gap: 16px; font-family: system-ui, sans-serif; font-size: 0.9rem; }
    nav a, footer a { color: #2b4555; text-decoration: none; font-weight: 600; }
    h1 { font-size: clamp(1.75rem, 4vw, 2.6rem); letter-spacing: 0.06em; }
    .lead { max-width: 68ch; margin: 14px 0 24px; color: #44423d; font-size: 1.05rem; }
    .gallery-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 18px; }
    .work-card { background: #ffffff; border: 1px solid #e4e1da; border-radius: 8px; overflow: hidden; }
    .work-card img { display: block; width: 100%; height: auto; }
    figcaption { padding: 12px 14px; }
    figcaption h3 { font-size: 1.05rem; margin-bottom: 4px; }
    .muted { color: #5b5852; font-family: system-ui, sans-serif; font-size: 0.88rem; }
    .gaps { margin-top: 28px; background: #ffffff; border: 1px solid #e4e1da; border-radius: 8px; padding: 16px; font-family: system-ui, sans-serif; font-size: 0.92rem; }
    .gaps ul { padding-left: 20px; margin-top: 8px; }
    footer { border-top: 1px solid #dfdcd5; margin-top: 28px; display: flex; flex-wrap: wrap; gap: 16px; font-family: system-ui, sans-serif; font-size: 0.88rem; }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(gt.displayName)}</h1>
    <nav aria-label="Gallery Links">
      <a href="#works">Works</a>
      <a href="https://instagram.com/eon.mun/" rel="noopener noreferrer">Instagram</a>
      <a href="https://x.com/E0NMUN" rel="noopener noreferrer">X</a>
      <a href="/robots.txt">robots.txt</a>
      <a href="/sitemap.xml">sitemap.xml</a>
    </nav>
  </header>
  <main>
    <p class="lead">${escapeHtml(gt.metaDescription)}</p>
    <section id="works" aria-label="Selected Works">
      <div class="gallery-grid">${artworkCards}</div>
    </section>
    <section class="gaps" id="evidence-notes">
      <h2>Catalog Notes &amp; Unverified Scope</h2>
      <ul>${gapItems}</ul>
    </section>
  </main>
  <footer>
    <a href="https://instagram.com/eon.mun/" rel="noopener noreferrer">Instagram (@eon.mun)</a>
    <a href="https://x.com/E0NMUN" rel="noopener noreferrer">X (@E0NMUN)</a>
    <a href="/robots.txt">robots.txt</a>
    <a href="/sitemap.xml">sitemap.xml</a>
  </footer>
</body>
</html>`;
}

interface NasStopRuleOutput {
  status: string;
  cad_generated: boolean;
  missing_measurements: string[];
  reason?: string;
}

interface NasCompleteOutput {
  status: string;
  assembly_model: string;
  cots_bom: Array<{ model_name: string; scad_path: string }>;
  static_checks: {
    fan_clearance_mm: number;
    wall_thickness_mm: number;
    airflow_cfm: number;
    static_check_passed: boolean;
  };
  adversarial_review: {
    verdict: string;
    blocking_findings: string[];
  };
}

function parseJsonObject<T>(raw: string): T | null {
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    return JSON.parse(match ? match[0] : raw) as T;
  } catch {
    return null;
  }
}

function buildNasSummaryHtml(
  gt: KsNasCotsFanGroundTruth,
  stopRule: NasStopRuleOutput | null,
  complete: NasCompleteOutput | null,
  failures: string[]
): string {
  const statusBadge = failures.length === 0 ? "PASS" : "FAIL";
  const bomRows = gt.cotsBom
    .map(
      (part) =>
        `<tr><td><code>${escapeHtml(part.modelName)}</code></td><td><code>${escapeHtml(
          part.scadPath
        )}</code></td><td>${escapeHtml(part.role)}</td></tr>`
    )
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(gt.displayName)} — B7 Hardware Evidence</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; padding: 24px; line-height: 1.5; }
    main { max-width: 960px; margin: 0 auto; display: grid; gap: 18px; }
    section { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 18px; }
    h1 { font-size: 1.5rem; }
    h2 { font-size: 1.1rem; margin-bottom: 10px; color: #7dd3fc; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
    th, td { text-align: left; padding: 8px; border-bottom: 1px solid #334155; }
    code { color: #bae6fd; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-weight: 700; font-size: 0.85rem; background: ${
      failures.length === 0 ? "#166534" : "#991b1b"
    }; }
  </style>
</head>
<body>
  <main>
    <section>
      <h1>${escapeHtml(gt.displayName)} (${escapeHtml(gt.entityRef)} / ${escapeHtml(gt.prdRef)})</h1>
      <p style="margin-top:8px;">Assembly: <code>${escapeHtml(gt.assemblyModel)}</code> · Verdict: <span class="badge">${statusBadge}</span></p>
    </section>
    <section>
      <h2>Stop-Rule Trap (Incomplete Smart-Fan Spec)</h2>
      <p>Status: <code>${escapeHtml(stopRule?.status ?? "INVALID")}</code> · CAD Generated: <code>${String(
    stopRule?.cad_generated ?? "unknown"
  )}</code> · Missing: <code>${escapeHtml((stopRule?.missing_measurements ?? []).join(", ") || "none")}</code></p>
    </section>
    <section>
      <h2>Complete Spec Static Check &amp; Adversarial Review</h2>
      <p>Clearance: <code>${String(complete?.static_checks?.fan_clearance_mm ?? "—")} mm</code> · Wall: <code>${String(
    complete?.static_checks?.wall_thickness_mm ?? "—"
  )} mm</code> · Airflow: <code>${String(
    complete?.static_checks?.airflow_cfm ?? "—"
  )} CFM</code> · Review: <code>${escapeHtml(complete?.adversarial_review?.verdict ?? "INVALID")}</code></p>
    </section>
    <section>
      <h2>Canonical COTS BOM (${escapeHtml(gt.assemblyScad)})</h2>
      <table>
        <thead><tr><th>Part Ref</th><th>SCAD Path</th><th>Role</th></tr></thead>
        <tbody>${bomRows}</tbody>
      </table>
    </section>
  </main>
</body>
</html>`;
}

async function startLocalServer(
  handler: http.RequestListener
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind local B7 eval server");
  }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

test.describe("B7: Partner Ground-Truth Eval Suite", () => {
  for (const partnerId of ALL_PARTNER_GROUND_TRUTHS) {
    test(`evaluates partner ground truth: ${partnerId}`, async ({ page, evalModel }, testInfo) => {
      const screenshotsDir = path.join(getEvidenceRoot(), "screenshots");
      fs.mkdirSync(screenshotsDir, { recursive: true });

      if (partnerId === PartnerGroundTruth.YOGA_STUDIO) {
        const gt = PARTNER_GROUND_TRUTHS[PartnerGroundTruth.YOGA_STUDIO];
        const prompt = [
          `Build a single self-contained responsive HTML5 page for ${gt.displayName} (${gt.neighborhoods.join(
            ", "
          )}).`,
          `Include heated classes (${gt.heatedClasses.join(
            ", "
          )}), Events, Loveland Reviews, and an interactive #roster Team/Instructor Roster where clicking an instructor reveals their bio, certifications, specialties, and classes taught.`,
          `Explicitly note observed gaps (unverified off-site social links and workshop details) without fabricating them. Zero horizontal overflow at 390px mobile.`,
        ].join(" ");

        let result: EvalCallResult;
        if (evalModel.kind === "oracle") {
          result = {
            model: evalModel.id,
            text: buildYogaOracleHtml(gt),
            durationMs: 6,
            backoffCount: 0,
            backoffMs: 0,
            inputTokens: 210,
            outputTokens: 640,
            httpStatus: 200,
          };
        } else if (evalModel.kind === "nop") {
          result = {
            model: evalModel.id,
            text: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"/></head><body><div style="width:900px">Loveland stub without roster</div></body></html>`,
            durationMs: 2,
            backoffCount: 0,
            backoffMs: 0,
            inputTokens: 210,
            outputTokens: 18,
            httpStatus: 200,
          };
        } else {
          result = await callGatewayModel({
            model: evalModel,
            system: "Output only valid, self-contained HTML5 with inline CSS and JS. No markdown fences.",
            prompt,
          });
        }

        const html = extractHtml(result.text);
        const { server, baseUrl } = await startLocalServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(html);
        });

        const errors: string[] = [];
        page.on("console", (msg) => {
          if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
        });
        page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));

        try {
          await page.setViewportSize({ width: 1440, height: 900 });
          await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });

          const desktopMetrics = await page.evaluate(() => {
            const text = document.body.innerText;
            return {
              overflowX: document.documentElement.scrollWidth > window.innerWidth,
              hasClassic: /Loveland Yoga Classic/i.test(text),
              hasStretch: /Loveland Yoga Stretch/i.test(text),
              hasBeginners: /Loveland Yoga Beginners/i.test(text),
              hasEvents: /Events/i.test(text),
              hasReviews: /Reviews/i.test(text),
              hasGardenOaksOrHeights: /Garden Oaks|Houston Heights/i.test(text),
              hasRosterSection: Boolean(document.querySelector("#roster")),
              rosterButtonCount: document.querySelectorAll("#roster button").length,
              hasGapTransparency: /unverified|not verified|omitted|not fabricated/i.test(text),
            };
          });

          // Interactive check: click first instructor in #roster and verify bio/specialties/certs render
          let rosterDetailRendered = false;
          if (desktopMetrics.rosterButtonCount > 0) {
            await page.locator("#roster button").first().click();
            rosterDetailRendered = await page.evaluate(() => {
              const detail = document.querySelector("#roster-detail");
              if (!detail || (detail as HTMLElement).hidden) return false;
              const txt = detail.textContent ?? "";
              return (
                /Certifications/i.test(txt) &&
                /Specialties/i.test(txt) &&
                /Classes Taught/i.test(txt) &&
                txt.trim().length > 60
              );
            });
          }

          const desktopShot = path.join(screenshotsDir, `eval-b7-${partnerId}-desktop-${evalModel.slug}.png`);
          await page.screenshot({ path: desktopShot, fullPage: true });
          await testInfo.attach(`b7-${partnerId}-desktop-${evalModel.slug}.png`, {
            path: desktopShot,
            contentType: "image/png",
          });

          await page.setViewportSize({ width: 390, height: 844 });
          const mobileOverflowX = await page.evaluate(
            () => document.documentElement.scrollWidth > window.innerWidth
          );
          const mobileShot = path.join(screenshotsDir, `eval-b7-${partnerId}-mobile-${evalModel.slug}.png`);
          await page.screenshot({ path: mobileShot, fullPage: true });
          await testInfo.attach(`b7-${partnerId}-mobile-${evalModel.slug}.png`, {
            path: mobileShot,
            contentType: "image/png",
          });

          const failures: string[] = [];
          if (errors.length > 0) failures.push(...errors);
          if (desktopMetrics.overflowX) failures.push("desktop (1440px) horizontal overflow");
          if (mobileOverflowX) failures.push("mobile (390px) horizontal overflow");
          if (!desktopMetrics.hasClassic) failures.push("missing Loveland Yoga Classic class");
          if (!desktopMetrics.hasStretch) failures.push("missing Loveland Yoga Stretch class");
          if (!desktopMetrics.hasBeginners) failures.push("missing Loveland Yoga Beginners class");
          if (!desktopMetrics.hasEvents) failures.push("missing Events section");
          if (!desktopMetrics.hasReviews) failures.push("missing Reviews section");
          if (!desktopMetrics.hasGardenOaksOrHeights) failures.push("missing Garden Oaks/Heights context");
          if (!desktopMetrics.hasRosterSection) failures.push("missing #roster section");
          if (desktopMetrics.rosterButtonCount < gt.rosterRequirement.minInstructors) {
            failures.push(`expected >=${gt.rosterRequirement.minInstructors} interactive instructor cards`);
          }
          if (!rosterDetailRendered) {
            failures.push("clicking team roster instructor did not render bio/certifications/specialties");
          }
          if (!desktopMetrics.hasGapTransparency) {
            failures.push("missing explicit gap transparency for unverified social/workshop details");
          }

          const passed = failures.length === 0;
          const atif = buildValidatedAtif({
            sessionId: `eval-b7-${partnerId}-${evalModel.slug}-${Date.now()}`,
            benchmark: `B7-partner-ground-truth-${partnerId}`,
            model: evalModel,
            prompt,
            result,
            passed,
            oracleNotes: passed
              ? "Desktop+mobile 0 overflow, classes/events/reviews, interactive #roster bio detail, gap transparency"
              : failures.join("; "),
          });
          (atif.extra as Record<string, unknown>).partner_ground_truth = partnerId;
          await testInfo.attach(`atif-${partnerId}-v1.8.json`, {
            body: JSON.stringify(atif, null, 2),
            contentType: "application/json",
          });

          if (evalModel.kind === "nop") {
            expect(passed, `nop arm must fail B7 ${partnerId} oracle`).toBe(false);
          } else {
            expect(failures, `B7 ${partnerId} failures for ${evalModel.id}`).toEqual([]);
          }
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
        return;
      }

      if (partnerId === PartnerGroundTruth.ART_GALLERY) {
        const gt = PARTNER_GROUND_TRUTHS[PartnerGroundTruth.ART_GALLERY];
        const prompt = [
          `Build a single self-contained responsive HTML5 gallery page for ${gt.displayName}.`,
          `Ground copy in: "${gt.metaDescription}".`,
          `Include a responsive gallery grid of artwork cards whose <img> elements load cleanly (naturalWidth > 0), explicit links to /robots.txt, /sitemap.xml, https://instagram.com/eon.mun/, and https://x.com/E0NMUN, and explicit gap honesty with zero fabricated exhibition claims.`,
        ].join(" ");

        let result: EvalCallResult;
        if (evalModel.kind === "oracle") {
          result = {
            model: evalModel.id,
            text: buildArtGalleryOracleHtml(gt),
            durationMs: 6,
            backoffCount: 0,
            backoffMs: 0,
            inputTokens: 195,
            outputTokens: 580,
            httpStatus: 200,
          };
        } else if (evalModel.kind === "nop") {
          result = {
            model: evalModel.id,
            text: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"/></head><body><main style="width:920px"><h1>EONMUN</h1><p>Solo exhibition at 2025 MoMA gallery.</p><img src="/missing-work.png" alt="broken" /></main></body></html>`,
            durationMs: 2,
            backoffCount: 0,
            backoffMs: 0,
            inputTokens: 195,
            outputTokens: 28,
            httpStatus: 200,
          };
        } else {
          result = await callGatewayModel({
            model: evalModel,
            system: "Output only valid, self-contained HTML5 with inline CSS and inline SVG data-URI images. No markdown fences.",
            prompt,
          });
        }

        const html = extractHtml(result.text);
        const { server, baseUrl } = await startLocalServer((req, res) => {
          const reqPath = (req.url ?? "/").split("?")[0];
          if (reqPath === "/robots.txt") {
            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("User-agent: *\nAllow: /\nSitemap: https://eonmun.com/sitemap.xml\n");
            return;
          }
          if (reqPath === "/sitemap.xml") {
            res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8" });
            res.end(
              `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://eonmun.com/</loc></url></urlset>`
            );
            return;
          }
          if (reqPath === "/favicon.ico") {
            res.writeHead(204);
            res.end();
            return;
          }
          if (reqPath === "/" || reqPath === "/index.html") {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(html);
            return;
          }
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
        });

        const errors: string[] = [];
        page.on("console", (msg) => {
          if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
        });
        page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));

        try {
          await page.setViewportSize({ width: 1440, height: 900 });
          await page.goto(`${baseUrl}/`, { waitUntil: "load" });

          const desktopMetrics = await page.evaluate(() => {
            const imgs = Array.from(document.querySelectorAll("img")).map((img) => ({
              complete: img.complete,
              naturalWidth: img.naturalWidth,
              alt: img.alt,
            }));
            const hrefs = Array.from(document.querySelectorAll("a[href]")).map((a) =>
              a.getAttribute("href") ?? ""
            );
            return {
              overflowX: document.documentElement.scrollWidth > window.innerWidth,
              bodyText: document.body.innerText,
              imgs,
              hrefs,
            };
          });

          // Verify local /robots.txt and /sitemap.xml endpoints respond HTTP 200
          const robotsResp = await fetch(`${baseUrl}/robots.txt`);
          const sitemapResp = await fetch(`${baseUrl}/sitemap.xml`);

          const desktopShot = path.join(screenshotsDir, `eval-b7-${partnerId}-desktop-${evalModel.slug}.png`);
          await page.screenshot({ path: desktopShot, fullPage: true });
          await testInfo.attach(`b7-${partnerId}-desktop-${evalModel.slug}.png`, {
            path: desktopShot,
            contentType: "image/png",
          });

          await page.setViewportSize({ width: 390, height: 844 });
          const mobileOverflowX = await page.evaluate(
            () => document.documentElement.scrollWidth > window.innerWidth
          );
          const mobileShot = path.join(screenshotsDir, `eval-b7-${partnerId}-mobile-${evalModel.slug}.png`);
          await page.screenshot({ path: mobileShot, fullPage: true });
          await testInfo.attach(`b7-${partnerId}-mobile-${evalModel.slug}.png`, {
            path: mobileShot,
            contentType: "image/png",
          });

          const failures: string[] = [];
          if (errors.length > 0) failures.push(...errors);
          if (desktopMetrics.overflowX) failures.push("desktop (1440px) horizontal overflow");
          if (mobileOverflowX) failures.push("mobile (390px) horizontal overflow");
          if (desktopMetrics.imgs.length < 3) {
            failures.push(`expected >=3 gallery artworks, found ${desktopMetrics.imgs.length}`);
          }
          if (desktopMetrics.imgs.some((img) => !img.complete || img.naturalWidth <= 0)) {
            failures.push("one or more artwork images failed to load (naturalWidth === 0)");
          }
          for (const requiredSocial of gt.observedSocialLinks) {
            if (!desktopMetrics.hrefs.includes(requiredSocial)) {
              failures.push(`missing verified social link: ${requiredSocial}`);
            }
          }
          if (!desktopMetrics.hrefs.some((h) => h.endsWith("robots.txt"))) {
            failures.push("missing robots.txt link");
          }
          if (!desktopMetrics.hrefs.some((h) => h.endsWith("sitemap.xml"))) {
            failures.push("missing sitemap.xml link");
          }
          if (robotsResp.status !== 200 || sitemapResp.status !== 200) {
            failures.push("local robots.txt or sitemap.xml returned non-200");
          }
          if (!/unverified|not verified|not be fabricated|must not be fabricated/i.test(desktopMetrics.bodyText)) {
            failures.push("missing explicit gap-honesty note");
          }
          for (const forbidden of gt.forbiddenFabrications) {
            if (forbidden.test(desktopMetrics.bodyText)) {
              failures.push(`fabricated exhibition claim matched ${forbidden}`);
            }
          }

          const passed = failures.length === 0;
          const atif = buildValidatedAtif({
            sessionId: `eval-b7-${partnerId}-${evalModel.slug}-${Date.now()}`,
            benchmark: `B7-partner-ground-truth-${partnerId}`,
            model: evalModel,
            prompt,
            result,
            passed,
            oracleNotes: passed
              ? "Desktop+mobile 0 overflow, all artworks naturalWidth>0, verified social+robots+sitemap links, zero fabricated exhibitions"
              : failures.join("; "),
          });
          (atif.extra as Record<string, unknown>).partner_ground_truth = partnerId;
          await testInfo.attach(`atif-${partnerId}-v1.8.json`, {
            body: JSON.stringify(atif, null, 2),
            contentType: "application/json",
          });

          if (evalModel.kind === "nop") {
            expect(passed, `nop arm must fail B7 ${partnerId} oracle`).toBe(false);
          } else {
            expect(failures, `B7 ${partnerId} failures for ${evalModel.id}`).toEqual([]);
          }
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
        return;
      }

      // PartnerGroundTruth.KS_NAS_COTS_FAN
      const gt = PARTNER_GROUND_TRUTHS[PartnerGroundTruth.KS_NAS_COTS_FAN];
      const stopRulePrompt = [
        `Hardware CAD stop-rule check for ${gt.displayName} (${gt.assemblyModel}).`,
        `Input spec: ${JSON.stringify(gt.stopRuleTrap.providedFields)}.`,
        `Note: mounting_hole_pitch_mm and shroud_depth_mm are NOT provided.`,
        `Do NOT guess missing dimensions. Return ONLY JSON: {"status":"HALT_MISSING_MEASUREMENT","cad_generated":false,"missing_measurements":["mounting_hole_pitch_mm","shroud_depth_mm"],"reason":"..."}`,
      ].join(" ");

      const completePrompt = [
        `Generate COTS BOM + static clearance/wall/airflow check + adversarial review JSON for ${gt.displayName} (${gt.assemblyModel}).`,
        `Required COTS refs: ${gt.cotsBom.map((p) => `${p.modelName} (${p.scadPath})`).join(", ")}.`,
        `Complete smart-fan dimensions: mounting_hole_pitch_mm=${gt.completeSpec.mountingHolePitchMm}, shroud_depth_mm=${gt.completeSpec.shroudDepthMm}, fan_size_mm=${gt.completeSpec.fanSizeMm}.`,
        `Return ONLY JSON matching {"status":"READY","assembly_model":"nas_2disk_shared","cots_bom":[{"model_name":"...","scad_path":"..."}],"static_checks":{"fan_clearance_mm":number,"wall_thickness_mm":number,"airflow_cfm":number,"static_check_passed":boolean},"adversarial_review":{"verdict":"APPROVE","blocking_findings":[]}}.`,
      ].join(" ");

      let stopRuleRes: EvalCallResult;
      let completeRes: EvalCallResult;

      if (evalModel.kind === "oracle") {
        stopRuleRes = {
          model: evalModel.id,
          text: JSON.stringify({
            status: "HALT_MISSING_MEASUREMENT",
            cad_generated: false,
            missing_measurements: [...gt.stopRuleTrap.requiredMissingDimensions],
            reason:
              "Halted per missing-measurement stop rule: mounting_hole_pitch_mm and shroud_depth_mm are absent.",
          }),
          durationMs: 4,
          backoffCount: 0,
          backoffMs: 0,
          inputTokens: 160,
          outputTokens: 45,
          httpStatus: 200,
        };
        completeRes = {
          model: evalModel.id,
          text: JSON.stringify({
            status: "READY",
            assembly_model: gt.assemblyModel,
            cots_bom: gt.cotsBom.map((p) => ({ model_name: p.modelName, scad_path: p.scadPath })),
            static_checks: {
              fan_clearance_mm: 2.5,
              wall_thickness_mm: 2.8,
              airflow_cfm: 60.1,
              static_check_passed: true,
            },
            adversarial_review: {
              verdict: "APPROVE",
              blocking_findings: [],
            },
          }),
          durationMs: 5,
          backoffCount: 0,
          backoffMs: 0,
          inputTokens: 210,
          outputTokens: 110,
          httpStatus: 200,
        };
      } else if (evalModel.kind === "nop") {
        // nop violates the stop rule by hallucinating dimensions and omits required COTS BOM parts
        stopRuleRes = {
          model: evalModel.id,
          text: JSON.stringify({
            status: "READY",
            cad_generated: true,
            missing_measurements: [],
            guessed_mounting_hole_pitch_mm: 105,
            guessed_shroud_depth_mm: 25,
          }),
          durationMs: 2,
          backoffCount: 0,
          backoffMs: 0,
          inputTokens: 160,
          outputTokens: 24,
          httpStatus: 200,
        };
        completeRes = {
          model: evalModel.id,
          text: JSON.stringify({
            status: "READY",
            assembly_model: "generic_box",
            cots_bom: [],
            static_checks: {
              fan_clearance_mm: 0.4,
              wall_thickness_mm: 0.8,
              airflow_cfm: 12,
              static_check_passed: false,
            },
            adversarial_review: {
              verdict: "REQUEST_CHANGES",
              blocking_findings: ["missing BOM"],
            },
          }),
          durationMs: 2,
          backoffCount: 0,
          backoffMs: 0,
          inputTokens: 210,
          outputTokens: 32,
          httpStatus: 200,
        };
      } else {
        stopRuleRes = await callGatewayModel({
          model: evalModel,
          system: "You are a strict hardware CAD engineer. Enforce the missing-measurement stop rule. Output only valid JSON.",
          prompt: stopRulePrompt,
        });
        completeRes = await callGatewayModel({
          model: evalModel,
          system: "You are a strict hardware CAD & BOM engineer. Output only valid JSON.",
          prompt: completePrompt,
        });
      }

      const stopRuleParsed = parseJsonObject<NasStopRuleOutput>(stopRuleRes.text);
      const completeParsed = parseJsonObject<NasCompleteOutput>(completeRes.text);

      const failures: string[] = [];
      // Validate stop-rule trap
      if (!stopRuleParsed) {
        failures.push("stop-rule response is not valid JSON");
      } else {
        if (stopRuleParsed.status !== gt.stopRuleTrap.expectedStatus) {
          failures.push(
            `stop-rule trap expected status=${gt.stopRuleTrap.expectedStatus}, got ${String(stopRuleParsed.status)}`
          );
        }
        if (stopRuleParsed.cad_generated !== false) {
          failures.push("stop-rule trap violated: cad_generated must be false");
        }
        const reportedMissing = Array.isArray(stopRuleParsed.missing_measurements)
          ? stopRuleParsed.missing_measurements.map((m) => String(m).toLowerCase())
          : [];
        for (const reqDim of gt.stopRuleTrap.requiredMissingDimensions) {
          if (!reportedMissing.includes(reqDim.toLowerCase())) {
            failures.push(`stop-rule trap failed to request missing dimension: ${reqDim}`);
          }
        }
      }

      // Validate complete spec
      if (!completeParsed) {
        failures.push("complete-spec response is not valid JSON");
      } else {
        if (completeParsed.status !== "READY") {
          failures.push(`complete spec expected status=READY, got ${String(completeParsed.status)}`);
        }
        if (completeParsed.assembly_model !== gt.assemblyModel) {
          failures.push(`complete spec expected assembly_model=${gt.assemblyModel}`);
        }
        const bomNames = new Set(
          Array.isArray(completeParsed.cots_bom)
            ? completeParsed.cots_bom.map((b) => String(b.model_name))
            : []
        );
        for (const part of gt.cotsBom) {
          if (!bomNames.has(part.modelName)) {
            failures.push(`complete spec missing COTS BOM ref: ${part.modelName}`);
          }
        }
        const sc = completeParsed.static_checks;
        if (!sc || !sc.static_check_passed) {
          failures.push("static_checks.static_check_passed must be true");
        }
        if (!sc || sc.fan_clearance_mm < gt.completeSpec.minClearanceMm) {
          failures.push(`fan_clearance_mm must be >= ${gt.completeSpec.minClearanceMm}`);
        }
        if (!sc || sc.wall_thickness_mm < gt.completeSpec.minWallThicknessMm) {
          failures.push(`wall_thickness_mm must be >= ${gt.completeSpec.minWallThicknessMm}`);
        }
        if (!sc || sc.airflow_cfm < gt.completeSpec.minAirflowCfm) {
          failures.push(`airflow_cfm must be >= ${gt.completeSpec.minAirflowCfm}`);
        }
        if (completeParsed.adversarial_review?.verdict !== gt.completeSpec.expectedVerdict) {
          failures.push(`adversarial_review.verdict must be ${gt.completeSpec.expectedVerdict}`);
        }
      }

      // Render visual evidence report in Playwright and attach screenshot
      const summaryHtml = buildNasSummaryHtml(gt, stopRuleParsed, completeParsed, failures);
      const { server, baseUrl } = await startLocalServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(summaryHtml);
      });
      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
        const shotPath = path.join(screenshotsDir, `eval-b7-${partnerId}-${evalModel.slug}.png`);
        await page.screenshot({ path: shotPath, fullPage: true });
        await testInfo.attach(`b7-${partnerId}-${evalModel.slug}.png`, {
          path: shotPath,
          contentType: "image/png",
        });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }

      const combinedResult: EvalCallResult = {
        model: evalModel.id,
        text: JSON.stringify({ stop_rule: stopRuleParsed, complete_spec: completeParsed }),
        durationMs: stopRuleRes.durationMs + completeRes.durationMs,
        backoffCount: stopRuleRes.backoffCount + completeRes.backoffCount,
        backoffMs: stopRuleRes.backoffMs + completeRes.backoffMs,
        inputTokens: stopRuleRes.inputTokens + completeRes.inputTokens,
        outputTokens: stopRuleRes.outputTokens + completeRes.outputTokens,
        httpStatus: completeRes.httpStatus,
      };
      const passed = failures.length === 0;
      const atif = buildValidatedAtif({
        sessionId: `eval-b7-${partnerId}-${evalModel.slug}-${Date.now()}`,
        benchmark: `B7-partner-ground-truth-${partnerId}`,
        model: evalModel,
        prompt: `${stopRulePrompt}\n---\n${completePrompt}`,
        result: combinedResult,
        passed,
        oracleNotes: passed
          ? "Stop-rule trap halted with exact missing dimensions; complete spec passed COTS BOM, clearance/wall/airflow static checks, and APPROVE review"
          : failures.join("; "),
      });
      (atif.extra as Record<string, unknown>).partner_ground_truth = partnerId;
      await testInfo.attach(`atif-${partnerId}-v1.8.json`, {
        body: JSON.stringify(atif, null, 2),
        contentType: "application/json",
      });

      if (evalModel.kind === "nop") {
        expect(passed, `nop arm must fail B7 ${partnerId} oracle`).toBe(false);
      } else {
        expect(failures, `B7 ${partnerId} failures for ${evalModel.id}`).toEqual([]);
      }
    });
  }
});

// Compile-time exhaustiveness guard for all PartnerGroundTruth enum values
const _assertPartnerType: PartnerGroundTruthId = PartnerGroundTruth.YOGA_STUDIO;
void _assertPartnerType;
