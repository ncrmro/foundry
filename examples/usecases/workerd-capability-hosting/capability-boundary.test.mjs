import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import appWorker from "./app-worker.mjs";
import routerWorker from "./platform-router.mjs";
import previewWorker from "./preview-worker.mjs";
import s3JailWorker, { sanitizeRelativePath } from "./s3-jail.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));

function makeWiredSystem({ s3Configured = true } = {}) {
  const upstreamCalls = [];
  const fakeFetch = async (url, init) => {
    upstreamCalls.push({ url, method: init.method, headers: init.headers });
    return new Response(`asset:${new URL(url).pathname}`, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  };

  const baseS3Env = s3Configured
    ? {
        S3_STATIC_BASE_URL: "http://foundry-rustfs:9000/foundry/pages/example-org",
        S3_REGION: "us-east-1",
        S3_ACCESS_KEY_ID: "AKIAEXAMPLEKEY",
        S3_SECRET_ACCESS_KEY: "super-secret-example-key",
      }
    : {};

  const wikiJailBinding = {
    fetch: (req) => s3JailWorker.fetch(req, { ...baseS3Env, PREFIX: "prod/wiki" }, null, fakeFetch),
  };
  const previewJailBinding = {
    fetch: (req) => s3JailWorker.fetch(req, { ...baseS3Env, PREFIX: "preview" }, null, fakeFetch),
  };

  // App and preview isolates receive ONLY jailed service bindings, never raw S3 secrets.
  const wikiEnv = Object.freeze({ ASSETS: wikiJailBinding });
  const previewEnv = Object.freeze({ PREVIEW_ASSETS: previewJailBinding });

  const routerEnv = Object.freeze({
    PROD_HOST: "wiki.example.com",
    PREVIEW_DOMAIN: "preview.example.com",
    WIKI_APP: { fetch: (req) => appWorker.fetch(req, wikiEnv) },
    PREVIEW_APP: { fetch: (req) => previewWorker.fetch(req, previewEnv) },
  });

  return { routerEnv, wikiEnv, previewEnv, upstreamCalls };
}

test("router dispatches prod wiki through jailed SigV4 binding without leaking secrets to app isolate", async () => {
  const { routerEnv, wikiEnv, upstreamCalls } = makeWiredSystem();
  assert.equal("S3_SECRET_ACCESS_KEY" in wikiEnv, false);

  const res = await routerWorker.fetch(new Request("https://wiki.example.com/docs/"), routerEnv);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-foundry-worker"), "wiki-app");
  assert.equal(await res.text(), "asset:/foundry/pages/example-org/prod/wiki/docs/index.html");

  assert.equal(upstreamCalls.length, 1);
  assert.equal(
    upstreamCalls[0].url,
    "http://foundry-rustfs:9000/foundry/pages/example-org/prod/wiki/docs/index.html",
  );
  assert.match(upstreamCalls[0].headers.Authorization, /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLEKEY\//);
  assert.ok(upstreamCalls[0].headers["x-amz-date"]);
});

test("router dispatches PR previews under scoped /pr/<num>/ prefix with noindex and no-store", async () => {
  const { routerEnv, previewEnv, upstreamCalls } = makeWiredSystem();
  assert.equal("S3_SECRET_ACCESS_KEY" in previewEnv, false);

  const res = await routerWorker.fetch(
    new Request("https://pr-42.preview.example.com/guide"),
    routerEnv,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-foundry-worker"), "preview-app");
  assert.equal(res.headers.get("x-foundry-preview-pr"), "42");
  assert.equal(res.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(
    upstreamCalls[0].url,
    "http://foundry-rustfs:9000/foundry/pages/example-org/preview/pr/42/guide",
  );
});

test("s3-jail fails closed on missing credentials, unsupported methods, and path traversal", async () => {
  const unconfigured = makeWiredSystem({ s3Configured: false });
  const res503 = await routerWorker.fetch(
    new Request("https://wiki.example.com/"),
    unconfigured.routerEnv,
  );
  assert.equal(res503.status, 503);

  const configured = makeWiredSystem({ s3Configured: true });
  const res405 = await routerWorker.fetch(
    new Request("https://wiki.example.com/index.html", { method: "DELETE" }),
    configured.routerEnv,
  );
  assert.equal(res405.status, 405);

  for (const rawBad of ["/../secret", "/%2e%2e/forgejo/secret", "/docs/..%2f..%2fstudio/plan.json", "/a%00b", "/%252e%252e/x", "/a%5cb"]) {
    assert.equal(sanitizeRelativePath(rawBad), null, `expected sanitizeRelativePath to reject ${rawBad}`);
  }

  for (const badPath of ["/%252e%252e/forgejo/secret", "/docs/..%2f..%2fstudio/plan.json", "/a%00b", "/a%5cb"]) {
    const res400 = await routerWorker.fetch(
      new Request(`https://wiki.example.com${badPath}`),
      configured.routerEnv,
    );
    assert.equal(res400.status, 400, `expected 400 for ${badPath}`);
  }
  assert.equal(configured.upstreamCalls.length, 0);

  // Even if WHATWG URL normalizes /%2e%2e/ before Request reaches the worker,
  // s3-jail still confines the fetch strictly under the configured PREFIX.
  const normalizedRes = await routerWorker.fetch(
    new Request("https://pr-42.preview.example.com/%2e%2e/prod/wiki/secret"),
    configured.routerEnv,
  );
  assert.equal(normalizedRes.status, 200);
  assert.equal(
    configured.upstreamCalls[0].url,
    "http://foundry-rustfs:9000/foundry/pages/example-org/preview/pr/42/prod/wiki/secret",
  );
});

test("router rejects unknown hosts and nested preview subdomains, and exposes /_workerd/healthz", async () => {
  const { routerEnv } = makeWiredSystem();

  const health = await routerWorker.fetch(
    new Request("https://wiki.example.com/_workerd/healthz"),
    routerEnv,
  );
  assert.equal(health.status, 200);
  const body = await health.json();
  assert.equal(body.ok, true);

  for (const badHost of ["https://unknown.example.com/", "https://a.pr-42.preview.example.com/", "https://pr-0.preview.example.com/"]) {
    const res = await routerWorker.fetch(new Request(badHost), routerEnv);
    assert.equal(res.status, 404, `expected 404 for ${badHost}`);
  }
});

test("workerd.capnp isolates app/preview workers to no-egress and binds S3 secrets only to s3-jail workers", () => {
  const capnp = fs.readFileSync(path.join(DIR, "workerd.capnp"), "utf-8");
  const wikiBlock = capnp.match(/const wikiAppWorker[\s\S]*?;\n/)?.[0] || "";
  const previewBlock = capnp.match(/const previewAppWorker[\s\S]*?;\n/)?.[0] || "";
  assert.ok(wikiBlock.includes('globalOutbound = "no-egress"'));
  assert.ok(previewBlock.includes('globalOutbound = "no-egress"'));
  assert.equal(wikiBlock.includes("S3_SECRET_ACCESS_KEY"), false);
  assert.equal(previewBlock.includes("S3_SECRET_ACCESS_KEY"), false);
  assert.ok(capnp.includes('allow = ["private"]'));
  assert.ok(capnp.includes('deny = ["public"]'));
});
