import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAuthEnv } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

interface WebhookDelivery {
  headers: http.IncomingHttpHeaders;
  rawBody: Buffer;
}

test.describe("Cryptographically Signed GitOps & Protocol/Ingress Validation (USC-0030)", () => {
  test("validates HTTP/Web, Git HTTPS & SSH, OIDC/JWKS, SSHSIG commits/tags, server-signed merges, HMAC webhooks, and OCI/package digests", async ({
    page,
  }) => {
    const auth = loadAuthEnv();
    const forgejoUrl = new URL(auth.url);
    const sshHost = forgejoUrl.hostname;
    const sshPort = auth.sshPort;
    const adminHeaders = { Authorization: `token ${auth.token}`, Accept: "application/json" };
    const botHeaders = { Authorization: `token ${auth.botToken}`, Accept: "application/json" };
    const reviewerHeaders = {
      Authorization: `token ${auth.reviewerToken}`,
      Accept: "application/json",
    };

    // 1. HTTP API & Web ingress
    const versionRes = await fetch(`${auth.url}/api/v1/version`);
    expect(versionRes.status).toBe(200);
    const versionJson = (await versionRes.json()) as { version?: string };
    expect(versionJson.version).toBeTruthy();

    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page).toHaveTitle(/Forgejo/i);

    // 2. Forgejo OIDC discovery & Actions RS256 JWKS
    const rootOidcRes = await fetch(`${auth.url}/.well-known/openid-configuration`);
    expect(rootOidcRes.status).toBe(200);
    const rootOidc = (await rootOidcRes.json()) as {
      issuer?: string;
      jwks_uri?: string;
      authorization_endpoint?: string;
      token_endpoint?: string;
    };
    expect(rootOidc.issuer).toBeTruthy();
    expect(rootOidc.jwks_uri).toContain("/login/oauth/keys");
    expect(rootOidc.authorization_endpoint).toBeTruthy();
    expect(rootOidc.token_endpoint).toBeTruthy();

    const actionsOidcRes = await fetch(`${auth.url}/api/actions/.well-known/openid-configuration`);
    expect(actionsOidcRes.status).toBe(200);
    const actionsOidc = (await actionsOidcRes.json()) as {
      issuer?: string;
      jwks_uri?: string;
      claims_supported?: string[];
    };
    expect(actionsOidc.issuer).toContain("/api/actions");
    expect(actionsOidc.jwks_uri).toContain("/api/actions/.well-known/keys");
    expect(actionsOidc.claims_supported).toEqual(
      expect.arrayContaining(["sub", "aud", "iss", "repository", "ref"])
    );

    const jwksRes = await fetch(`${auth.url}/api/actions/.well-known/keys`);
    expect(jwksRes.status).toBe(200);
    const jwks = (await jwksRes.json()) as {
      keys?: Array<{ kty?: string; alg?: string; kid?: string; n?: string; e?: string }>;
    };
    expect(Array.isArray(jwks.keys)).toBe(true);
    const rs256Key = jwks.keys?.find((k) => k.kty === "RSA" && k.alg === "RS256");
    expect(rs256Key, "Expected RS256 RSA key in /api/actions/.well-known/keys").toBeDefined();
    expect(rs256Key?.kid).toBeTruthy();
    expect(rs256Key?.n).toBeTruthy();
    expect(rs256Key?.e).toBeTruthy();

    // 3. Server-side SSH signing key endpoint (`/api/v1/signing-key.ssh`)
    const serverKeyRes = await fetch(`${auth.url}/api/v1/signing-key.ssh`);
    expect(serverKeyRes.status, "Forgejo /api/v1/signing-key.ssh must be configured").toBe(200);
    const serverPubKey = (await serverKeyRes.text()).trim();
    expect(serverPubKey).toMatch(/^ssh-ed25519\s+/);

    // 4. Ephemeral repo + org reconciled with `signed-gitops` profile & org/user/repo Actions variables
    const tmpRepoName = `signed-gitops-e2e-${Date.now()}`;
    const tmpOrgName = `signed-gitops-org-${Date.now()}`;
    const tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-signed-gitops-"));
    const tmpLayerDir = path.join(tmpWorkDir, "spec");
    fs.mkdirSync(tmpLayerDir, { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, "docs", "runbooks", "k8s", "reconciler", "examples", "00-profiles.spec.yaml"),
      path.join(tmpLayerDir, "00-profiles.spec.yaml")
    );
    fs.writeFileSync(
      path.join(tmpLayerDir, "90-signed.spec.yaml"),
      [
        "organizations:",
        `  ${tmpOrgName}:`,
        "    actions_variables:",
        "      AGENT_RUNNER: ubuntu-slim",
        "      CI_RUNNER: ubuntu-slim",
        "      AI_GATEWAY_MODEL: model-a",
        "users:",
        `  ${auth.user}:`,
        "    actions_variables:",
        "      AGENT_RUNNER: self-hosted",
        "      CI_RUNNER: self-hosted",
        "defaults:",
        `  owner: ${auth.user}`,
        "repositories:",
        `  - name: ${tmpRepoName}`,
        "    profile: signed-gitops",
        "    required_signing_users:",
        "      - foundry-bot",
        "    actions_variables:",
        "      SOFTWARE_FACTORY_ENABLED: \"true\"",
        "    settings:",
        "      description: Ephemeral E2E repo for USC-0030 signed GitOps and ingress validation",
        "",
      ].join("\n"),
      "utf-8"
    );

    let uploadedKeyId: number | null = null;
    let createdOrg = false;
    let webhookServer: http.Server | null = null;
    const pkgName = `signed-gitops-pkg-${Date.now()}`;
    const pkgVersion = "0.1.0";

    try {
      // Create ephemeral organization for org-scoped Actions variable reconciliation check
      const orgCreateRes = await fetch(`${auth.url}/api/v1/orgs`, {
        method: "POST",
        headers: { ...adminHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ username: tmpOrgName }),
      });
      expect(orgCreateRes.status, "Failed to create ephemeral Forgejo org").toBe(201);
      createdOrg = true;
      // Generate Ed25519 SSH key for foundry-bot and prove SSH key ownership via `ssh-keygen -Y sign` + `verify`
      const sshKeyPath = path.join(tmpWorkDir, "foundry-bot-ed25519");
      execFileSync(
        "ssh-keygen",
        ["-t", "ed25519", "-N", "", "-C", "foundry-bot@foundry.localhost", "-f", sshKeyPath],
        { stdio: "pipe" }
      );
      const botPubKey = fs.readFileSync(`${sshKeyPath}.pub`, "utf-8").trim();

      const ownershipToken = `forgejo-key-ownership-proof-${Date.now()}`;
      const challengePath = path.join(tmpWorkDir, "ownership-challenge.txt");
      const allowedSignersPath = path.join(tmpWorkDir, "allowed_signers");
      fs.writeFileSync(challengePath, `${ownershipToken}\n`, "utf-8");
      fs.writeFileSync(
        allowedSignersPath,
        [
          `foundry-bot@foundry.localhost ${botPubKey}`,
          `forgejo@foundry.localhost ${serverPubKey}`,
        ].join("\n") + "\n",
        "utf-8"
      );

      execFileSync(
        "ssh-keygen",
        ["-Y", "sign", "-f", sshKeyPath, "-n", "gitea", challengePath],
        { stdio: "pipe" }
      );
      const sigFilePath = `${challengePath}.sig`;
      const sigContent = fs.readFileSync(sigFilePath, "utf-8");
      expect(sigContent).toContain("-----BEGIN SSH SIGNATURE-----");

      execFileSync(
        "ssh-keygen",
        [
          "-Y",
          "verify",
          "-f",
          allowedSignersPath,
          "-I",
          "foundry-bot@foundry.localhost",
          "-n",
          "gitea",
          "-s",
          sigFilePath,
        ],
        { input: fs.readFileSync(challengePath), stdio: ["pipe", "pipe", "pipe"] }
      );

      // Register foundry-bot SSH key (read_only: false so Git SSH push also works)
      const keyRes = await fetch(`${auth.url}/api/v1/admin/users/foundry-bot/keys`, {
        method: "POST",
        headers: { ...adminHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: `e2e-signed-gitops-${Date.now()}`,
          key: botPubKey,
          read_only: false,
        }),
      });
      expect(keyRes.status).toBe(201);
      const keyObj = (await keyRes.json()) as { id: number };
      uploadedKeyId = keyObj.id;

      // Reconcile repo with `signed-gitops` profile WITHOUT `--allow-unconfigured-signing-key`
      const reconciler = path.join(REPO_ROOT, "scripts", "reconcile-repos.mjs");
      const recOut = execFileSync(
        "node",
        [
          reconciler,
          "--spec",
          tmpLayerDir,
          "--mode",
          "reconcile",
          "--url",
          auth.url,
          "--token",
          auth.token,
        ],
        { encoding: "utf-8", stdio: "pipe" }
      );
      expect(recOut).not.toContain("signing_key_unconfigured");
      expect(recOut).not.toContain("signing_user_key_missing:foundry-bot");

      const auditOut = execFileSync(
        "node",
        [
          reconciler,
          "--spec",
          tmpLayerDir,
          "--mode",
          "audit",
          "--url",
          auth.url,
          "--token",
          auth.token,
        ],
        { encoding: "utf-8", stdio: "pipe" }
      );
      expect(auditOut).toContain("drift=0");

      // Confirm org, user, and repo Actions variables reconciled
      for (const [label, varUrl, expectedVal] of [
        ["repo FOUNDRY_SIGNING_FORMAT", `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/actions/variables/FOUNDRY_SIGNING_FORMAT`, "ssh"],
        ["repo SOFTWARE_FACTORY_ENABLED", `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/actions/variables/SOFTWARE_FACTORY_ENABLED`, "true"],
        ["org AGENT_RUNNER", `${auth.url}/api/v1/orgs/${tmpOrgName}/actions/variables/AGENT_RUNNER`, "ubuntu-slim"],
        ["org CI_RUNNER", `${auth.url}/api/v1/orgs/${tmpOrgName}/actions/variables/CI_RUNNER`, "ubuntu-slim"],
        ["org AI_GATEWAY_MODEL", `${auth.url}/api/v1/orgs/${tmpOrgName}/actions/variables/AI_GATEWAY_MODEL`, "model-a"],
        ["user AGENT_RUNNER", `${auth.url}/api/v1/user/actions/variables/AGENT_RUNNER`, "self-hosted"],
        ["user CI_RUNNER", `${auth.url}/api/v1/user/actions/variables/CI_RUNNER`, "self-hosted"],
      ]) {
        const varRes = await fetch(varUrl, { headers: adminHeaders });
        expect(varRes.status, `Expected 200 for ${label}`).toBe(200);
        const varJson = (await varRes.json()) as { data?: string; value?: string };
        expect(varJson.data ?? varJson.value, `Mismatch for ${label}`).toBe(expectedVal);
      }

      // Grant foundry-bot and foundry-reviewer write access on ephemeral repo
      for (const user of ["foundry-bot", "foundry-reviewer"]) {
        const collabRes = await fetch(
          `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/collaborators/${user}`,
          {
            method: "PUT",
            headers: { ...adminHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ permission: "write" }),
          }
        );
        expect([200, 204]).toContain(collabRes.status);
      }

      // 5. Git HTTPS transport check (clone over HTTP)
      const httpsCloneDir = path.join(tmpWorkDir, "clone-https");
      const authedHttpUrl = auth.url.replace("://", `://foundry-bot:${auth.botToken}@`);
      execFileSync(
        "git",
        ["clone", `${authedHttpUrl}/${auth.user}/${tmpRepoName}.git`, httpsCloneDir],
        { stdio: "pipe" }
      );
      expect(fs.existsSync(path.join(httpsCloneDir, ".git"))).toBe(true);

      // 6. Git SSH transport check + SSHSIG signed commit & signed tag push over SSH
      const sshCmd = `ssh -p ${sshPort} -i ${sshKeyPath} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o IdentitiesOnly=yes -o BatchMode=yes`;
      const sshEnv = { ...process.env, GIT_SSH_COMMAND: sshCmd };
      const sshCloneDir = path.join(tmpWorkDir, "clone-ssh");
      const sshRepoUrl = `ssh://git@${sshHost}:${sshPort}/${auth.user}/${tmpRepoName}.git`;

      execFileSync("git", ["clone", sshRepoUrl, sshCloneDir], { env: sshEnv, stdio: "pipe" });
      execFileSync("git", ["-C", sshCloneDir, "checkout", "-b", "feat/signed-gitops-proof"], {
        stdio: "pipe",
      });
      fs.writeFileSync(
        path.join(sshCloneDir, "signed-gitops.txt"),
        "Signed commit & tag over Git SSH transport\n",
        "utf-8"
      );
      execFileSync("git", ["-C", sshCloneDir, "add", "signed-gitops.txt"], { stdio: "pipe" });
      execFileSync(
        "git",
        [
          "-C",
          sshCloneDir,
          "-c",
          "user.name=foundry-bot",
          "-c",
          "user.email=foundry-bot@foundry.localhost",
          "-c",
          "gpg.format=ssh",
          "-c",
          `user.signingkey=${sshKeyPath}`,
          "commit",
          "-S",
          "-m",
          "feat(gitops): add SSHSIG signed commit over Git SSH",
        ],
        { stdio: "pipe" }
      );
      const signedCommitSha = execFileSync("git", ["-C", sshCloneDir, "rev-parse", "HEAD"], {
        encoding: "utf-8",
      }).trim();

      execFileSync(
        "git",
        [
          "-C",
          sshCloneDir,
          "-c",
          "user.name=foundry-bot",
          "-c",
          "user.email=foundry-bot@foundry.localhost",
          "-c",
          "gpg.format=ssh",
          "-c",
          `user.signingkey=${sshKeyPath}`,
          "tag",
          "-s",
          "v0.1.0-signed",
          "-m",
          "Signed release tag proof",
        ],
        { stdio: "pipe" }
      );
      // Verify signed tag locally against allowed_signers
      execFileSync(
        "git",
        [
          "-C",
          sshCloneDir,
          "-c",
          "gpg.format=ssh",
          "-c",
          `gpg.ssh.allowedSignersFile=${allowedSignersPath}`,
          "tag",
          "-v",
          "v0.1.0-signed",
        ],
        { stdio: "pipe" }
      );

      execFileSync(
        "git",
        ["-C", sshCloneDir, "push", "-u", "origin", "feat/signed-gitops-proof", "v0.1.0-signed"],
        { env: sshEnv, stdio: "pipe" }
      );

      const botCommitRes = await fetch(
        `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/git/commits/${signedCommitSha}`,
        { headers: adminHeaders }
      );
      expect(botCommitRes.status).toBe(200);
      const botCommit = (await botCommitRes.json()) as {
        commit?: { verification?: { verified?: boolean; signature?: string } };
      };
      expect(botCommit.commit?.verification?.signature).toContain("-----BEGIN SSH SIGNATURE-----");

      // 7. Open PR, independently approve, and verify Forgejo server-signed PR merge (`verified === true`)
      const prRes = await fetch(`${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/pulls`, {
        method: "POST",
        headers: { ...botHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "feat(gitops): signed PR for server-signed merge verification",
          head: "feat/signed-gitops-proof",
          base: "main",
          body: "Automated E2E proof for USC-0030.",
        }),
      });
      expect(prRes.status).toBe(201);
      const pr = (await prRes.json()) as { number: number };

      const reviewRes = await fetch(
        `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/pulls/${pr.number}/reviews`,
        {
          method: "POST",
          headers: { ...reviewerHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({
            event: "APPROVED",
            body: "Approved by independent reviewer account.",
          }),
        }
      );
      expect(reviewRes.status).toBe(200);

      const mergeRes = await fetch(
        `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/pulls/${pr.number}/merge`,
        {
          method: "POST",
          headers: { ...adminHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({
            Do: "squash",
            MergeTitleField: "feat(gitops): signed PR for server-signed merge verification",
            delete_branch_after_merge: true,
          }),
        }
      );
      expect(mergeRes.status, `PR merge failed: ${await mergeRes.clone().text()}`).toBe(200);

      const mainBranchRes = await fetch(
        `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/branches/main`,
        { headers: adminHeaders }
      );
      expect(mainBranchRes.status).toBe(200);
      const mainBranch = (await mainBranchRes.json()) as { commit?: { id?: string } };
      const mergeSha = mainBranch.commit?.id ?? "";
      expect(mergeSha).toMatch(/^[0-9a-f]{40}$/);

      const mergeCommitRes = await fetch(
        `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/git/commits/${mergeSha}`,
        { headers: adminHeaders }
      );
      expect(mergeCommitRes.status).toBe(200);
      const mergeCommit = (await mergeCommitRes.json()) as {
        commit?: { verification?: { verified?: boolean; signature?: string; reason?: string } };
      };
      expect(mergeCommit.commit?.verification?.signature).toContain("-----BEGIN SSH SIGNATURE-----");
      expect(
        mergeCommit.commit?.verification?.verified,
        `Server-signed merge commit must be verified (got reason=${mergeCommit.commit?.verification?.reason})`
      ).toBe(true);

      // 8. Webhook HMAC-SHA256 (`X-Forgejo-Signature`) verification
      const webhookSecret = crypto.randomBytes(24).toString("hex");
      let resolveDelivery!: (d: WebhookDelivery) => void;
      const deliveryPromise = new Promise<WebhookDelivery>((resolve) => {
        resolveDelivery = resolve;
      });
      webhookServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("ok");
          resolveDelivery({ headers: req.headers, rawBody: Buffer.concat(chunks) });
        });
      });
      await new Promise<void>((resolve) => webhookServer!.listen(0, "0.0.0.0", resolve));
      const hookPort = (webhookServer.address() as { port: number }).port;

      const hookCreateRes = await fetch(
        `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/hooks`,
        {
          method: "POST",
          headers: { ...adminHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "forgejo",
            active: true,
            events: ["push"],
            config: {
              url: `http://host.docker.internal:${hookPort}/webhook`,
              content_type: "json",
              secret: webhookSecret,
            },
          }),
        }
      );
      expect(hookCreateRes.status).toBe(201);
      const hookObj = (await hookCreateRes.json()) as { id: number };

      const hookTestRes = await fetch(
        `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/hooks/${hookObj.id}/tests`,
        { method: "POST", headers: adminHeaders }
      );
      expect(hookTestRes.status).toBe(204);

      const delivery = await Promise.race([
        deliveryPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Timed out waiting for Forgejo webhook delivery")), 15_000)
        ),
      ]);
      const expectedHmac = crypto
        .createHmac("sha256", webhookSecret)
        .update(delivery.rawBody)
        .digest("hex");
      const gotSig = String(
        delivery.headers["x-forgejo-signature"] ?? delivery.headers["x-gitea-signature"] ?? ""
      );
      expect(gotSig, "Webhook X-Forgejo-Signature must match HMAC-SHA256").toBe(expectedHmac);

      // 9. OCI container registry (`/v2/`) & Package Registry digest access
      const ociProbeRes = await fetch(`${auth.url}/v2/`);
      expect([200, 401]).toContain(ociProbeRes.status);
      if (ociProbeRes.status === 401) {
        const wwwAuth = ociProbeRes.headers.get("www-authenticate") ?? "";
        expect(wwwAuth.toLowerCase()).toContain("bearer");
        const basicAuth = Buffer.from(`${auth.user}:${auth.token}`).toString("base64");
        const tokenRes = await fetch(`${auth.url}/v2/token`, {
          headers: { Authorization: `Basic ${basicAuth}` },
        });
        expect(tokenRes.status).toBe(200);
        const tokenJson = (await tokenRes.json()) as { token?: string };
        expect(tokenJson.token).toBeTruthy();

        const ociAuthedRes = await fetch(`${auth.url}/v2/`, {
          headers: { Authorization: `Bearer ${tokenJson.token}` },
        });
        expect(ociAuthedRes.status).toBe(200);
      }

      const payloadBytes = Buffer.from(
        JSON.stringify({ schema: "usc-0030-digest-probe", repo: tmpRepoName, ts: Date.now() }) + "\n",
        "utf-8"
      );
      const expectedSha256 = crypto.createHash("sha256").update(payloadBytes).digest("hex");
      const pkgUrl = `${auth.url}/api/packages/${auth.user}/generic/${pkgName}/${pkgVersion}/manifest.json`;
      const pkgPutRes = await fetch(pkgUrl, {
        method: "PUT",
        headers: {
          Authorization: `token ${auth.token}`,
          "Content-Type": "application/json",
        },
        body: payloadBytes,
      });
      expect(pkgPutRes.status).toBe(201);

      const pkgGetRes = await fetch(pkgUrl, { headers: adminHeaders });
      expect(pkgGetRes.status).toBe(200);
      const downloadedBytes = Buffer.from(await pkgGetRes.arrayBuffer());
      const actualSha256 = crypto.createHash("sha256").update(downloadedBytes).digest("hex");
      expect(actualSha256).toBe(expectedSha256);
    } finally {
      if (webhookServer) {
        await new Promise<void>((resolve) => webhookServer!.close(() => resolve()));
      }
      if (uploadedKeyId !== null) {
        await fetch(`${auth.url}/api/v1/admin/users/foundry-bot/keys/${uploadedKeyId}`, {
          method: "DELETE",
          headers: adminHeaders,
        });
      }
      await fetch(
        `${auth.url}/api/v1/packages/${auth.user}/generic/${pkgName}/${pkgVersion}`,
        { method: "DELETE", headers: adminHeaders }
      ).catch(() => {});
      for (const userVar of ["AGENT_RUNNER", "CI_RUNNER"]) {
        await fetch(`${auth.url}/api/v1/user/actions/variables/${userVar}`, {
          method: "DELETE",
          headers: adminHeaders,
        }).catch(() => {});
      }
      if (createdOrg) {
        await fetch(`${auth.url}/api/v1/orgs/${tmpOrgName}`, {
          method: "DELETE",
          headers: adminHeaders,
        }).catch(() => {});
      }
      fs.rmSync(tmpWorkDir, { recursive: true, force: true });
      await fetch(`${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}`, {
        method: "DELETE",
        headers: adminHeaders,
      });
    }
  });
});
