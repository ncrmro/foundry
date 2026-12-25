import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildStoreZipDir, runPagesPublish } from "./index.mjs";

test("buildStoreZipDir packs nested files with UTF-8 flag and rejects empty dirs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pages-publish-zip-"));
  try {
    assert.throws(() => buildStoreZipDir(tmp), /empty directory/);

    fs.mkdirSync(path.join(tmp, "assets"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "index.html"), "<h1>Hello</h1>");
    fs.writeFileSync(path.join(tmp, "assets", "app.js"), "console.log(1);");

    const res = buildStoreZipDir(tmp);
    assert.equal(res.count, 2);
    assert.equal(res.zip.readUInt32LE(0), 0x04034b50);
    assert.equal(res.zip.readUInt16LE(6), 0x0800);
    assert.ok(res.zip.includes(Buffer.from("index.html")));
    assert.ok(res.zip.includes(Buffer.from("assets/app.js")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runPagesPublish (oidc-pages) uses ?slug=...&tier=hot, supports subpath, and deletes cleanly", async () => {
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
      subpath: "screenshots",
      sourceDir: tmp,
      fetchImpl: mockFetch,
    });
    assert.equal(pub.status, "published");
    assert.equal(pub.count, 1);
    assert.equal(pub.url, "https://pages.example.com/example-org/wiki/pr/42/screenshots/");
    assert.equal(calls[0].method, "POST");
    assert.equal(
      calls[0].url,
      "https://pages.example.com/api/upload?slug=example-org%2Fwiki%2Fpr%2F42%2Fscreenshots&tier=hot"
    );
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
    assert.equal(calls[1].url, "https://pages.example.com/api/upload?slug=example-org%2Fwiki%2Fpr%2F42");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runPagesPublish validates action, normalized kind=site delete, and tmp delete ref", async () => {
  await assert.rejects(
    () =>
      runPagesPublish({
        action: "delet",
        authMode: "oidc-pages",
        oidcJwt: "test-jwt",
        endpoint: "https://pages.example.com",
        owner: "example-org",
        repo: "wiki",
        kind: "pr",
        ref: "42",
      }),
    /Unsupported action/
  );

  await assert.rejects(
    () =>
      runPagesPublish({
        action: "delete",
        authMode: "oidc-pages",
        oidcJwt: "test-jwt",
        endpoint: "https://pages.example.com",
        owner: "example-org",
        repo: "wiki",
        kind: " site ",
        ref: "1",
      }),
    /Refusing to delete permanent kind=site/
  );

  await assert.rejects(
    () =>
      runPagesPublish({
        action: "delete",
        authMode: "oidc-pages",
        oidcJwt: "test-jwt",
        endpoint: "https://pages.example.com",
        kind: "tmp",
        ref: "",
      }),
    /ref is required for action=delete/
  );
});
