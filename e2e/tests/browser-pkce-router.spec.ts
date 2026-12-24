import fs from "node:fs";
import path from "node:path";
import { expect, test as base, type Page } from "@playwright/test";
import { type PkceRouterHarness, startPkceRouterHarness } from "../src/pkce-router-harness.js";

const test = base.extend<{ harness: PkceRouterHarness }>({
  harness: async ({}, use) => {
    const harness = await startPkceRouterHarness();
    await use(harness);
    await harness.close();
  },
});

async function waitForRouterResult(page: Page, expectedStatus: number) {
  const result = page.locator("#result");
  await expect(result).toContainText(`"status":${expectedStatus}`);
  return JSON.parse((await result.textContent()) ?? "{}");
}

test.describe("USC-0019 User Stories — Browser PKCE Local-Model Evals", () => {
  test("Story 1 — Operator signs in with PKCE on the reviewed eval origin, runs a $0 local model, and loses the token on reload", async ({
    harness,
    page,
  }) => {
    await test.step("Open the reviewed eval workbench and complete OIDC PKCE (S256 + nonce) sign-in", async () => {
      await page.goto(harness.evalOrigin);
      await expect(page.locator("#auth-status")).toHaveText("signed-out");

      await page.click("#login-btn");
      await expect(page.locator("#auth-status")).toHaveText("signed-in");
    });

    await test.step("Confirm callback parameters are stripped and no token persists in browser storage", async () => {
      expect(page.url()).not.toContain("code=");
      expect(page.url()).not.toContain("state=");

      const storage = await page.evaluate(() => ({
        localKeys: Object.keys(localStorage),
        sessionKeys: Object.keys(sessionStorage),
      }));
      expect(storage.localKeys).toEqual([]);
      expect(storage.sessionKeys).toEqual([]);
    });

    await test.step("Run an approved local model and confirm server-derived eval priority ignores spoofed Client-Name", async () => {
      await page.click("#run-local-btn");
      const parsed = await waitForRouterResult(page, 200);

      expect(parsed.verifiedClientId).toBe("operator");
      expect(parsed.assignedPriority).toBe("eval");
      expect(parsed.body.model).toBe("local/workstation/model-a");
      expect(parsed.body.choices[0].message.content).toContain("prd-10-launch");
    });

    await test.step("Attempt a paid hosted model from the same authenticated tab and verify default-deny 403", async () => {
      await page.click("#run-paid-btn");
      const parsed = await waitForRouterResult(page, 403);
      expect(parsed.body.error).toBe("model_not_allowed");
    });

    await test.step("Reload the workbench and confirm the memory-only token is gone", async () => {
      await page.reload();
      await expect(page.locator("#auth-status")).toHaveText("signed-out");
    });
  });

  test("Story 2 — Tampered OAuth state is rejected visibly, untrusted pages are blocked by CORS, and CSP + text rendering neutralize hostile ATIF", async ({
    harness,
    page,
  }) => {
    await test.step("Reject a tampered OAuth callback state visibly instead of exchanging a token", async () => {
      await page.goto(`${harness.evalOrigin}/auth/callback?code=fake-code&state=tampered-state`);
      await expect(page.locator("#auth-status")).toHaveText("auth-error:missing-pkce-state");
      expect(page.url()).not.toContain("code=");
    });

    await test.step("Block cross-origin router calls from an untrusted uploaded page after real CORS preflight", async () => {
      await page.goto(harness.pagesOrigin);
      await page.click("#probe-btn");
      await expect(page.locator("#probe-out")).toContainText("blocked:TypeError");

      const preflight = harness.auditLog.find(
        (r) => r.method === "OPTIONS" && r.origin === harness.pagesOrigin,
      );
      const postAttempt = harness.auditLog.find(
        (r) => r.method === "POST" && r.origin === harness.pagesOrigin,
      );
      expect(preflight?.reason).toBe("cors_preflight_origin_omitted");
      expect(postAttempt).toBeUndefined();
    });

    await test.step("Load hostile ATIF fixture data and verify inert text rendering plus strict CSP nonce enforcement", async () => {
      await page.goto(harness.evalOrigin);
      await page.click("#render-hostile-btn");

      await expect(page.locator("#atif-out")).toContainText('<img src=x onerror="window.__xss=1">');
      await expect(page.locator("#atif-out img")).toHaveCount(0);

      // Inject an un-nonced inline script to prove the per-response CSP actively blocks script execution
      await page.evaluate(() => {
        const s = document.createElement("script");
        s.textContent = "window.__xss = 1;";
        document.body.appendChild(s);
      });
      const state = await page.evaluate(() => ({
        xss: (window as unknown as { __xss?: number }).__xss,
        cspViolations: (window as unknown as { __cspViolations?: number }).__cspViolations,
      }));
      expect(state.xss).toBeUndefined();
      expect(state.cspViolations).toBeGreaterThanOrEqual(1);
    });
  });

  test("Story 3 — Client-side chat talks to upstream PKCE Agent Router, updates eval JSON state, and enforces ETag concurrency", async ({
    harness,
    page,
    request,
  }) => {
    const stateFile = path.join(harness.stateDir, "ev-0019.state.json");

    await test.step("Operator signs in with PKCE and asks the client-side chat to evaluate Candidate A", async () => {
      await page.goto(harness.evalOrigin);
      await expect(page.locator("#state-status")).toHaveText("state:empty");

      await page.click("#login-btn");
      await expect(page.locator("#auth-status")).toHaveText("signed-in");

      await page.fill("#chat-input", "Approve Candidate A after checking local lineage");
      await page.click("#chat-send-btn");
      await expect(page.locator("#state-status")).toHaveText("state:saved:v1");
      await expect(page.locator("#chat-log")).toContainText("Evaluated prompt via local/workstation/model-a");

      const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      expect(onDisk.version).toBe(1);
      expect(onDisk.data.pick).toBe("Candidate A");
      expect(onDisk.data.verdict).toBe("approved");
      expect(onDisk.data.last_model).toBe("local/workstation/model-a");
      expect(onDisk.data.chat_turns).toHaveLength(2);
    });

    await test.step("Reloading the browser clears the memory-only PKCE token but restores chat & eval JSON state from disk", async () => {
      await page.reload();
      await expect(page.locator("#auth-status")).toHaveText("signed-out");
      await expect(page.locator("#state-status")).toHaveText("state:loaded:v1");
      await expect(page.locator("#chat-log")).toContainText("Approve Candidate A after checking local lineage");
    });

    await test.step("Stale ETag write is rejected with 412 Precondition Failed instead of clobbering chat-updated state", async () => {
      const staleResp = await request.put(`${harness.evalOrigin}/api/state?key=ev-0019`, {
        headers: { "If-Match": '"v0"', "X-Actor": "playwright-agent" },
        data: { pick: "Candidate B", verdict: "stale-overwrite" },
      });
      expect(staleResp.status()).toBe(412);
    });

    await test.step("Background agent reads current ETag, appends oracle verification (v2), and browser displays it", async () => {
      const getResp = await request.get(`${harness.evalOrigin}/api/state?key=ev-0019`);
      const etag = getResp.headers()["etag"];
      const current = await getResp.json();
      expect(etag).toBe('"v1"');

      const updateResp = await request.put(`${harness.evalOrigin}/api/state?key=ev-0019`, {
        headers: { "If-Match": etag, "X-Actor": "playwright-agent" },
        data: { ...current.data, agent_audit: "oracle-verified" },
      });
      expect(updateResp.status()).toBe(200);
      expect(updateResp.headers()["etag"]).toBe('"v2"');

      const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      expect(onDisk.version).toBe(2);
      expect(onDisk.updated_by).toBe("playwright-agent");
      expect(onDisk.data.agent_audit).toBe("oracle-verified");

      await page.reload();
      await expect(page.locator("#state-status")).toHaveText("state:loaded:v2");
      await expect(page.locator("#state-view")).toContainText('"agent_audit":"oracle-verified"');
      await expect(page.locator("#chat-log")).toContainText("Evaluated prompt via local/workstation/model-a");
    });
  });
});

test.describe("USC-0019 Reference Gateway Contract — Token Isolation, Path Allowlist & Quotas", () => {
  test("Rejects wrong-audience CLI tokens, expired tokens, arbitrary upstreams, oversized bodies, and rate-limit bursts", async ({
    harness,
    request,
  }) => {
    await test.step("Reject CLI tokens (wrong audience) and expired browser tokens", async () => {
      const cliToken = harness.mintCustomJwt({
        iss: `${harness.idpOrigin}/oauth2/openid/pi-cli`,
        aud: "pi-cli",
      });
      const cliResp = await request.post(`${harness.routerOrigin}/v1/chat/completions`, {
        headers: { Authorization: `Bearer ${cliToken}` },
        data: { model: "local/workstation/model-a" },
      });
      expect(cliResp.status()).toBe(403);

      const expiredToken = harness.mintCustomJwt({}, { expired: true });
      const expResp = await request.post(`${harness.routerOrigin}/v1/chat/completions`, {
        headers: { Authorization: `Bearer ${expiredToken}` },
        data: { model: "local/workstation/model-a" },
      });
      expect(expResp.status()).toBe(401);
    });

    await test.step("Reject arbitrary /upstream/* paths and oversized request bodies", async () => {
      const token = harness.mintCustomJwt({});

      const upstreamResp = await request.post(`${harness.routerOrigin}/upstream/custom/v1/generate`, {
        headers: { Authorization: `Bearer ${token}` },
        data: { model: "local/workstation/model-a" },
      });
      expect(upstreamResp.status()).toBe(403);

      const bigResp = await request.post(`${harness.routerOrigin}/v1/chat/completions`, {
        headers: { Authorization: `Bearer ${token}` },
        data: { model: "local/workstation/model-a", padding: "x".repeat(12_000) },
      });
      expect(bigResp.status()).toBe(413);
    });

    await test.step("Enforce per-subject rate limits so browser eval loops cannot starve local GPUs", async () => {
      const token = harness.mintCustomJwt({ preferred_username: "rate-limited-user" });
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        const resp = await request.post(`${harness.routerOrigin}/v1/chat/completions`, {
          headers: { Authorization: `Bearer ${token}` },
          data: { model: "local/workstation/model-a" },
        });
        statuses.push(resp.status());
      }
      expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
      expect(statuses[5]).toBe(429);
    });
  });
});
