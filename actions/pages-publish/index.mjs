// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { fetchWithRetry, mintForgejoOidcToken } from "../s3-raw-artifact/index.mjs";
import { postCommitStatus, upsertStickyPreviewComment } from "../../scripts/pr-preview-feedback.mjs";
import { deletePrefix, resolvePagesPrefix, uploadDir } from "../../scripts/s3-assets.mjs";

const VALID_ACTIONS = new Set(["publish", "delete"]);

/**
 * Build a zero-dependency uncompressed store ZIP (method 0, UTF-8 filenames) from a local directory.
 * Compatible with OIDC Pages `/api/upload?slug=...&tier=hot` endpoints.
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

  if (files.length === 0) {
    throw new Error(`Refusing to publish empty directory "${localDir}".`);
  }
  if (files.length > 65535) {
    throw new Error(`Directory "${localDir}" has ${files.length} files (exceeds ZIP32 65535-file limit).`);
  }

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
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(size, 18);
    lfh.writeUInt32LE(size, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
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
 * Execute pages-publish in either `s3` (SigV4) or `oidc-pages` (`/api/upload?slug=...&tier=hot`) auth_mode.
 * @param {{
 *   action?: "publish" | "delete" | string,
 *   authMode?: "s3" | "oidc-pages" | string,
 *   oidcAudience?: string,
 *   oidcJwt?: string,
 *   endpoint: string,
 *   bucket?: string,
 *   region?: string,
 *   accessKey?: string,
 *   secretKey?: string,
 *   pagesPrefix?: string,
 *   pagesBaseUrl?: string,
 *   sourceDir?: string,
 *   kind?: "site" | "branch" | "pr" | "runs" | "tmp" | string,
 *   ref?: string,
 *   subpath?: string,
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
  const action = String(opts.action ?? "publish").trim().toLowerCase();
  if (!VALID_ACTIONS.has(action)) {
    throw new Error(`Unsupported action "${opts.action}" (expected publish or delete).`);
  }
  const authMode = String(opts.authMode ?? "s3").trim().toLowerCase();
  const kind = /** @type {"site" | "branch" | "pr" | "runs" | "tmp"} */ (
    String(opts.kind ?? "pr").trim().toLowerCase()
  );
  const ref = String(opts.ref ?? "").trim();
  const subpath = String(opts.subpath ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (subpath && subpath.split("/").some((s) => s === "." || s === "..")) {
    throw new Error(`Invalid subpath "${opts.subpath}": path traversal segments are forbidden.`);
  }
  const pagesPrefix = String(opts.pagesPrefix ?? "pages").trim().replace(/^\/+|\/+$/g, "");
  const endpoint = String(opts.endpoint ?? "").trim().replace(/\/$/, "");
  if (!endpoint) throw new Error("endpoint is required.");
  if (action === "delete" && kind === "site") {
    throw new Error("Refusing to delete permanent kind=site.");
  }
  if (action === "delete" && !ref) {
    throw new Error(`ref is required for action=delete (kind=${kind}).`);
  }

  const baseResolved = resolvePagesPrefix({
    owner: opts.owner,
    repo: opts.repo,
    kind,
    ref,
    pagesBasePrefix: pagesPrefix,
  });
  const fullPrefix = subpath ? `${baseResolved}/${subpath}` : baseResolved;
  const prefixLead = pagesPrefix ? `${pagesPrefix}/` : "";
  const slug = prefixLead && fullPrefix.startsWith(prefixLead) ? fullPrefix.slice(prefixLead.length) : fullPrefix;
  const bucket = opts.bucket ?? "foundry";
  const explicitBaseUrl = String(opts.pagesBaseUrl ?? "").trim();
  const baseUrl = (
    explicitBaseUrl || (authMode === "oidc-pages" ? endpoint : `${endpoint}/${bucket}/${pagesPrefix}`)
  ).replace(/\/$/, "");

  const sourceDir = opts.sourceDir ?? "dist";
  const hasIndexHtml = action === "publish" && fs.existsSync(path.join(sourceDir, "index.html"));
  const appendIndex = authMode === "s3" && !explicitBaseUrl && hasIndexHtml;
  const previewUrl = appendIndex ? `${baseUrl}/${slug}/index.html` : `${baseUrl}/${slug}/`;

  let count = 0;
  let bytes = 0;

  if (authMode === "oidc-pages") {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const audience = opts.oidcAudience || new URL(endpoint).host;
    const jwt = opts.oidcJwt || (await mintForgejoOidcToken({ audience, fetchImpl }));
    if (action === "delete") {
      const delUrl = `${endpoint}/api/upload?slug=${encodeURIComponent(slug)}`;
      const res = await fetchWithRetry(
        delUrl,
        { method: "DELETE", headers: { authorization: `Bearer ${jwt}` } },
        { fetchImpl, maxRetries: 2, baseDelayMs: 200 }
      );
      if (!res.ok && res.status !== 404) {
        throw new Error(`oidc-pages DELETE ${delUrl} failed (HTTP ${res.status}): ${await res.text()}`);
      }
      count = res.status === 404 ? 0 : 1;
    } else {
      const packed = buildStoreZipDir(sourceDir);
      const uploadUrl = `${endpoint}/api/upload?slug=${encodeURIComponent(slug)}&tier=hot`;
      const res = await fetchWithRetry(
        uploadUrl,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${jwt}`,
            "content-type": "application/zip",
          },
          body: new Uint8Array(packed.zip),
        },
        { fetchImpl, maxRetries: 2, baseDelayMs: 200 }
      );
      if (!res.ok) {
        throw new Error(`oidc-pages POST ${uploadUrl} failed (HTTP ${res.status}): ${await res.text()}`);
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
    const prevRegion = process.env.RUSTFS_REGION;
    if (opts.region) process.env.RUSTFS_REGION = opts.region;
    try {
      if (action === "delete") {
        const res = await deletePrefix({ endpoint, accessKey, secretKey, bucket, prefix: fullPrefix });
        count = res.deleted;
      } else {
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
    } finally {
      if (opts.region) {
        if (prevRegion === undefined) delete process.env.RUSTFS_REGION;
        else process.env.RUSTFS_REGION = prevRegion;
      }
    }
  } else {
    throw new Error(`Unsupported auth_mode "${authMode}" (expected s3 or oidc-pages).`);
  }

  const prNumber = String(opts.prNumber || (kind === "pr" ? ref : "")).trim();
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
    if (prNumber) {
      await upsertStickyPreviewComment({
        apiBase: opts.forgejoApiUrl,
        token: opts.forgejoToken,
        repoSlug,
        prNumber,
        action: /** @type {"publish" | "delete"} */ (action),
        previewUrl,
        commitSha: opts.commitSha ?? "",
        screenshotUrls: opts.screenshotUrls ?? [],
      });
    }
  }

  return {
    url: previewUrl,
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

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const repoEnv = process.env.GITHUB_REPOSITORY ?? "";
  const [envOwner = "", envRepo = ""] = repoEnv.split("/");
  const result = await runPagesPublish({
    action: process.env.INPUT_ACTION || "publish",
    authMode: process.env.INPUT_AUTH_MODE || "s3",
    oidcAudience: process.env.INPUT_OIDC_AUDIENCE || "",
    endpoint: process.env.INPUT_ENDPOINT || "",
    bucket: process.env.INPUT_BUCKET || "foundry",
    region: process.env.INPUT_REGION || "us-east-1",
    accessKey: process.env.INPUT_ACCESS_KEY || "",
    secretKey: process.env.INPUT_SECRET_KEY || "",
    pagesPrefix: process.env.INPUT_PAGES_PREFIX || "pages",
    pagesBaseUrl: process.env.INPUT_PAGES_BASE_URL || "",
    sourceDir: process.env.INPUT_SOURCE_DIR || "dist",
    kind: process.env.INPUT_KIND || "pr",
    ref: process.env.INPUT_REF || "",
    subpath: process.env.INPUT_SUBPATH || "",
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
