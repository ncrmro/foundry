import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAgentCell } from "../../actions/agent-cell/index.mjs";
import { planMapReduce } from "../../actions/map-reduce/plan/index.mjs";
import { reduceMapReduce } from "../../actions/map-reduce/reduce/index.mjs";
import { getRawArtifact, presignS3Url } from "../../actions/s3-raw-artifact/index.mjs";
import { ensureBucket } from "../../scripts/s3-assets.mjs";
import { validateAtifLeaf } from "../../scripts/validate-atif.mjs";
import { loadAuthEnv } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_ASSETS_BUCKET ?? "foundry";

test.describe("3-Layer Reusable Actions (s3-raw-artifact -> agent-cell -> map-reduce)", () => {
  test("executes plan -> agent-cell -> reduce end-to-end against live RustFS with raw uncompressed artifacts", async () => {
    await ensureBucket({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      bucket: RUSTFS_BUCKET,
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-3layer-e2e-"));
    const runId = `e2e-${Date.now()}`;
    try {
      const plan = planMapReduce({
        itemsRaw: '["cell-a","cell-b"]',
        repository: "e2e-org/caller-repo",
        runId,
        transport: "s3-raw",
        hasS3Creds: true,
      });
      expect(plan.transport).toBe("s3-raw");
      expect(plan.s3Prefix).toBe(`runs/e2e-org/caller-repo/${runId}`);

      for (const cell of plan.items) {
        const key = `${plan.s3Prefix}/cells/cell-${cell}.atif.json`;
        await runAgentCell({
          cell,
          useCase: "e2e-3layer",
          target: "README.md",
          runId: plan.runId,
          outDir: tmpDir,
          s3: {
            endpoint: RUSTFS_ENDPOINT,
            bucket: RUSTFS_BUCKET,
            region: "us-east-1",
            accessKey: RUSTFS_ACCESS_KEY,
            secretKey: RUSTFS_SECRET_KEY,
            key,
            allowedPrefix: key,
          },
        });
      }

      const reduced = await reduceMapReduce({
        items: plan.items,
        useCase: "e2e-3layer",
        target: "README.md",
        runId: plan.runId,
        transport: "s3-raw",
        outDir: tmpDir,
        s3: {
          endpoint: RUSTFS_ENDPOINT,
          bucket: RUSTFS_BUCKET,
          region: "us-east-1",
          accessKey: RUSTFS_ACCESS_KEY,
          secretKey: RUSTFS_SECRET_KEY,
          prefix: plan.s3Prefix,
        },
      });

      expect(reduced.verdict).toBe("needs_review");
      expect(reduced.live).toBe(false);
      expect(reduced.complete).toBe(true);
      expect(validateAtifLeaf(reduced.atif)).toEqual([]);

      // Verify raw uncompressed ATIF-v1.8 object is directly readable via presigned GET from RustFS
      const atifGetUrl = presignS3Url({
        endpoint: RUSTFS_ENDPOINT,
        accessKey: RUSTFS_ACCESS_KEY,
        secretKey: RUSTFS_SECRET_KEY,
        bucket: RUSTFS_BUCKET,
        key: `${plan.s3Prefix}/atif.json`,
        allowedPrefix: `${plan.s3Prefix}/`,
        method: "GET",
      });
      const fetched = await getRawArtifact({ url: atifGetUrl });
      const fetchedJson = JSON.parse(fetched.body.toString("utf-8")) as { schema_version: string };
      expect(fetchedJson.schema_version).toBe("ATIF-v1.8");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Forgejo 17 discovers real .forgejo/workflows/map-reduce.yaml across a separate caller repository", async () => {
    const auth = loadAuthEnv();
    const headers = {
      Authorization: `token ${auth.token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    };
    const stamp = Date.now();
    const providerRepo = `foundry-provider-${stamp}`;
    const callerRepo = `foundry-caller-${stamp}`;

    const createRepo = async (name: string) => {
      const res = await fetch(`${auth.url}/api/v1/user/repos`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name, auto_init: true, default_branch: "main", private: false }),
      });
      expect(res.status, `create repo ${name}`).toBe(201);
    };
    const putFile = async (repo: string, filePath: string, content: string) => {
      const res = await fetch(`${auth.url}/api/v1/repos/${auth.user}/${repo}/contents/${filePath}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          branch: "main",
          content: Buffer.from(content, "utf-8").toString("base64"),
          message: `ci: seed ${filePath}`,
        }),
      });
      expect(res.status, `seed ${repo}/${filePath}`).toBe(201);
    };

    await createRepo(providerRepo);
    await createRepo(callerRepo);

    try {
      const wfText = fs.readFileSync(path.join(REPO_ROOT, ".forgejo", "workflows", "map-reduce.yaml"), "utf-8");
      await putFile(providerRepo, ".forgejo/workflows/map-reduce.yaml", wfText);

      const callerWf = [
        "name: Cross-Repo Caller",
        "on:",
        "  workflow_dispatch: {}",
        "jobs:",
        "  call-foundry:",
        `    uses: ${auth.user}/${providerRepo}/.forgejo/workflows/map-reduce.yaml@main`,
        "    with:",
        '      use_case: "cross-repo-e2e"',
        '      items: \'["a","b"]\'',
      ].join("\n");
      await putFile(callerRepo, ".forgejo/workflows/caller.yaml", `${callerWf}\n`);

      const dispatchRes = await fetch(
        `${auth.url}/api/v1/repos/${auth.user}/${callerRepo}/actions/workflows/caller.yaml/dispatches`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ ref: "main" }),
        },
      );
      expect(dispatchRes.status).toBe(204);

      // Confirm Forgejo 17 parsed the cross-repo workflow_call and scheduled a run
      let runCount = 0;
      for (let i = 0; i < 15; i++) {
        const runsRes = await fetch(`${auth.url}/api/v1/repos/${auth.user}/${callerRepo}/actions/runs`, { headers });
        const body = (await runsRes.json()) as { workflow_runs?: Array<{ status?: string }> };
        runCount = body.workflow_runs?.length ?? 0;
        if (runCount > 0) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(runCount).toBeGreaterThan(0);
    } finally {
      await fetch(`${auth.url}/api/v1/repos/${auth.user}/${callerRepo}`, { method: "DELETE", headers });
      await fetch(`${auth.url}/api/v1/repos/${auth.user}/${providerRepo}`, { method: "DELETE", headers });
    }
  });
});
