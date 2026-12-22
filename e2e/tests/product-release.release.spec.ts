import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type APIRequestContext, type Page, type TestInfo } from "@playwright/test";
import { validateAtifLeaf } from "../../scripts/validate-atif.mjs";
import {
  REPO_ROOT,
  evidenceEnabled,
  getEvidenceRoot,
  loadAuthEnv,
  type RepoSpec,
} from "../src/env.js";
import { expect, test } from "../src/fixtures.js";

const PRODUCT_PRD_TEMPLATE = `name: Product PRD
description: Propose a product requirement tracked to workshop and marketing releases
title: "PRD: "
labels: ["prd"]
body:
  - type: input
    id: slug
    attributes:
      label: Product Slug
      placeholder: e.g. desk-sensor-enclosure
    validations:
      required: true
  - type: textarea
    id: summary
    attributes:
      label: Problem & Deliverable Summary
      placeholder: What workshop artifact and marketing campaign close this PRD?
    validations:
      required: true
`;

interface ForgejoRelease {
  id: number;
  tag_name: string;
  html_url: string;
  assets: Array<{ name: string; browser_download_url: string }>;
}

async function apiJson<T>(
  request: APIRequestContext,
  method: "GET" | "POST" | "PUT" | "PATCH",
  url: string,
  token: string,
  data?: unknown
): Promise<T> {
  const resp = await request.fetch(url, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: `token ${token}`,
      ...(data !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(data !== undefined ? { data } : {}),
  });
  if (!resp.ok()) {
    throw new Error(`${method} ${url} failed (${resp.status()}): ${await resp.text()}`);
  }
  const text = await resp.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/**
 * Provisions isolated product (non-executing), workshop, and marketing repos owned by
 * the test's fresh E2E user — keeping all release demo repos out of foundry-admin.
 */
async function provisionUserReleaseRepos(
  request: APIRequestContext,
  owner: string,
  auth: ReturnType<typeof loadAuthEnv>
): Promise<{ product: RepoSpec; workshop: RepoSpec; marketing: RepoSpec }> {
  const workshopYaml = fs.readFileSync(
    path.join(REPO_ROOT, "actions", "workflows", "workshop-release.yaml"),
    "utf-8"
  );
  const marketingYaml = fs.readFileSync(
    path.join(REPO_ROOT, "actions", "workflows", "marketing-release.yaml"),
    "utf-8"
  );

  const defs: Array<{
    name: string;
    description: string;
    hasActions: boolean;
    labels: Array<{ name: string; color: string; description: string }>;
    files: Record<string, string>;
  }> = [
    {
      name: "product",
      description: "Foundry product PRDs and release receipts (non-executing)",
      hasActions: false,
      labels: [{ name: "prd", color: "#0052cc", description: "Product Requirement Document (PRD)" }],
      files: {
        CODEOWNERS: `* @${owner}\n/prds/ @${owner}\n`,
        ".forgejo/ISSUE_TEMPLATE/product-prd.yaml": PRODUCT_PRD_TEMPLATE,
      },
    },
    {
      name: "workshop",
      description: "Foundry hardware and code deliverables with Forgejo release evidence",
      hasActions: true,
      labels: [],
      files: {
        CODEOWNERS: `* @${owner}\n/projects/ @${owner}\n`,
        "library/README.md": "# Workshop Shared Library\n",
        ".forgejo/workflows/workshop-release.yaml": workshopYaml,
      },
    },
    {
      name: "marketing",
      description: "Foundry launch campaigns linked to immutable workshop releases",
      hasActions: true,
      labels: [],
      files: {
        CODEOWNERS: `* @${owner}\n/campaigns/ @${owner}\n`,
        ".forgejo/workflows/marketing-release.yaml": marketingYaml,
      },
    },
  ];

  const specs: Record<string, RepoSpec> = {};
  for (const def of defs) {
    const rp = `/api/v1/repos/${owner}/${def.name}`;
    await apiJson(request, "POST", `/api/v1/admin/users/${owner}/repos`, auth.token, {
      name: def.name,
      description: def.description,
      private: false,
      auto_init: true,
      default_branch: "main",
      readme: "Default",
    });
    await apiJson(request, "PATCH", rp, auth.token, { has_actions: def.hasActions });

    for (const [relPath, content] of Object.entries(def.files)) {
      await apiJson(request, "POST", `${rp}/contents/${relPath}`, auth.token, {
        branch: "main",
        content: Buffer.from(content, "utf-8").toString("base64"),
        message: `chore: seed ${relPath} in Playwright fixture`,
      });
    }
    for (const lbl of def.labels) {
      await apiJson(request, "POST", `${rp}/labels`, auth.token, lbl);
    }

    await apiJson(request, "POST", `${rp}/branch_protections`, auth.token, {
      branch_name: "main",
      rule_name: "main",
      enable_push: true,
      enable_push_whitelist: true,
      push_whitelist_usernames: [owner],
      enable_merge_whitelist: true,
      merge_whitelist_usernames: [owner],
      required_approvals: 1,
      dismiss_stale_approvals: true,
      block_on_rejected_reviews: true,
      block_on_outdated_branch: true,
    });

    for (const bot of ["foundry-bot", "foundry-reviewer"]) {
      await apiJson(request, "PUT", `${rp}/collaborators/${bot}`, auth.token, {
        permission: "write",
      });
    }
    if (def.hasActions) {
      await apiJson(request, "PUT", `${rp}/actions/secrets/FOUNDRY_BOT_TOKEN`, auth.token, {
        data: auth.botToken,
      });
      await apiJson(request, "PUT", `${rp}/actions/secrets/FOUNDRY_REVIEWER_TOKEN`, auth.token, {
        data: auth.reviewerToken,
      });
    }

    specs[def.name] = {
      owner,
      name: def.name,
      description: def.description,
      default_branch: "main",
      files: def.files,
      branch_protection: { branch_name: "main", required_approvals: 1 },
    };
  }

  return {
    product: specs.product,
    workshop: specs.workshop,
    marketing: specs.marketing,
  };
}

async function mergePrInBrowser(
  page: Page,
  spec: RepoSpec,
  prNumber: number
): Promise<void> {
  const res = await page.goto(`/${spec.owner}/${spec.name}/pulls/${prNumber}`, {
    waitUntil: "domcontentloaded",
  });
  expect(res?.status()).toBe(200);

  const mergeBtn = page
    .locator("button.merge-button, button:has-text('Create merge commit')")
    .first();
  await expect(mergeBtn).toBeEnabled({ timeout: 15_000 });
  await mergeBtn.click();

  const confirmBtn = page
    .locator("form button[type='submit']:has-text('Create merge commit')")
    .first();
  await expect(confirmBtn).toBeVisible({ timeout: 5_000 });
  await confirmBtn.click();

  await expect
    .poll(
      async () => {
        const r = await page.request.get(
          `/api/v1/repos/${spec.owner}/${spec.name}/pulls/${prNumber}`
        );
        if (!r.ok()) return false;
        const p = (await r.json()) as { merged?: boolean };
        return p.merged === true;
      },
      { timeout: 15_000, intervals: [300, 500, 1000] }
    )
    .toBe(true);
}

async function waitForApprovedPr(
  page: Page,
  spec: RepoSpec,
  expectedBranch: string
): Promise<number> {
  let prNumber = 0;
  await expect
    .poll(
      async () => {
        const prRes = await page.request.get(
          `/api/v1/repos/${spec.owner}/${spec.name}/pulls?state=open`
        );
        if (!prRes.ok()) return 0;
        const pulls = (await prRes.json()) as Array<{
          number: number;
          head?: { ref?: string };
          user?: { login?: string };
        }>;
        const match = pulls.find(
          (p) => p.head?.ref === expectedBranch && p.user?.login === "foundry-bot"
        );
        if (!match) return 0;

        const revRes = await page.request.get(
          `/api/v1/repos/${spec.owner}/${spec.name}/pulls/${match.number}/reviews`
        );
        if (!revRes.ok()) return 0;
        const reviews = (await revRes.json()) as Array<{
          user?: { login?: string };
          state?: string;
        }>;
        if (reviews.some((r) => r.user?.login === "foundry-reviewer" && r.state === "APPROVED")) {
          prNumber = match.number;
          return prNumber;
        }
        return 0;
      },
      {
        message: `Waiting for foundry-bot PR + foundry-reviewer APPROVE on ${spec.name}:${expectedBranch}`,
        timeout: 60_000,
        intervals: [1000, 1500, 2000],
      }
    )
    .toBeGreaterThan(0);
  return prNumber;
}

async function waitForReleaseWithAssets(
  page: Page,
  spec: RepoSpec,
  tag: string,
  expectedAssets: string[]
): Promise<ForgejoRelease> {
  let found: ForgejoRelease | null = null;
  await expect
    .poll(
      async () => {
        const r = await page.request.get(
          `/api/v1/repos/${spec.owner}/${spec.name}/releases/tags/${encodeURIComponent(tag)}`
        );
        if (!r.ok()) return false;
        const rel = (await r.json()) as ForgejoRelease;
        const names = new Set((rel.assets ?? []).map((a) => a.name));
        if (expectedAssets.every((name) => names.has(name))) {
          found = rel;
          return true;
        }
        return false;
      },
      {
        message: `Waiting for Forgejo Release ${spec.name}@${tag} with assets [${expectedAssets.join(", ")}]`,
        timeout: 60_000,
        intervals: [1000, 1500, 2000],
      }
    )
    .toBe(true);
  return found!;
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  if (!evidenceEnabled) return;
  const dir = path.join(getEvidenceRoot(), "screenshots");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, name);
  await page.screenshot({ path: filePath, fullPage: true });
  await testInfo.attach(name, {
    path: filePath,
    contentType: "image/png",
  });
}

test.describe("Cross-repo product PRD close via linked workshop + marketing Forgejo Releases", () => {
  test.setTimeout(180_000);
  test.use({ e2eRepos: [] });

  test("product#N stays open on Refs #N, closes only after workshop + marketing releases with downloadable evidence", async ({
    e2eUser,
    fj,
    page,
  }, testInfo) => {
    const auth = loadAuthEnv();
    const runSuffix = String(Date.now());
    const releaseTag = `v0.1.0-rc.${runSuffix}`;
    const slug = "desk-sensor-enclosure";

    const {
      product: productSpec,
      workshop: workshopSpec,
      marketing: marketingSpec,
    } = await test.step(
      "fixture.provision-release-repos",
      async () => provisionUserReleaseRepos(page.request, e2eUser.username, auth),
      { box: true }
    );

    // 1. Open PRD issue on non-executing foundry-admin/product
    const prdIssue = await fj.completeIssueFromTemplate(productSpec, {
      templateName: "Product PRD",
      templateFile: "product-prd.yaml",
      title: `PRD: Desk Sensor Enclosure (${runSuffix})`,
      fields: {
        slug,
        summary: "Ship verified workshop enclosure release + linked marketing campaign release.",
      },
      expectedBodySnippets: [slug, "workshop enclosure release"],
    });
    const prdId = `PRD-${String(prdIssue.number).padStart(4, "0")}`;

    // 2. Scaffold PR on product with `Refs #N` -> merge -> assert issue STILL OPEN
    await test.step("product.scaffold-refs-stays-open", async () => {
      const scaffoldBranch = `prd/${prdId.toLowerCase()}-scaffold`;
      await apiJson(
        page.request,
        "POST",
        `/api/v1/repos/${productSpec.owner}/${productSpec.name}/contents/prds/${prdId}/prd.md`,
        auth.botToken,
        {
          branch: "main",
          new_branch: scaffoldBranch,
          content: Buffer.from(
            `# ${prdId}: Desk Sensor Enclosure\n\n- **Source Issue:** #${prdIssue.number}\n- **Status:** In Progress (awaiting workshop & marketing releases)\n`,
            "utf-8"
          ).toString("base64"),
          message: `docs(${prdId}): scaffold PRD (Refs #${prdIssue.number})`,
        }
      );
      const pr = await apiJson<{ number: number }>(
        page.request,
        "POST",
        `/api/v1/repos/${productSpec.owner}/${productSpec.name}/pulls`,
        auth.botToken,
        {
          title: `docs(${prdId}): scaffold PRD`,
          head: scaffoldBranch,
          base: "main",
          body: `Initial PRD scaffold. Refs #${prdIssue.number}`,
        }
      );
      await apiJson(
        page.request,
        "POST",
        `/api/v1/repos/${productSpec.owner}/${productSpec.name}/pulls/${pr.number}/reviews`,
        auth.reviewerToken,
        { event: "APPROVED", body: `PRD scaffold verified for ${prdId}.` }
      );
      await mergePrInBrowser(page, productSpec, pr.number);

      // Verify `Refs #N` did NOT close the product issue
      const issueData = await apiJson<{ state: string }>(
        page.request,
        "GET",
        `/api/v1/repos/${productSpec.owner}/${productSpec.name}/issues/${prdIssue.number}`,
        auth.token
      );
      expect(issueData.state).toBe("open");
    });

    // 3. Workshop: PR -> foundry-reviewer APPROVE -> human merge -> Forgejo Release + 3 Release Assets
    const workshopResult = await test.step("workshop.release-with-assets", async () => {
      await apiJson(
        page.request,
        "POST",
        `/api/v1/repos/${workshopSpec.owner}/${workshopSpec.name}/actions/workflows/workshop-release.yaml/dispatches`,
        auth.token,
        {
          ref: "main",
          inputs: { stage: "pr", prd_id: prdId, project_slug: slug, release_tag: releaseTag },
        }
      );
      const prNum = await waitForApprovedPr(page, workshopSpec, `workshop/${releaseTag}`);
      await mergePrInBrowser(page, workshopSpec, prNum);

      await apiJson(
        page.request,
        "POST",
        `/api/v1/repos/${workshopSpec.owner}/${workshopSpec.name}/actions/workflows/workshop-release.yaml/dispatches`,
        auth.token,
        {
          ref: "main",
          inputs: { stage: "release", prd_id: prdId, project_slug: slug, release_tag: releaseTag },
        }
      );

      const rel = await waitForReleaseWithAssets(page, workshopSpec, releaseTag, [
        "workshop-manifest.json",
        "geometry-check.json",
        "atif.json",
      ]);

      // Verify release page in browser
      const relPageRes = await page.goto(
        `/${workshopSpec.owner}/${workshopSpec.name}/releases/tag/${encodeURIComponent(releaseTag)}`,
        { waitUntil: "domcontentloaded" }
      );
      expect(relPageRes?.status()).toBe(200);
      await expect(page.locator("body")).toContainText("workshop-manifest.json");
      await expect(page.locator("body")).toContainText("geometry-check.json");
      await expect(page.locator("body")).toContainText("atif.json");
      await attachScreenshot(page, testInfo, "01-workshop-release.png");

      // Download release assets and validate ATIF-v1.8 + manifest SHA-256
      const manifestAsset = rel.assets.find((a) => a.name === "workshop-manifest.json")!;
      const atifAsset = rel.assets.find((a) => a.name === "atif.json")!;
      const [manifestBuf, atifRaw, branchInfo] = await Promise.all([
        page.request.get(manifestAsset.browser_download_url).then((r) => r.body()),
        page.request.get(atifAsset.browser_download_url).then((r) => r.text()),
        apiJson<{ commit: { id: string } }>(
          page.request,
          "GET",
          `/api/v1/repos/${workshopSpec.owner}/${workshopSpec.name}/branches/main`,
          auth.token
        ),
      ]);
      expect(validateAtifLeaf(JSON.parse(atifRaw))).toEqual([]);
      await testInfo.attach(`workshop-atif-${releaseTag}.json`, {
        body: atifRaw,
        contentType: "application/json",
      });

      const manifestSha256 = crypto.createHash("sha256").update(manifestBuf).digest("hex");
      return {
        tag: releaseTag,
        commitSha: branchInfo.commit.id,
        manifestSha256,
        releaseUrl: rel.html_url,
        manifestUrl: manifestAsset.browser_download_url,
      };
    });

    // 4. Marketing: consume immutable workshop release -> PR -> APPROVE -> merge -> Forgejo Release + 3 Assets
    const marketingResult = await test.step("marketing.release-linked-to-workshop", async () => {
      const dispatchInputs = {
        prd_id: prdId,
        release_tag: releaseTag,
        workshop_tag: workshopResult.tag,
        workshop_sha: workshopResult.commitSha,
        workshop_manifest_sha256: workshopResult.manifestSha256,
        workshop_release_url: workshopResult.releaseUrl,
      };

      await apiJson(
        page.request,
        "POST",
        `/api/v1/repos/${marketingSpec.owner}/${marketingSpec.name}/actions/workflows/marketing-release.yaml/dispatches`,
        auth.token,
        { ref: "main", inputs: { stage: "pr", ...dispatchInputs } }
      );
      const prNum = await waitForApprovedPr(page, marketingSpec, `marketing/${releaseTag}`);
      await mergePrInBrowser(page, marketingSpec, prNum);

      await apiJson(
        page.request,
        "POST",
        `/api/v1/repos/${marketingSpec.owner}/${marketingSpec.name}/actions/workflows/marketing-release.yaml/dispatches`,
        auth.token,
        { ref: "main", inputs: { stage: "release", ...dispatchInputs } }
      );

      const rel = await waitForReleaseWithAssets(page, marketingSpec, releaseTag, [
        "campaign-manifest.json",
        "preview.html",
        "atif.json",
      ]);

      // Verify release page in browser shows both marketing assets and upstream workshop link
      const relPageRes = await page.goto(
        `/${marketingSpec.owner}/${marketingSpec.name}/releases/tag/${encodeURIComponent(releaseTag)}`,
        { waitUntil: "domcontentloaded" }
      );
      expect(relPageRes?.status()).toBe(200);
      await expect(page.locator("body")).toContainText("campaign-manifest.json");
      await expect(page.locator("body")).toContainText("preview.html");
      await expect(page.locator("body")).toContainText("atif.json");
      await expect(page.locator("body")).toContainText(workshopResult.manifestSha256);
      await attachScreenshot(page, testInfo, "02-marketing-release.png");

      // Download & cross-verify campaign-manifest.json pins the exact workshop SHA-256 + ATIF-v1.8
      const campaignAsset = rel.assets.find((a) => a.name === "campaign-manifest.json")!;
      const atifAsset = rel.assets.find((a) => a.name === "atif.json")!;
      const [campaignRaw, atifRaw, branchInfo] = await Promise.all([
        page.request.get(campaignAsset.browser_download_url).then((r) => r.text()),
        page.request.get(atifAsset.browser_download_url).then((r) => r.text()),
        apiJson<{ commit: { id: string } }>(
          page.request,
          "GET",
          `/api/v1/repos/${marketingSpec.owner}/${marketingSpec.name}/branches/main`,
          auth.token
        ),
      ]);
      const campaignManifest = JSON.parse(campaignRaw) as {
        upstream_workshop: { tag: string; commit_sha: string; manifest_sha256: string };
      };
      expect(campaignManifest.upstream_workshop.tag).toBe(workshopResult.tag);
      expect(campaignManifest.upstream_workshop.commit_sha).toBe(workshopResult.commitSha);
      expect(campaignManifest.upstream_workshop.manifest_sha256).toBe(
        workshopResult.manifestSha256
      );
      expect(validateAtifLeaf(JSON.parse(atifRaw))).toEqual([]);
      await testInfo.attach(`marketing-atif-${releaseTag}.json`, {
        body: atifRaw,
        contentType: "application/json",
      });

      const campaignSha256 = crypto.createHash("sha256").update(campaignRaw).digest("hex");
      return {
        tag: releaseTag,
        commitSha: branchInfo.commit.id,
        manifestSha256: campaignSha256,
        releaseUrl: rel.html_url,
        manifestUrl: campaignAsset.browser_download_url,
      };
    });

    // 5. Concluding PR on non-executing product repo with release-receipts.json + `Closes #N`
    await test.step("product.close-with-release-receipts", async () => {
      const receipts = {
        schema: "foundry-product-release-receipts-v1",
        prd_id: prdId,
        issue_number: prdIssue.number,
        workshop_release: workshopResult,
        marketing_release: marketingResult,
        verified_at: new Date().toISOString(),
      };
      const receiptsJson = `${JSON.stringify(receipts, null, 2)}\n`;
      const closeBranch = `prd/${prdId.toLowerCase()}-release-receipts`;

      await apiJson(
        page.request,
        "POST",
        `/api/v1/repos/${productSpec.owner}/${productSpec.name}/contents/prds/${prdId}/release-receipts.json`,
        auth.botToken,
        {
          branch: "main",
          new_branch: closeBranch,
          content: Buffer.from(receiptsJson, "utf-8").toString("base64"),
          message: `release(${prdId}): record verified workshop + marketing release receipts`,
        }
      );
      const pr = await apiJson<{ number: number }>(
        page.request,
        "POST",
        `/api/v1/repos/${productSpec.owner}/${productSpec.name}/pulls`,
        auth.botToken,
        {
          title: `release(${prdId}): close with workshop & marketing releases (${releaseTag})`,
          head: closeBranch,
          base: "main",
          body: [
            `### Product Release Receipts (\`${prdId}\`)`,
            "",
            `- **Workshop Release:** [${workshopResult.tag}](${workshopResult.releaseUrl}) (SHA \`${workshopResult.commitSha}\`, manifest SHA-256 \`${workshopResult.manifestSha256}\`)`,
            `- **Marketing Release:** [${marketingResult.tag}](${marketingResult.releaseUrl}) (SHA \`${marketingResult.commitSha}\`, manifest SHA-256 \`${marketingResult.manifestSha256}\`)`,
            "",
            `Closes #${prdIssue.number}`,
          ].join("\n"),
        }
      );
      await apiJson(
        page.request,
        "POST",
        `/api/v1/repos/${productSpec.owner}/${productSpec.name}/pulls/${pr.number}/reviews`,
        auth.reviewerToken,
        {
          event: "APPROVED",
          body: `Verified both workshop (${workshopResult.tag}) and marketing (${marketingResult.tag}) Forgejo Releases and asset SHA-256 receipts.`,
        }
      );

      await mergePrInBrowser(page, productSpec, pr.number);
      await attachScreenshot(page, testInfo, "03-product-closing-pr-merged.png");

      // Wait for Forgejo to auto-close product#N via `Closes #N`
      await expect
        .poll(
          async () => {
            const r = await page.request.get(
              `/api/v1/repos/${productSpec.owner}/${productSpec.name}/issues/${prdIssue.number}`
            );
            if (!r.ok()) return "";
            const d = (await r.json()) as { state?: string };
            return d.state ?? "";
          },
          { timeout: 15_000, intervals: [300, 500, 1000] }
        )
        .toBe("closed");

      const closedRes = await page.goto(
        `/${productSpec.owner}/${productSpec.name}/issues/${prdIssue.number}`,
        { waitUntil: "domcontentloaded" }
      );
      expect(closedRes?.status()).toBe(200);
      await expect(page.locator("body")).toContainText(/Closed/i);
      await attachScreenshot(page, testInfo, "04-product-issue-closed.png");
      await testInfo.attach(`product-release-receipts-${prdId}.json`, {
        body: receiptsJson,
        contentType: "application/json",
      });
    });
  });
});
