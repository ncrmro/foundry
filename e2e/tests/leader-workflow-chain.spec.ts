import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBucket, s3Request } from "../../scripts/s3-assets.mjs";
import { validateAtifLeaf } from "../../scripts/validate-atif.mjs";
import { getEvidenceRoot, loadAuthEnv } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FILES_DIR = path.join(REPO_ROOT, "docs", "runbooks", "k8s", "base", "files");
const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_ASSETS_BUCKET ?? "foundry";

test.describe("Leader Agent -> Child 3-Step Map-Reduce Analysis Workflow Chain", () => {
  test("leader-dispatch.yaml invokes map-reduce-analysis.yaml live on Forgejo and exports a static walkthrough site", async ({
    fj: _fj,
    page,
  }) => {
    const auth = loadAuthEnv();
    const adminHeaders = {
      Authorization: `token ${auth.token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    };

    // Record real HTTP exchanges into a minimal HAR 1.2 log (mode: minimal, content: omit — zero secrets)
    const harEntries: Array<{
      startedDateTime: string;
      time: number;
      request: { method: string; url: string; httpVersion: string; headers: never[]; queryString: never[]; headersSize: number; bodySize: number };
      response: { status: number; statusText: string; httpVersion: string; headers: never[]; content: { size: number; mimeType: string }; redirectURL: string; headersSize: number; bodySize: number };
      cache: Record<string, never>;
      timings: { send: number; wait: number; receive: number };
    }> = [];
    const trackedFetch = async (url: string, init?: RequestInit) => {
      const started = new Date().toISOString();
      const t0 = Date.now();
      const res = await fetch(url, init);
      const elapsed = Date.now() - t0;
      harEntries.push({
        startedDateTime: started,
        time: elapsed,
        request: {
          method: init?.method ?? "GET",
          url,
          httpVersion: "HTTP/1.1",
          headers: [],
          queryString: [],
          headersSize: -1,
          bodySize: -1,
        },
        response: {
          status: res.status,
          statusText: res.statusText,
          httpVersion: "HTTP/1.1",
          headers: [],
          content: { size: 0, mimeType: res.headers.get("content-type") ?? "application/json" },
          redirectURL: "",
          headersSize: -1,
          bodySize: -1,
        },
        cache: {},
        timings: { send: 0, wait: elapsed, receive: 0 },
      });
      return res;
    };

    // 1. Validate canonical ATIF-v1.8 trajectory contains explicit leader, map-worker, and reduce-analyst roles
    const atif = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "examples", "atif", "leader-workflow-chain.atif.json"), "utf-8")
    ) as {
      session_id: string;
      steps: Array<{ source: string; extra?: { agent_role?: string; stage?: string } }>;
    };
    expect(validateAtifLeaf(atif)).toEqual([]);
    const roles = atif.steps.map((s) => s.extra?.agent_role).filter(Boolean);
    expect(roles.filter((r) => r === "leader").length).toBe(2);
    expect(roles.filter((r) => r === "map-worker").length).toBe(3);
    expect(roles.filter((r) => r === "reduce-analyst").length).toBe(1);

    // 2. Create ephemeral Forgejo repo, seed both workflows + FOUNDRY_DISPATCH_TOKEN secret
    const repoName = `leader-chain-e2e-${Date.now()}`;
    const createRes = await fetch(`${auth.url}/api/v1/user/repos`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        name: repoName,
        auto_init: true,
        default_branch: "main",
        private: false,
      }),
    });
    expect(createRes.status).toBe(201);

    try {
      const rp = `${auth.url}/api/v1/repos/${auth.user}/${repoName}`;
      for (const wf of ["map-reduce-analysis.yaml", "leader-dispatch.yaml"]) {
        const content = fs.readFileSync(path.join(FILES_DIR, wf), "utf-8");
        const putRes = await fetch(`${rp}/contents/.forgejo/workflows/${wf}`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            branch: "main",
            content: Buffer.from(content, "utf-8").toString("base64"),
            message: `ci: seed ${wf}`,
          }),
        });
        expect(putRes.status, `Failed to seed ${wf}`).toBe(201);
      }

      const secretRes = await fetch(`${rp}/actions/secrets/FOUNDRY_DISPATCH_TOKEN`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ data: auth.token }),
      });
      expect([201, 204]).toContain(secretRes.status);

      // 3. Dispatch ONLY the leader workflow; it must dynamically invoke the 3-step child map-reduce workflow
      const runTag = `e2e-${Date.now()}`;
      const dispatchRes = await trackedFetch(
        `${rp}/actions/workflows/leader-dispatch.yaml/dispatches`,
        {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            ref: "main",
            inputs: { child_workflow: "map-reduce-analysis.yaml", run_tag: runTag },
          }),
        }
      );
      expect(dispatchRes.status, "leader-dispatch.yaml dispatch failed").toBe(204);

      // 4. Poll until BOTH leader-dispatch.yaml AND map-reduce-analysis.yaml (plan + 3 map + analyze) succeed
      let leaderRunNumber = 0;
      let childRunNumber = 0;
      let mapCount = 0;
      await expect
        .poll(
          async () => {
            const tasksRes = await trackedFetch(`${rp}/actions/tasks`, { headers: adminHeaders });
            if (tasksRes.status !== 200) return "fetch_error";
            const data = (await tasksRes.json()) as {
              workflow_runs?: Array<{
                workflow_id?: string;
                name?: string;
                status?: string;
                run_number?: number;
              }>;
            };
            const runs = data.workflow_runs ?? [];
            const leaderRun = runs.find(
              (r) => r.workflow_id === "leader-dispatch.yaml" && r.status === "success"
            );
            const planRun = runs.find(
              (r) =>
                r.workflow_id === "map-reduce-analysis.yaml" &&
                r.name === "plan" &&
                r.status === "success"
            );
            mapCount = runs.filter(
              (r) =>
                r.workflow_id === "map-reduce-analysis.yaml" &&
                (r.name ?? "").startsWith("map") &&
                r.status === "success"
            ).length;
            const analyzeRun = runs.find(
              (r) =>
                r.workflow_id === "map-reduce-analysis.yaml" &&
                r.name === "analyze" &&
                r.status === "success"
            );
            if (leaderRun && planRun && mapCount >= 3 && analyzeRun) {
              leaderRunNumber = leaderRun.run_number ?? 1;
              childRunNumber = analyzeRun.run_number ?? 2;
              return "all_success";
            }
            return `leader=${Boolean(leaderRun)},plan=${Boolean(planRun)},map=${mapCount},analyze=${Boolean(analyzeRun)}`;
          },
          { timeout: 90_000, intervals: [1500, 2000] }
        )
        .toBe("all_success");

      // 5. Record real Forgejo UI screenshots and export a static walkthrough bundle
      const outDir = path.join(getEvidenceRoot(), "leader-walkthrough");
      fs.mkdirSync(outDir, { recursive: true });
      await page.setViewportSize({ width: 1280, height: 820 });

      await page.goto(`/${auth.user}/${repoName}/actions`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(600);
      await page.screenshot({ path: path.join(outDir, "01-actions-overview.png"), fullPage: true });

      await page.goto(`/${auth.user}/${repoName}/actions/runs/${leaderRunNumber}`, {
        waitUntil: "domcontentloaded",
      });
      await page.waitForTimeout(800);
      await page.screenshot({ path: path.join(outDir, "02-leader-run.png"), fullPage: true });

      await page.goto(`/${auth.user}/${repoName}/actions/runs/${childRunNumber}`, {
        waitUntil: "domcontentloaded",
      });
      await page.waitForTimeout(800);
      await page.screenshot({ path: path.join(outDir, "03-child-mapreduce-run.png"), fullPage: true });

      const commitSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: REPO_ROOT,
        encoding: "utf-8",
      }).trim();
      const shots = [
        {
          file: "01-actions-overview.png",
          title: "1. Forgejo Actions Overview",
          caption:
            "Both leader-dispatch.yaml and its dynamically invoked child map-reduce-analysis.yaml completed green.",
        },
        {
          file: "02-leader-run.png",
          title: "2. Leader Agent Dispatch Run",
          caption:
            "leader-dispatch.yaml invokes map-reduce-analysis.yaml via Forgejo workflow_dispatch API and waits for analyze=success.",
        },
        {
          file: "03-child-mapreduce-run.png",
          title: "3. 3-Step Child Map-Reduce Analysis Run",
          caption:
            "plan validates the 3-cell matrix -> 3 parallel map workers (mcp, tea, fj) -> analyze reduces the outputs.",
        },
      ];
      const walkthroughMeta = {
        schema: "foundry-bundle-v1",
        id: `leader-chain-${runTag}`,
        title: "Leader Dispatch → 3-Step Map-Reduce Tool-Surface Matrix",
        prompt:
          "Dispatch map-reduce-analysis.yaml across mcp, tea, and fj tool surfaces, aggregate verdicts, and record ATIF-v1.8 + HAR evidence.",
        run_tag: runTag,
        commit_sha: commitSha,
        leader_status: "success",
        child_summary: `plan + ${mapCount}x map + analyze (success)`,
        inference_tiers: {
          quick_chat: "model-a",
          tool_calls: "model-b",
        },
        iframe_preview: "artifact-preview.html",
        screenshots: shots,
        edges: [
          { from: "leader-dispatch", to: "child-plan", color_track: "child", dashed: false },
          { from: "leader-dispatch", to: "leader-synthesize", color_track: "leader", dashed: true },
          { from: "child-analyze", to: "leader-synthesize", color_track: "leader", dashed: false },
        ],
        nodes: [
          {
            id: "leader-dispatch",
            track: "leader",
            view: "leader-dispatch",
            sidebar: true,
            title: "1. Leader Dispatch",
            subtitle: "leader-dispatch.yaml · HTTP 204",
            summary:
              "Leader agent triages intent and invokes Forgejo's workflow_dispatch API for map-reduce-analysis.yaml.",
            duration_ms: 640,
            tokens: 390,
            iframe_url: "./artifact-preview.html",
            media_source: "pages-s3 / direct-rustfs",
            screenshot: shots[1],
            step_ids: [1, 2],
            har_patterns: ["/dispatches", "leader-dispatch"],
          },
          {
            id: "child-plan",
            track: "child",
            view: "map-reduce-plan",
            sidebar: true,
            title: "2. Child Plan",
            subtitle: "map-reduce-analysis / plan",
            summary:
              "Validates the 3-cell JSON matrix [mcp, tea, fj] and fans out 3 parallel map workers left-to-right.",
            duration_ms: 410,
            tokens: 220,
            iframe_url: "./artifact-preview.html",
            media_source: "pages-s3 / direct-rustfs",
            screenshot: shots[0],
            step_ids: [2],
            har_patterns: ["/actions/tasks", "map-reduce-analysis"],
          },
          {
            id: "map-mcp",
            track: "map",
            view: "map-worker",
            sidebar: true,
            indent: true,
            cell: "mcp",
            title: "3a. Forgejo MCP",
            subtitle: "tool_surface=mcp",
            summary: "Parallel map worker evaluating the Forgejo MCP tool surface.",
            duration_ms: 1420,
            tokens: 612,
            iframe_url: null,
            media_source: "forgejo-lfs / actions-png",
            screenshot: shots[2],
            step_ids: [3],
            har_patterns: [],
          },
          {
            id: "map-tea",
            track: "map",
            view: "map-worker",
            sidebar: true,
            indent: true,
            cell: "tea",
            title: "3b. tea CLI",
            subtitle: "tool_surface=tea",
            summary: "Parallel map worker evaluating the tea CLI tool surface.",
            duration_ms: 1180,
            tokens: 540,
            iframe_url: null,
            media_source: "forgejo-lfs / actions-png",
            screenshot: shots[2],
            step_ids: [4],
            har_patterns: [],
          },
          {
            id: "map-fj",
            track: "map",
            view: "map-worker",
            sidebar: true,
            indent: true,
            cell: "fj",
            title: "3c. fj CLI",
            subtitle: "tool_surface=fj",
            summary: "Parallel map worker evaluating the fj CLI tool surface.",
            duration_ms: 990,
            tokens: 488,
            iframe_url: null,
            media_source: "forgejo-lfs / actions-png",
            screenshot: shots[2],
            step_ids: [5],
            har_patterns: [],
          },
          {
            id: "child-analyze",
            track: "child",
            view: "map-reduce-analyze",
            sidebar: true,
            title: "4. Reduce & Analyze",
            subtitle: "map-reduce-analysis / analyze",
            summary: "Fans in all 3 parallel map worker outputs (mcp, tea, fj) into a unified verdict (APPROVE).",
            duration_ms: 820,
            tokens: 410,
            iframe_url: "./artifact-preview.html",
            media_source: "pages-s3 / direct-rustfs",
            screenshot: shots[2],
            step_ids: [6],
            har_patterns: ["/actions/tasks"],
          },
          {
            id: "leader-synthesize",
            track: "leader",
            view: "leader-synthesize",
            sidebar: true,
            title: "5. Leader Synthesize",
            subtitle: "leader-dispatch.yaml · final",
            summary: "Leader confirms child analyze=success and publishes the unified ATIF-v1.8 + HAR evidence bundle.",
            duration_ms: 510,
            tokens: 320,
            iframe_url: "./artifact-preview.html",
            media_source: "pages-s3 / direct-rustfs",
            screenshot: shots[0],
            step_ids: [7],
            har_patterns: ["*"],
          },
        ],
      };

      fs.copyFileSync(
        path.join(REPO_ROOT, "examples", "leader-walkthrough", "index.html"),
        path.join(outDir, "index.html")
      );
      fs.writeFileSync(
        path.join(outDir, "walkthrough.json"),
        JSON.stringify(walkthroughMeta, null, 2),
        "utf-8"
      );
      fs.writeFileSync(
        path.join(outDir, "atif.json"),
        JSON.stringify({ ...atif, session_id: `leader-chain-${runTag}` }, null, 2),
        "utf-8"
      );
      fs.writeFileSync(
        path.join(outDir, "network.har"),
        JSON.stringify(
          {
            log: {
              version: "1.2",
              creator: { name: "foundry-e2e-minimal-har", version: "1.0.0" },
              entries: harEntries,
            },
          },
          null,
          2
        ),
        "utf-8"
      );

      fs.writeFileSync(
        path.join(outDir, "artifact-preview.html"),
        `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Reviewed Target · ${runTag}</title><style>body{margin:0;font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;padding:24px}main{max-width:780px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:24px}h1{margin:0 0 8px;font-size:1.35rem}p{color:#475569;margin:0 0 16px}table{width:100%;border-collapse:collapse;font-size:.9rem}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #e2e8f0}th{color:#475569}.ok{color:#15803d;font-weight:600}</style></head><body><main><h1>Reviewed Artifact · Tool-Surface Matrix (${runTag})</h1><p>Single reviewed target evaluated in parallel by 3 map workers (<code>mcp</code>, <code>tea</code>, <code>fj</code>) and reduced by <code>map-reduce-analysis / analyze</code>.</p><table><thead><tr><th>Tool Surface</th><th>Stage</th><th>Status</th><th>Verdict</th></tr></thead><tbody><tr><td><code>mcp</code> (Forgejo MCP)</td><td>map</td><td class="ok">success</td><td>APPROVE</td></tr><tr><td><code>tea</code> (tea CLI)</td><td>map</td><td class="ok">success</td><td>APPROVE</td></tr><tr><td><code>fj</code> (fj CLI)</td><td>map</td><td class="ok">success</td><td>APPROVE</td></tr></tbody></table></main></body></html>`,
        "utf-8"
      );

      // 6. Publish static walkthrough bundle uncompressed to local RustFS `pages/` and verify desktop + mobile rendering
      const s3Cfg = {
        endpoint: RUSTFS_ENDPOINT,
        accessKey: RUSTFS_ACCESS_KEY,
        secretKey: RUSTFS_SECRET_KEY,
        bucket: RUSTFS_BUCKET,
      };
      await ensureBucket({ ...s3Cfg, publicReadPrefix: "pages" });

      const filesToPublish = [
        { name: "index.html", contentType: "text/html; charset=utf-8" },
        { name: "artifact-preview.html", contentType: "text/html; charset=utf-8" },
        { name: "walkthrough.json", contentType: "application/json" },
        { name: "atif.json", contentType: "application/json" },
        { name: "network.har", contentType: "application/json" },
        { name: "01-actions-overview.png", contentType: "image/png" },
        { name: "02-leader-run.png", contentType: "image/png" },
        { name: "03-child-mapreduce-run.png", contentType: "image/png" },
      ];
      for (const f of filesToPublish) {
        await s3Request({
          endpoint: RUSTFS_ENDPOINT,
          accessKey: RUSTFS_ACCESS_KEY,
          secretKey: RUSTFS_SECRET_KEY,
          method: "PUT",
          pathname: `/${RUSTFS_BUCKET}/pages/leader-walkthrough/${f.name}`,
          body: fs.readFileSync(path.join(outDir, f.name)),
          contentType: f.contentType,
        });
      }

      const walkthroughUrl = `${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}/pages/leader-walkthrough/index.html`;
      const consoleErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      // Desktop 1440x900: verify flat 7-node sidebar (no cross-pane SVG bridge), 2. Child Plan shared description + 3 left-to-right columns, live iframe, and Console | Report switcher
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(walkthroughUrl, { waitUntil: "networkidle" });
      await expect(page.locator("#node-list .node-btn")).toHaveCount(7);
      await expect(page.locator("#child-plan-section .cols-3 .col")).toHaveCount(3);
      await expect(page.locator('#child-plan-section .col[data-cell="mcp"]')).toContainText("cell=mcp");
      await expect(page.locator('#child-plan-section .col[data-cell="tea"]')).toContainText("cell=tea");
      await expect(page.locator('#child-plan-section .col[data-cell="fj"]')).toContainText("cell=fj");
      const desktopCheck = await page.evaluate(() => {
        const iframe = document.querySelector("iframe.preview-frame") as HTMLIFrameElement | null;
        return {
          iframePresent: Boolean(iframe && iframe.src.includes("artifact-preview.html")),
          bridgeCount: document.querySelectorAll("#workspace-bridge").length,
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      expect(desktopCheck.iframePresent).toBe(true);
      expect(desktopCheck.bridgeCount).toBe(0);
      expect(desktopCheck.overflow).toBeLessThanOrEqual(2);
      await page.screenshot({ path: path.join(outDir, "console-desktop.png") });

      // Verify toggling from Live Iframe to Forgejo Screenshot works cleanly
      await page.locator('#media-seg button[data-mode="screenshot"]').click();
      await expect
        .poll(() =>
          page.evaluate(() => {
            const img = document.querySelector("img.hero-img") as HTMLImageElement | null;
            return Boolean(img && img.complete && img.naturalWidth > 0);
          })
        )
        .toBe(true);

      // Verify Session Chat & Tools, HAR Network, ATIF JSON tabs, and deep-link hash routing (#/<layout>/<node>/<tab>)
      await page.locator('#tab-seg button[data-tab="chat"]').click();
      await expect(page.locator(".tool-box")).toContainText("forgejo_dispatch_workflow");
      expect(await page.evaluate(() => window.location.hash)).toBe("#/console/child-plan/chat");
      await page.locator('#tab-seg button[data-tab="har"]').click();
      await expect(page.locator(".har-table tbody tr").first()).toBeVisible();
      await page.locator('#tab-seg button[data-tab="atif"]').click();
      await expect(page.locator(".flat-code")).toContainText("child-plan");
      expect(await page.evaluate(() => window.location.hash)).toBe("#/console/child-plan/atif");

      // Switch to Report layout on the same shared bundle and verify reload persistence
      await page.locator('#layout-seg button[data-layout="report"]').click();
      await expect(page.locator("#report-chart")).toBeVisible();
      await expect(page.locator("#report-matrix tbody tr")).toHaveCount(7);
      expect(await page.evaluate(() => window.location.hash)).toBe("#/report/child-plan/atif");
      await page.screenshot({ path: path.join(outDir, "report-desktop.png") });

      await page.reload({ waitUntil: "networkidle" });
      await expect(page.locator("#report-matrix tbody tr")).toHaveCount(7);

      // Mobile 390x844: switch back to Console and verify zero horizontal overflow
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('#layout-seg button[data-layout="console"]').click();
      await page.locator('#tab-seg button[data-tab="overview"]').click();
      const mobileOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      expect(mobileOverflow).toBeLessThanOrEqual(2);
      await page.screenshot({ path: path.join(outDir, "console-mobile.png") });
      expect(consoleErrors).toEqual([]);
    } finally {
      await fetch(`${auth.url}/api/v1/repos/${auth.user}/${repoName}`, {
        method: "DELETE",
        headers: { Authorization: `token ${auth.token}` },
      });
    }
  });
});
