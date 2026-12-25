#!/usr/bin/env node
/**
 * Zero-dependency S3 SigV4 helper for Foundry's local RustFS instance.
 *
 * Ensures the single `foundry` bucket (anonymous `s3:GetObject` strictly on
 * `pages/*`, keeping `studio/*`, `forgejo/`, `cache/`, and `lake/` private)
 * and uploads asset directories with browser-renderable Content-Type headers.
 *
 * CLI usage:
 *   node scripts/s3-assets.mjs <prefix> <local-dir>
 *   node scripts/s3-assets.mjs --owner <o> --repo <r> --kind site|branch|pr|runs|artifact [--ref <id>] <local-dir>
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".har": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".webm": "video/webm",
  ".zip": "application/zip",
  ".parquet": "application/vnd.apache.parquet",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const COMPRESSIBLE_EXTS = new Set([".html", ".css", ".js", ".mjs", ".json", ".har", ".svg", ".md", ".txt"]);

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();

export async function s3Request({
  endpoint,
  accessKey,
  secretKey,
  method = "GET",
  pathname,
  query = "",
  body = Buffer.alloc(0),
  contentType,
  contentEncoding,
  region = process.env.RUSTFS_REGION ?? "us-east-1",
}) {
  const url = new URL(`${pathname}${query ? `?${query}` : ""}`, endpoint);
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const payloadHash = sha256(payload);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);

  const headers = {
    host: url.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...(contentType ? { "content-type": contentType } : {}),
    ...(contentEncoding ? { "content-encoding": contentEncoding } : {}),
  };
  const signedKeys = Object.keys(headers).sort();
  const canonicalHeaders = signedKeys.map((k) => `${k}:${headers[k]}\n`).join("");
  const signedHeaders = signedKeys.join(";");
  const canonicalQuery = query
    ? query.split("&").map((p) => (p.includes("=") ? p : `${p}=`)).sort().join("&")
    : "";
  const canonicalRequest = [
    method,
    url.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  return fetch(url, {
    method,
    headers: {
      ...headers,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body: method === "GET" || method === "HEAD" ? undefined : payload,
    signal: AbortSignal.timeout(20_000),
  });
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Mint a short-lived S3 SigV4 query-string presigned URL (GET or PUT) for one exact object key.
 * Zero external dependencies; uses UNSIGNED-PAYLOAD so workers can stream files with plain `curl -X PUT`.
 */
export function presignS3Url({
  endpoint,
  accessKey,
  secretKey,
  bucket,
  key,
  method = "GET",
  expiresSeconds = 900,
  region = process.env.RUSTFS_REGION ?? "us-east-1",
  now = new Date(),
}) {
  const cleanMethod = String(method).toUpperCase();
  if (cleanMethod !== "GET" && cleanMethod !== "PUT" && cleanMethod !== "HEAD") {
    throw new Error(`Unsupported presign method "${method}" (expected GET, PUT, or HEAD).`);
  }
  const expires = Math.max(1, Math.min(604800, Math.floor(Number(expiresSeconds) || 900)));
  const cleanBucket = String(bucket ?? "").replace(/^\/+|\/+$/g, "");
  const cleanKey = String(key ?? "").replace(/^\/+/, "");
  if (!cleanBucket || !cleanKey) {
    throw new Error("Both bucket and key are required to mint a presigned S3 URL.");
  }

  const encodedPath = `/${encodeRfc3986(cleanBucket)}/${cleanKey.split("/").map(encodeRfc3986).join("/")}`;
  const url = new URL(encodedPath, endpoint);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;

  const queryParams = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${accessKey}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expires)],
    ["X-Amz-SignedHeaders", "host"],
  ];
  const canonicalQuery = queryParams
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .sort()
    .join("&");

  const canonicalRequest = [
    cleanMethod,
    url.pathname,
    canonicalQuery,
    `host:${url.host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  return `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export async function ensureBucket({
  endpoint,
  accessKey,
  secretKey,
  bucket,
  publicRead = false,
  publicReadPrefix = "",
}) {
  const res = await s3Request({ endpoint, accessKey, secretKey, method: "PUT", pathname: `/${bucket}` });
  if (!res.ok && res.status !== 409) {
    throw new Error(`RustFS create bucket ${bucket} failed (${res.status}): ${await res.text()}`);
  }
  const cleanReadPrefix = String(publicReadPrefix ?? "").replace(/^\/+|\/+$/g, "");
  if (publicRead || cleanReadPrefix) {
    const resource = cleanReadPrefix
      ? `arn:aws:s3:::${bucket}/${cleanReadPrefix}/*`
      : `arn:aws:s3:::${bucket}/*`;
    const policy = JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: "*",
          Action: ["s3:GetObject"],
          Resource: [resource],
        },
      ],
    });
    const pol = await s3Request({
      endpoint,
      accessKey,
      secretKey,
      method: "PUT",
      pathname: `/${bucket}`,
      query: "policy",
      body: policy,
      contentType: "application/json",
    });
    if (!pol.ok) {
      throw new Error(`RustFS bucket policy ${bucket} failed (${pol.status}): ${await pol.text()}`);
    }
  }
}

export async function uploadDir({
  endpoint,
  accessKey,
  secretKey,
  bucket,
  prefix,
  localDir,
  compressText = (process.env.ASSET_COMPRESS_TEXT ?? "none").toLowerCase(),
}) {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "");
  const started = Date.now();
  let count = 0;
  let rawBytes = 0;
  let wireBytes = 0;
  const walk = async (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(localDir, full).split(path.sep).join("/");
        const key = cleanPrefix ? `${cleanPrefix}/${rel}` : rel;
        const ext = path.extname(entry.name).toLowerCase();
        const contentType = MIME[ext] ?? "application/octet-stream";
        const raw = fs.readFileSync(full);
        const shouldGzip = compressText === "gzip" && COMPRESSIBLE_EXTS.has(ext);
        const body = shouldGzip ? zlib.gzipSync(raw, { level: 6 }) : raw;
        rawBytes += raw.length;
        wireBytes += body.length;
        const res = await s3Request({
          endpoint,
          accessKey,
          secretKey,
          method: "PUT",
          pathname: `/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`,
          body,
          contentType,
          contentEncoding: shouldGzip ? "gzip" : undefined,
        });
        if (!res.ok) {
          throw new Error(`RustFS upload ${key} failed (${res.status}): ${await res.text()}`);
        }
        count += 1;
      }
    }
  };
  await walk(localDir);
  return {
    count,
    rawBytes,
    wireBytes,
    durationMs: Date.now() - started,
    compressText,
    url: `${endpoint.replace(/\/$/, "")}/${bucket}/${cleanPrefix}/`,
  };
}

function unescapeXml(value) {
  return String(value ?? "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function assertSafeSegments(value, label) {
  const segs = String(value ?? "").split("/").filter(Boolean);
  for (const s of segs) {
    if (s === "." || s === "..") {
      throw new Error(`Invalid ${label} "${value}": path traversal segments are forbidden.`);
    }
  }
}

/**
 * Delete all objects under an ephemeral preview prefix (e.g. PR close cleanup).
 * Refuses empty/broad prefixes and permanent `site` prefixes.
 */
export async function deletePrefix({ endpoint, accessKey, secretKey, bucket, prefix }) {
  const cleanPrefix = String(prefix ?? "").replace(/^\/+|\/+$/g, "");
  assertSafeSegments(cleanPrefix, "delete prefix");
  const segs = cleanPrefix.split("/").filter(Boolean);
  const isTmp = segs.length >= 3 && segs[1] === "tmp";
  const isEphemeralRepoPrefix =
    segs.length >= 5 && (segs[3] === "pr" || segs[3] === "branch" || segs[3] === "runs");
  if (!isTmp && !isEphemeralRepoPrefix) {
    throw new Error(
      `Refusing to delete broad or protected prefix "${cleanPrefix}" (allowed: pages/tmp/<slug> or pages/<owner>/<repo>/{pr,branch,runs}/<ref>)`
    );
  }
  const listPrefix = `${cleanPrefix}/`;
  let deleted = 0;
  let continuationToken = "";

  for (;;) {
    const params = [`list-type=2`, `prefix=${encodeRfc3986(listPrefix)}`];
    if (continuationToken) {
      params.push(`continuation-token=${encodeRfc3986(continuationToken)}`);
    }
    const listRes = await s3Request({
      endpoint,
      accessKey,
      secretKey,
      method: "GET",
      pathname: `/${bucket}`,
      query: params.join("&"),
    });
    if (listRes.status === 404) break;
    if (!listRes.ok) {
      throw new Error(`RustFS list ${listPrefix} failed (${listRes.status}): ${await listRes.text()}`);
    }
    const xml = await listRes.text();
    const keys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => unescapeXml(m[1]));
    for (const key of keys) {
      if (!key.startsWith(listPrefix)) continue;
      const encodedKey = key.split("/").map(encodeURIComponent).join("/");
      const delRes = await s3Request({
        endpoint,
        accessKey,
        secretKey,
        method: "DELETE",
        pathname: `/${bucket}/${encodedKey}`,
      });
      if (delRes.status === 404) continue;
      if (!delRes.ok) {
        throw new Error(`RustFS delete ${key} failed (${delRes.status}): ${await delRes.text()}`);
      }
      deleted += 1;
    }
    const nextMatch = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
    if (!nextMatch) break;
    continuationToken = unescapeXml(nextMatch[1]);
  }

  return { deleted, prefix: cleanPrefix };
}

const ARTIFACT_ID_RE = /^[A-Z][A-Z0-9]*-[0-9]{4,}$/;

export function resolvePagesPrefix({
  prefix,
  owner,
  repo,
  kind,
  ref,
  pagesBasePrefix = process.env.RUSTFS_PAGES_PREFIX ?? "pages",
}) {
  const clean = (v) => String(v ?? "").trim().replace(/^\/+|\/+$/g, "");
  const base = clean(pagesBasePrefix);
  const withBase = (rel) => {
    const r = clean(rel);
    if (!base) return r;
    return r === base || r.startsWith(`${base}/`) ? r : `${base}/${r}`;
  };
  if (prefix) {
    assertSafeSegments(prefix, "prefix");
    return withBase(prefix);
  }
  if (kind === "tmp") {
    const slug = clean(ref) || `scratch-${Date.now()}`;
    assertSafeSegments(slug, "tmp slug");
    return withBase(`tmp/${slug}`);
  }
  const o = clean(owner);
  const r = clean(repo);
  if (!o || !r) {
    throw new Error("Either <prefix>, --kind tmp --ref <slug>, or --owner <owner> --repo <repo> is required.");
  }
  assertSafeSegments(o, "owner");
  assertSafeSegments(r, "repo");
  const k = clean(kind) || "site";
  if (k === "site") return withBase(`${o}/${r}/site`);
  const id = clean(ref);
  if (!id) throw new Error(`--ref is required for --kind ${k} (e.g. branch name, PR number, run ID, or artifact ID).`);
  assertSafeSegments(id, "ref");
  if (k === "branch") return withBase(`${o}/${r}/branch/${id}`);
  if (k === "pr") {
    if (!/^[a-zA-Z0-9._-]+$/.test(id)) {
      throw new Error(`Invalid --ref "${id}" for --kind pr (expected single safe PR identifier).`);
    }
    return withBase(`${o}/${r}/pr/${id}`);
  }
  if (k === "runs") return withBase(`${o}/${r}/runs/${id}`);
  if (k === "artifact") {
    if (!ARTIFACT_ID_RE.test(id)) {
      throw new Error(`Invalid --ref "${id}" for --kind artifact (expected USC-0012 ID like PRD-0027 or WSA-0043).`);
    }
    return withBase(`${o}/${r}/${id}`);
  }
  throw new Error(`Unsupported --kind "${k}" (expected: site | branch | pr | runs | artifact | tmp).`);
}

/**
 * Resolve the private RustFS prefix for mutable `projected` ATIF-v1.8 stubs and
 * `lineage-graph-v1` drafts (`studio/plans/<owner>/<repo>/<ARTIFACT-ID>`).
 * Lives under `studio/*`, which is denied anonymous `s3:GetObject`.
 */
export function resolveStudioPlanPrefix({
  owner,
  repo,
  artifactId,
  studioBasePrefix = process.env.RUSTFS_STUDIO_PREFIX ?? "studio",
}) {
  const clean = (v) => String(v ?? "").trim().replace(/^\/+|\/+$/g, "");
  const base = clean(studioBasePrefix) || "studio";
  const o = clean(owner);
  const r = clean(repo);
  const id = clean(artifactId);
  if (!o || !r) {
    throw new Error("Both owner and repo are required for resolveStudioPlanPrefix.");
  }
  if (!ARTIFACT_ID_RE.test(id)) {
    throw new Error(`Invalid artifactId "${id}" (expected USC-0012 ID like PRD-0027 or WSA-0043).`);
  }
  return `${base}/plans/${o}/${r}/${id}`;
}

/**
 * Resolve the private per-repo compacted Parquet lineage index object key
 * (`studio/catalog/<owner>/<repo>/index.parquet`).
 */
export function resolveStudioCatalogKey({
  owner,
  repo,
  studioBasePrefix = process.env.RUSTFS_STUDIO_PREFIX ?? "studio",
}) {
  const clean = (v) => String(v ?? "").trim().replace(/^\/+|\/+$/g, "");
  const base = clean(studioBasePrefix) || "studio";
  const o = clean(owner);
  const r = clean(repo);
  if (!o || !r) {
    throw new Error("Both owner and repo are required for resolveStudioCatalogKey.");
  }
  return `${base}/catalog/${o}/${r}/index.parquet`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const flags = {};
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") continue;
    if (args[i].startsWith("--") && i + 1 < args.length) {
      flags[args[i].slice(2)] = args[++i];
    } else {
      positionals.push(args[i]);
    }
  }
  const endpoint = flags.endpoint ?? process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000";
  const accessKey = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
  const secretKey = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
  const bucket = flags.bucket ?? process.env.RUSTFS_ASSETS_BUCKET ?? process.env.RUSTFS_BUCKET ?? "foundry";

  if (positionals[0] === "presign") {
    const key = flags.key ?? positionals[1];
    if (!key) {
      console.error("Usage: node scripts/s3-assets.mjs presign --key <object-key> [--method GET|PUT] [--bucket foundry] [--expires 900]");
      process.exit(1);
    }
    const signed = presignS3Url({
      endpoint,
      accessKey,
      secretKey,
      bucket,
      key,
      method: flags.method ?? "GET",
      expiresSeconds: Number(flags.expires ?? 900),
    });
    process.stdout.write(`${signed}\n`);
    process.exit(0);
  }

  if (positionals[0] === "delete") {
    const prefix = resolvePagesPrefix({
      prefix: flags.prefix,
      owner: flags.owner,
      repo: flags.repo,
      kind: flags.kind,
      ref: flags.ref,
    });
    const res = await deletePrefix({ endpoint, accessKey, secretKey, bucket, prefix });
    console.log(`Deleted ${res.deleted} objects under ${bucket}/${res.prefix}/`);
    process.exit(0);
  }

  const localDir = flags.dir ?? (flags.prefix || flags.kind || flags.owner ? positionals[0] : positionals[1]);
  const rawPrefix = flags.prefix ?? (flags.kind || flags.owner ? undefined : positionals[0]);
  if (!localDir || (!rawPrefix && !flags.kind && !flags.owner)) {
    console.error(
      "Usage:\n" +
        "  node scripts/s3-assets.mjs <prefix> <local-dir>\n" +
        "  node scripts/s3-assets.mjs --prefix <prefix> <local-dir>\n" +
        "  node scripts/s3-assets.mjs --owner <owner> --repo <repo> --kind site|branch|pr|runs|artifact [--ref <id>] <local-dir>\n" +
        "  node scripts/s3-assets.mjs --kind tmp --ref <slug> <local-dir>\n" +
        "  node scripts/s3-assets.mjs delete --owner <owner> --repo <repo> --kind pr|branch|runs --ref <id>\n" +
        "  node scripts/s3-assets.mjs delete --kind tmp --ref <slug>\n" +
        "  node scripts/s3-assets.mjs presign --key <object-key> [--method GET|PUT] [--expires 900]"
    );
    process.exit(1);
  }
  const prefix = resolvePagesPrefix({
    prefix: rawPrefix,
    owner: flags.owner,
    repo: flags.repo,
    kind: flags.kind,
    ref: flags.ref,
  });
  const pagesBasePrefix = process.env.RUSTFS_PAGES_PREFIX ?? "pages";
  await ensureBucket({
    endpoint,
    accessKey,
    secretKey,
    bucket,
    publicReadPrefix: pagesBasePrefix,
  });
  const res = await uploadDir({ endpoint, accessKey, secretKey, bucket, prefix, localDir });
  console.log(
    `Uploaded ${res.count} files (${res.rawBytes}B raw -> ${res.wireBytes}B wire, mode=${res.compressText}, ${res.durationMs}ms) -> ${res.url}`
  );
}
