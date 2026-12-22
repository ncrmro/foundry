import { test } from "../src/evidence.js";
import { ForgejoPage } from "../src/pom/forgejo.page.js";
import { loadDevAuthEnv } from "../src/runtime.js";

test.describe("foundry stack setup checks", () => {
  test("verifies clean-port spoof protection and Actions runner online status once per run", async ({
    evidencePage,
  }) => {
    const auth = loadDevAuthEnv();
    const fj = new ForgejoPage(evidencePage);

    await fj.verifyCleanPortBlocksSpoof(
      auth.FORGEJO_URL,
      auth.AUTO_LOGIN_HEADER_SECRET,
      auth.FORGEJO_ADMIN_USER
    );
    await fj.verifyRunnerOnline("foundry-local-runner");
  });
});
