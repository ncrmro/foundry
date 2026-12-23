import crypto from "node:crypto";
import fs from "node:fs";
import { test as base } from "@playwright/test";
import { ensureUser } from "../../scripts/provision-user.mjs";
import { evidenceEnabled, loadAuthEnv, loadRepoSpec } from "./env.js";
import type { EvalModelSpec } from "./eval-models.js";
import { ForgejoPage } from "./pom/forgejo.page.js";

export interface E2eUser {
  username: string;
  password: string;
  token: string;
}

export const test = base.extend<{
  e2eRepos: string[];
  evalModel: EvalModelSpec;
  e2eUser: E2eUser;
  fj: ForgejoPage;
}>({
  e2eRepos: [["wiki"], { option: true }],
  evalModel: [{ id: "oracle", slug: "oracle", kind: "oracle", protocol: "oracle" }, { option: true }],

  contextOptions: async ({ contextOptions }, use, testInfo) => {
    if (!evidenceEnabled) {
      await use(contextOptions);
      return;
    }
    const harPath = testInfo.outputPath("network.har");
    await use({
      ...contextOptions,
      recordHar: { path: harPath, mode: "minimal", content: "omit" },
    });
    if (fs.existsSync(harPath)) {
      await testInfo.attach("network.har", { path: harPath, contentType: "application/json" });
    }
  },

  e2eUser: async ({ e2eRepos }, use, testInfo) => {
    const auth = loadAuthEnv();
    if (!auth.token) {
      throw new Error("FORGEJO_TOKEN missing (run pnpm bootstrap first)");
    }
    const suffix = crypto.randomBytes(4).toString("hex");
    const username = `e2e-${testInfo.workerIndex}-${suffix}`;
    const repos = e2eRepos.map((name) => {
      const r = loadRepoSpec(name);
      return `${r.owner}/${r.name}`;
    });

    const created = await test.step(
      "auth.provision-user",
      async () =>
        ensureUser({
          baseUrl: auth.url,
          adminToken: auth.token,
          username,
          email: `${username}@foundry.localhost`,
          repos,
          permission: "admin",
          allowMergeBranch: "main",
        }),
      { box: true }
    );

    await use({ username: created.username, password: created.password, token: created.token });
  },

  fj: async ({ page, e2eUser }, use, testInfo) => {
    const fj = new ForgejoPage(page, testInfo, e2eUser.username);
    await fj.login(e2eUser.username, e2eUser.password);
    await use(fj);
  },
});

export { expect } from "@playwright/test";
