// @ts-check
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHarnessCommand,
  buildStrippedEnv,
  extractHarnessResponse,
  normalizeHarness,
  runCliHarness,
} from "./harness.mjs";

test("normalizeHarness accepts http, pi, claude, codex, agy and rejects unknown values", () => {
  assert.equal(normalizeHarness(""), "http");
  assert.equal(normalizeHarness("PI"), "pi");
  assert.equal(normalizeHarness("claude"), "claude");
  assert.equal(normalizeHarness("codex"), "codex");
  assert.equal(normalizeHarness("agy"), "agy");
  assert.throws(() => normalizeHarness("unknown-cli"), /Unknown agent harness/);
});

test("buildHarnessCommand keeps tokens out of argv and enforces api/tools invariants", () => {
  const secretToken = "sk-test-never-in-argv";
  const gatewayUrl = "https://gateway.example.com/v1";

  const piSpec = buildHarnessCommand({ harness: "pi", prompt: "review", model: "model-a", tools: "none", gatewayUrl, token: secretToken });
  assert.equal(piSpec.command, "pi");
  assert.ok(!piSpec.args.join(" ").includes(secretToken));
  assert.ok(piSpec.args.includes("--no-builtin-tools"));

  const claudeSpec = buildHarnessCommand({ harness: "claude", prompt: "review", model: "claude-fable-5-2", gatewayUrl, token: secretToken, readOnly: true });
  assert.equal(claudeSpec.command, "claude");
  assert.equal(claudeSpec.stdin, "review");
  assert.equal(claudeSpec.env.ANTHROPIC_BASE_URL, "https://gateway.example.com/anthropic");
  assert.equal(claudeSpec.env.ANTHROPIC_AUTH_TOKEN, secretToken);
  assert.ok(!claudeSpec.args.join(" ").includes(secretToken));

  const codexSpec = buildHarnessCommand({ harness: "codex", prompt: "review", model: "gpt-6.3-astra", gatewayUrl, token: secretToken, readOnly: true });
  assert.equal(codexSpec.command, "codex");
  assert.equal(codexSpec.env.AI_GATEWAY_BEARER_TOKEN, secretToken);
  assert.ok(codexSpec.args.includes("read-only"));
  assert.ok(!codexSpec.args.join(" ").includes(secretToken));

  const agySpec = buildHarnessCommand({ harness: "agy", prompt: "review", model: "gemini-4-neon", gatewayUrl, token: secretToken, readOnly: true });
  assert.equal(agySpec.command, "agy");
  assert.equal(agySpec.env.AI_GATEWAY_BEARER_TOKEN, secretToken);
  assert.ok(agySpec.args.includes("--sandbox"));
  assert.ok(!agySpec.args.join(" ").includes(secretToken));

  assert.throws(() => buildHarnessCommand({ harness: "codex", prompt: "p", model: "m", gatewayUrl, token: secretToken, tools: "none" }), /cannot enforce tools=none/);
});

test("buildStrippedEnv removes forge and cross-boundary credentials", () => {
  const clean = buildStrippedEnv({
    PATH: "/usr/bin",
    FORGEJO_TOKEN: "secret",
    GITHUB_TOKEN: "secret",
    LOCAL_OPENAI_API_KEY: "secret",
    AWS_SECRET_ACCESS_KEY: "secret",
    CUSTOM_BOT_TOKEN: "secret",
    RESIDENT_SECRET: "secret",
    PRIVATE_API_KEY: "secret",
  });
  assert.equal(clean.PATH, "/usr/bin");
  assert.equal(clean.CUSTOM_BOT_TOKEN, undefined);
  assert.equal(clean.RESIDENT_SECRET, undefined);
  assert.equal(clean.PRIVATE_API_KEY, undefined);
  assert.equal(clean.FORGEJO_TOKEN, undefined);
  assert.equal(clean.GITHUB_TOKEN, undefined);
  assert.equal(clean.LOCAL_OPENAI_API_KEY, undefined);
  assert.equal(clean.AWS_SECRET_ACCESS_KEY, undefined);
});

test("extractHarnessResponse extracts final text across pi, claude, codex, and agy", () => {
  assert.equal(
    extractHarnessResponse("pi", { stdout: '{"role":"assistant","content":[{"type":"text","text":"PI_OK"}]}\n' }),
    "PI_OK",
  );
  assert.equal(
    extractHarnessResponse("claude", { stdout: JSON.stringify({ type: "result", result: "CLAUDE_OK" }) }),
    "CLAUDE_OK",
  );
  assert.equal(
    extractHarnessResponse("codex", { stdout: '{"item":{"type":"agent_message","text":"CODEX_OK"}}\n' }),
    "CODEX_OK",
  );
  assert.equal(
    extractHarnessResponse("agy", { stdout: JSON.stringify({ result: "AGY_OK" }) }),
    "AGY_OK",
  );
});

test("runCliHarness fails closed when binary is missing", () => {
  assert.throws(
    () =>
      runCliHarness({
        harness: "claude",
        prompt: "hi",
        model: "claude-fable-5-2",
        gatewayUrl: "https://gateway.example.com",
        token: "tok",
        spawnImpl: /** @type {any} */ (() => ({ error: new Error("spawnSync claude ENOENT"), status: null })),
      }),
    /Failed to launch harness 'claude'/,
  );
});
