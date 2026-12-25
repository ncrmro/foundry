// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { mintForgejoOidcToken } from "../s3-raw-artifact/index.mjs";
import { postCommitStatus, upsertStickyPreviewComment } from "../../scripts/pr-preview-feedback.mjs";
import { deletePrefix, resolvePagesPrefix, uploadDir } from "../../scripts/s3-assets.mjs";

/**
 * Build a zero-dependency uncompressed store ZIP (method 0) from a local directory.
 * Compatible with OIDC Pages `/api/upload` endpoints.
 * @param {string} localDir
 * @returns {{ zip: Buffer, count: number, rawBytes: number }}
 */
export function buildStoreZipDir(localDir) {
  /** @type {Array<{ rel: string, data: Buffer }>} */
  const files = [];
  /** @param {string} dir @param {string} base */
  const walk = (dir, base) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = base ? `${base}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        files.push({ rel, data: fs.readFileSync(full) });
      }
    }
  };
  walk(localDir, "");

  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;
  let rawBytes = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.rel, "utf-8");
    const crc = zlib.crc32(f.data) >>> 0;
    const size = f.data.length;
    rawBytes += size;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(size, 18);
    lfh.writeUInt32LE(size, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(size, 20);
    cdh.writeUInt32LE(size, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, f.data);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + size;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return {
    zip: Buffer.concat([...localParts, centralDir, eocd]),
    count: files.length,
    rawBytes,
  };
}

/**
 * Execute pages-publish in either `s3` (SigV4) or `oidc-pages` (`/api/upload`) auth_mode.
 * @param {{
 *   action?: "publish" | "delete",
 *   authMode?: "s3" | "oidc-pages",
 *   oidcAudience?: string,
 *   oidcJwt?: string,
 *   endpoint: string,
 *   bucket?: string,
 *   accessKey?: string,
 *   secretKey?: string,
 *   pagesPrefix?: string,
 *   pagesBaseUrl?: string,
 *   sourceDir?: string,
 *   kind?: "site" | "branch" | "pr" | "runs" | "tmp",
 *   ref?: string,
 *   owner?: string,
 *   repo?: string,
 *   forgejoApiUrl?: string,
 *   forgejoToken?: string,
 *   prNumber?: string,
 *   commitSha?: string,
 *   screenshotUrls?: string[],
 *   fetchImpl?: typeof fetch,
 * }} opts
 */
export async function runPagesPublish(opts) {
  const action = opts.action ?? "publish";
  const authMode = opts.authMode ?? "s3";
  const kind = opts.kind ?? "pr";
  const pagesPrefix = (opts.pagesPrefix ?? "pages").replace(/^\/+|\/+$/g, "");
  const endpoint = (opts.endpoint ?? "").replace(/\/$/, "");
  if (!endpoint) throw new Error("endpoint is required.");
  if (action === "delete" && kind === "site") {
    throw new Error("Refusing to delete permanent kind=site.");
  }

  const fullPrefix = resolvePagesPrefix({
    owner: opts.owner,
    repo: opts.repo,
    kind,
    ref: opts.ref,
    pagesBasePrefix: pagesPrefix,
  });
  const slug = fullPrefix.replace(new RegExp(`^${pagesPrefix}/`), "");
  const bucket = opts.bucket ?? "foundry";
  const baseUrl = (
    opts.pagesBaseUrl ||
    (authMode === "oidc-pages" ? endpoint : `${endpoint}/${bucket}/${pagesPrefix}`)
  ).replace(/\/$/, "");
  const previewUrl = `${baseUrl}/${slug}/`;

  let count = 0;
  let bytes = 0;

  if (authMode === "oidc-pages") {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const audience = opts.oidcAudience || new URL(endpoint).host;
    const jwt = opts.oidcJwt || (await mintForgejoOidcToken({ audience, fetchImpl }));
    if (action === "delete") {
      const delUrl = `${endpoint}/api/upload/${slug.split("/").map(encodeURIComponent).join("/")}`;
      const res = await fetchImpl(delUrl, {
        method: "DELETE",
        headers: { authorization: `Bearer ${jwt}` },
      });
      if (!res.ok && res.status !== 404) {
        throw new Error(`oidc-pages DELETE ${delUrl} failed (HTTP ${res.status}): ${await res.text()}`);
      }
      count = res.status === 404 ? 0 : 1;
    } else {
      const sourceDir = opts.sourceDir ?? "dist";
      const packed = buildStoreZipDir(sourceDir);
      const res = await fetchImpl(`${endpoint}/api/upload`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${jwt}`,
          "content-type": "application/zip",
          "x-pages-slug": slug,
        },
        body: new Uint8Array(packed.zip),
      });
      if (!res.ok) {
        throw new Error(`oidc-pages POST /api/upload failed (HTTP ${res.status}): ${await res.text()}`);
      }
      count = packed.count;
      bytes = packed.zip.length;
    }
  } else if (authMode === "s3") {
    const accessKey = opts.accessKey ?? "";
    const secretKey = opts.secretKey ?? "";
    if (!accessKey || !secretKey) {
      throw new Error("access_key and secret_key are required for auth_mode=s3.");
    }
    if (action === "delete") {
      const res = await deletePrefix({ endpoint, accessKey, secretKey, bucket, prefix: fullPrefix });
      count = res.deleted;
    } else {
      const sourceDir = opts.sourceDir ?? "dist";
      const res = await uploadDir({
        endpoint,
        accessKey,
        secretKey,
        bucket,
        prefix: fullPrefix,
        localDir: sourceDir,
        compressText: "none",
      });
      count = res.count;
      bytes = res.wireBytes;
    }
  } else {
    throw new Error(`Unsupported auth_mode "${authMode}" (expected s3 or oidc-pages).`);
  }

  const repoSlug = opts.owner && opts.repo ? `${opts.owner}/${opts.repo}` : "";
  if (opts.forgejoApiUrl && opts.forgejoToken && repoSlug) {
    if (action === "publish" && opts.commitSha) {
      await postCommitStatus({
        apiBase: opts.forgejoApiUrl,
        token: opts.forgejoToken,
        repoSlug,
        commitSha: opts.commitSha,
        kind,
        previewUrl,
      });
    }
    if (opts.prNumber) {
      await upsertStickyPreviewComment({
        apiBase: opts.forgejoApiUrl,
        token: opts.forgejoToken,
        repoSlug,
        prNumber: opts.prNumber,
        action,
        previewUrl,
        commitSha: opts.commitSha ?? "",
        screenshotUrls: opts.screenshotUrls ?? [],
      });
    }
  }

  return {
    url: previewUrl,
    preview_url: previewUrl,
    count,
    bytes,
    status: action === "delete" ? "deleted" : "published",
  };
}

/** @param {Record<string, string | number>} outputs */
function writeOutputs(outputs) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`);
  fs.appendFileSync(outPath, `${lines.join("\n")}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoEnv = process.env.GITHUB_REPOSITORY ?? "";
  const [envOwner = "", envRepo = ""] = repoEnv.split("/");
  const result = await runPagesPublish({
    action: /** @type {"publish" | "delete"} */ (process.env.INPUT_ACTION || "publish"),
    authMode: /** @type {"s3" | "oidc-pages"} */ (process.env.INPUT_AUTH_MODE || "s3"),
    oidcAudience: process.env.INPUT_OIDC_AUDIENCE || "",
    endpoint: process.env.INPUT_ENDPOINT || "",
    bucket: process.env.INPUT_BUCKET || "foundry",
    accessKey: process.env.INPUT_ACCESS_KEY || "",
    secretKey: process.env.INPUT_SECRET_KEY || "",
    pagesPrefix: process.env.INPUT_PAGES_PREFIX || "pages",
    pagesBaseUrl: process.env.INPUT_PAGES_BASE_URL || "",
    sourceDir: process.env.INPUT_SOURCE_DIR || "dist",
    kind: /** @type {"site" | "branch" | "pr" | "runs" | "tmp"} */ (process.env.INPUT_KIND || "pr"),
    ref: process.env.INPUT_REF || "",
    owner: process.env.INPUT_OWNER || envOwner,
    repo: process.env.INPUT_REPO || envRepo,
    forgejoApiUrl: process.env.INPUT_FORGEJO_API_URL || "",
    forgejoToken: process.env.INPUT_FORGEJO_TOKEN || "",
    prNumber: process.env.INPUT_PR_NUMBER || "",
    commitSha: process.env.INPUT_COMMIT_SHA || process.env.GITHUB_SHA || "",
    screenshotUrls: (process.env.INPUT_SCREENSHOT_URLS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  });
  writeOutputs(result);
  console.log(`[pages-publish] ${result.status} (${result.count} files, ${result.bytes}B) -> ${result.url}`);
}
