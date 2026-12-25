import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildStoreZipDir, runPagesPublish } from "./index.mjs";

test("buildStoreZipDir packs nested files into an uncompressed store ZIP", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pages-publish-zip-"));
  try {
    fs.mkdirSync(path.join(tmp, "assets"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "index.html"), "<h1>Hello</h1>");
    fs.writeFileSync(path.join(tmp, "assets", "app.js"), "console.log(1);");

    const res = buildStoreZipDir(tmp);
    assert.equal(res.count, 2);
    assert.equal(res.zip.readUInt32LE(0), 0x04034b50);
    assert.ok(res.zip.includes(Buffer.from("index.html")));
    assert.ok(res.zip.includes(Buffer.from("assets/app.js")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runPagesPublish (oidc-pages) publishes ZIP to /api/upload and deletes on action=delete", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pages-publish-oidc-"));
  try {
    fs.writeFileSync(path.join(tmp, "index.html"), "<h1>PR 42</h1>");
    /** @type {Array<{ url: string, method: string, headers: Record<string, string> }>} */
    const calls = [];
    const mockFetch = async (url, init = {}) => {
      calls.push({
        url: String(url),
        method: String(init.method ?? "GET"),
        headers: /** @type {Record<string, string>} */ (init.headers ?? {}),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const pub = await runPagesPublish({
      action: "publish",
      authMode: "oidc-pages",
      oidcJwt: "test-jwt",
      endpoint: "https://pages.example.com",
      owner: "example-org",
      repo: "wiki",
      kind: "pr",
      ref: "42",
      sourceDir: tmp,
      fetchImpl: mockFetch,
    });
    assert.equal(pub.status, "published");
    assert.equal(pub.count, 1);
    assert.equal(pub.url, "https://pages.example.com/example-org/wiki/pr/42/");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, "https://pages.example.com/api/upload");
    assert.equal(calls[0].headers["x-pages-slug"], "example-org/wiki/pr/42");
    assert.equal(calls[0].headers.authorization, "Bearer test-jwt");

    const del = await runPagesPublish({
      action: "delete",
      authMode: "oidc-pages",
      oidcJwt: "test-jwt",
      endpoint: "https://pages.example.com",
      owner: "example-org",
      repo: "wiki",
      kind: "pr",
      ref: "42",
      fetchImpl: mockFetch,
    });
    assert.equal(del.status, "deleted");
    assert.equal(calls[1].method, "DELETE");
    assert.equal(calls[1].url, "https://pages.example.com/api/upload/example-org/wiki/pr/42");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runPagesPublish refuses deleting permanent kind=site", async () => {
  await assert.rejects(
    () =>
      runPagesPublish({
        action: "delete",
        authMode: "oidc-pages",
        oidcJwt: "test-jwt",
        endpoint: "https://pages.example.com",
        owner: "example-org",
        repo: "wiki",
        kind: "site",
      }),
    /Refusing to delete permanent kind=site/
  );
});
