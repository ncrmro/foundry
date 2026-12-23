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
      const dispatchRes = await fetch(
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
            const tasksRes = await fetch(`${rp}/actions/tasks`, { headers: adminHeaders });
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
      const walkthroughMeta = {
        run_tag: runTag,
        commit_sha: commitSha,
        leader_status: "success",
        child_summary: `plan + ${mapCount}x map + analyze (success)`,
        screenshots: [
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

      // 6. Publish static walkthrough bundle uncompressed to local RustFS `pages/` and verify mobile 390px rendering
      const s3Cfg = {
        endpoint: RUSTFS_ENDPOINT,
        accessKey: RUSTFS_ACCESS_KEY,
        secretKey: RUSTFS_SECRET_KEY,
        bucket: RUSTFS_BUCKET,
      };
      await ensureBucket({ ...s3Cfg, publicReadPrefix: "pages" });

      const filesToPublish = [
        { name: "index.html", contentType: "text/html; charset=utf-8" },
        { name: "walkthrough.json", contentType: "application/json" },
        { name: "atif.json", contentType: "application/json" },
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
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(walkthroughUrl, { waitUntil: "networkidle" });
      await expect(page.locator("#timeline .step")).toHaveCount(7);
      const imgCheck = await page.evaluate(() => {
        const imgs = [...document.querySelectorAll("#gallery img")] as HTMLImageElement[];
        return {
          count: imgs.length,
          allLoaded: imgs.every((i) => i.complete && i.naturalWidth > 0),
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      expect(imgCheck.count).toBe(3);
      expect(imgCheck.allLoaded).toBe(true);
      expect(imgCheck.overflow).toBeLessThanOrEqual(2);
    } finally {
      await fetch(`${auth.url}/api/v1/repos/${auth.user}/${repoName}`, {
        method: "DELETE",
        headers: { Authorization: `token ${auth.token}` },
      });
    }
  });
});
