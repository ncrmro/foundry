// @ts-check
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const MIME = {
  ".json": "application/json; charset=utf-8",
  ".har": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

/** @param {string | Buffer} data */
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
/** @param {string | Buffer} key @param {string} data */
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();
/** @param {string} v */
const enc = (v) => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * Emit a Forgejo/GitHub runner mask directive to stdout (never stderr).
 * @param {string} value
 * @param {NodeJS.WritableStream} [out]
 */
export function emitMask(value, out = process.stdout) {
  if (value) out.write(`::add-mask::${value}\n`);
}

/**
 * Mint a short-lived Forgejo/GitHub Actions OIDC JWT for a specific audience and mask it on stdout.
 * @param {{ audience: string, requestUrl?: string, requestToken?: string, fetchImpl?: typeof fetch, out?: NodeJS.WritableStream }} opts
 */
export async function mintForgejoOidcToken(opts) {
  const requestUrl = opts.requestUrl ?? process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "";
  const requestToken = opts.requestToken ?? process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? "";
  if (!requestUrl || !requestToken) {
    throw new Error("Forgejo OIDC unavailable: ACTIONS_ID_TOKEN_REQUEST_URL/TOKEN not set (enable-openid-connect: true required).");
  }
  const sep = requestUrl.includes("?") ? "&" : "?";
  const url = `${requestUrl}${sep}audience=${encodeURIComponent(opts.audience)}`;
  const res = await fetchWithRetry(
    url,
    { method: "GET", headers: { authorization: `Bearer ${requestToken}`, accept: "application/json" } },
    { fetchImpl: opts.fetchImpl, maxRetries: 2, baseDelayMs: 200 },
  );
  if (!res.ok) {
    throw new Error(`OIDC token request failed (HTTP ${res.status}): ${(await res.text().catch(() => "")).slice(0, 160)}`);
  }
  /** @type {any} */
  const data = await res.json();
  const jwt = String(data?.value ?? "").trim();
  if (!jwt) throw new Error("OIDC token response did not include a non-empty 'value'.");
  emitMask(jwt, opts.out);
  return jwt;
}

/**
 * Build a minimal zero-dependency uncompressed ZIP (store method 0) containing one file.
 * @param {string} filename
 * @param {Buffer} data
 */
export function buildStoreZip(filename, data) {
  const nameBuf = Buffer.from(filename, "utf-8");
  const crc = zlib.crc32(data) >>> 0;
  const size = data.length;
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

  const cdOffset = lfh.length + nameBuf.length + data.length;
  const cdSize = cdh.length + nameBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lfh, nameBuf, data, cdh, nameBuf, eocd]);
}

/**
 * Enforce prefix jailing: block traversal, absolute paths, public `pages/` writes, and out-of-prefix keys.
 * @param {string} key
 * @param {string} [allowedPrefix]
 * @returns {string}
 */
export function validateScopedKey(key, allowedPrefix = "") {
  const clean = String(key ?? "").replace(/^\/+/, "");
  if (!clean) throw new Error("Object key is required.");
  const segments = clean.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`Invalid object key "${key}": empty or traversal segment.`);
  }
  if (segments[0] === "pages") {
    throw new Error(`Refusing artifact key under public "pages/" prefix: "${clean}".`);
  }
  if (allowedPrefix) {
    const cleanPrefix = String(allowedPrefix).replace(/^\/+/, "");
    const prefixSegs = cleanPrefix.replace(/\/+$/, "").split("/");
    if (!cleanPrefix || prefixSegs.some((s) => s === "" || s === "." || s === "..") || prefixSegs[0] === "pages") {
      throw new Error(`Invalid allowed_prefix "${allowedPrefix}".`);
    }
    const exactMatch = clean === cleanPrefix;
    const prefixWithSlash = cleanPrefix.endsWith("/") ? cleanPrefix : `${cleanPrefix}/`;
    if (!exactMatch && !clean.startsWith(prefixWithSlash)) {
      throw new Error(`Key "${clean}" escapes allowed_prefix "${cleanPrefix}".`);
    }
  }
  return clean;
}

/**
 * Mint a SigV4 query-string presigned S3 URL for one exact object key.
 * @param {{ endpoint: string, accessKey: string, secretKey: string, bucket: string, key: string, allowedPrefix?: string, method?: string, expiresSeconds?: number, region?: string, now?: Date }} opts
 */
export function presignS3Url(opts) {
  const method = String(opts.method ?? "PUT").toUpperCase();
  if (method !== "GET" && method !== "PUT" && method !== "HEAD") {
    throw new Error(`Unsupported presign method "${method}".`);
  }
  const bucket = String(opts.bucket ?? "").replace(/^\/+|\/+$/g, "");
  if (!bucket) throw new Error("Bucket is required.");
  if (!opts.endpoint || !opts.accessKey || !opts.secretKey) {
    throw new Error("endpoint, accessKey, and secretKey are required to presign.");
  }
  const key = validateScopedKey(opts.key, opts.allowedPrefix);
  const expires = Math.max(1, Math.min(604800, Math.floor(Number(opts.expiresSeconds) || 3600)));
  const region = opts.region || "us-east-1";
  const now = opts.now ?? new Date();

  const pathname = `/${enc(bucket)}/${key.split("/").map(enc).join("/")}`;
  const url = new URL(pathname, opts.endpoint);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const canonicalQuery = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${opts.accessKey}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expires)],
    ["X-Amz-SignedHeaders", "host"],
  ]
    .map(([k, v]) => `${enc(k)}=${enc(v)}`)
    .sort()
    .join("&");

  const canonicalReq = [method, url.pathname, canonicalQuery, `host:${url.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const sts = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalReq)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${opts.secretKey}`, dateStamp), region), "s3"), "aws4_request");
  const sig = crypto.createHmac("sha256", kSigning).update(sts).digest("hex");
  return `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${sig}`;
}

/**
 * Bounded fetch with per-attempt timeout and exponential backoff + jitter on 429/5xx.
 * @param {string} url
 * @param {RequestInit} init
 * @param {{ fetchImpl?: typeof fetch, maxRetries?: number, baseDelayMs?: number, timeoutMs?: number, sleep?: (ms: number) => Promise<void> }} [opts]
 */
export async function fetchWithRetry(url, init, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxRetries = opts.maxRetries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 500;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  let lastErr;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok || (res.status < 500 && res.status !== 429) || attempt === maxRetries) return res;
      const delay = Math.round(baseDelayMs * 2 ** (attempt - 1) * (0.5 + Math.random() * 0.5));
      await sleep(delay);
    } catch (err) {
      lastErr = err;
      if (attempt === maxRetries) throw err;
      const delay = Math.round(baseDelayMs * 2 ** (attempt - 1) * (0.5 + Math.random() * 0.5));
      await sleep(delay);
    }
  }
  throw lastErr ?? new Error("fetchWithRetry exhausted attempts.");
}

/**
 * Upload a raw uncompressed file or buffer to a presigned S3 URL (or OIDC-authenticated HTTP URL).
 * @param {{ url: string, body: Buffer | string, contentType?: string, bearerToken?: string, fetchImpl?: typeof fetch, baseDelayMs?: number, timeoutMs?: number, sleep?: (ms: number) => Promise<void> }} opts
 */
export async function putRawArtifact(opts) {
  const payload = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, "utf-8");
  const headers = {
    "content-type": opts.contentType || "application/octet-stream",
    ...(opts.bearerToken ? { authorization: `Bearer ${opts.bearerToken}` } : {}),
  };
  const res = await fetchWithRetry(
    opts.url,
    { method: "PUT", headers, body: new Uint8Array(payload) },
    opts,
  );
  if (!res.ok) {
    const snippet = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`Artifact PUT failed with HTTP ${res.status}: ${snippet}`);
  }
  return { status: res.status, bytes: payload.length, sha256: sha256(payload) };
}

/**
 * Download a raw uncompressed artifact from a presigned S3 URL (or OIDC-authenticated HTTP URL).
 * @param {{ url: string, bearerToken?: string, fetchImpl?: typeof fetch, baseDelayMs?: number, timeoutMs?: number, sleep?: (ms: number) => Promise<void> }} opts
 */
export async function getRawArtifact(opts) {
  const headers = opts.bearerToken ? { authorization: `Bearer ${opts.bearerToken}` } : undefined;
  const res = await fetchWithRetry(opts.url, { method: "GET", headers }, opts);
  if (!res.ok) {
    const snippet = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`Artifact GET failed with HTTP ${res.status}: ${snippet}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, bytes: buf.length, sha256: sha256(buf), body: buf };
}

/**
 * Extract `<owner>/<repo>` from a Forgejo Actions OIDC JWT `sub` (`repo:<owner>/<repo>:ref:...`).
 * Forgejo 17 may include numeric IDs (e.g. `ncrmro-1/foundry-210`), which OIDC upload gateways enforce.
 * @param {string} [jwt]
 */
function extractRepoFromOidcJwt(jwt) {
  if (!jwt) return "";
  try {
    const parts = jwt.split(".");
    if (parts.length < 2) return "";
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8"));
    const sub = String(payload?.sub ?? "");
    const match = /^repo:([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(?::|$)/.exec(sub);
    return match ? match[1] : "";
  } catch {
    return "";
  }
}

/**
 * Map a scoped key `runs/<owner>/<repo>/<rest...>` to an OIDC-authorized pages slug
 * `<tokenRepo>/runs/<flattened>` (passes repo-scoped OIDC upload policies).
 * @param {string} key
 * @param {string} [jwt]
 */
export function toOidcPagesSlug(key, jwt) {
  const parts = key.split("/");
  const jwtRepo = extractRepoFromOidcJwt(jwt);
  if (parts[0] === "runs" && parts.length >= 4) {
    const [, owner, repo, ...rest] = parts;
    const flat = rest.join("-").replace(/[^A-Za-z0-9._-]+/g, "-");
    return `${jwtRepo || `${owner}/${repo}`}/runs/${flat}`;
  }
  const flat = key.replace(/[^A-Za-z0-9._-]+/g, "-");
  return jwtRepo ? `${jwtRepo}/runs/${flat}` : flat;
}

/**
 * Upload one artifact to an OIDC-authenticated artifact gateway (`oidc-http` or `oidc-pages`).
 * Zero static S3 credentials required; authenticates exclusively via Forgejo Actions OIDC JWT.
 * @param {{ mode: "oidc-http" | "oidc-pages", baseUrl: string, key: string, allowedPrefix?: string, body: Buffer | string, contentType?: string, audience?: string, jwt?: string, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} opts
 */
export async function putOidcArtifact(opts) {
  const key = validateScopedKey(opts.key, opts.allowedPrefix);
  const base = opts.baseUrl.replace(/\/$/, "");
  const audience = opts.audience || new URL(base).host;
  const jwt = opts.jwt || (await mintForgejoOidcToken({ audience, fetchImpl: opts.fetchImpl }));
  const payload = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, "utf-8");

  if (opts.mode === "oidc-http") {
    return putRawArtifact({
      url: `${base}/${key}`,
      body: payload,
      contentType: opts.contentType || "application/json; charset=utf-8",
      bearerToken: jwt,
      fetchImpl: opts.fetchImpl,
      sleep: opts.sleep,
    });
  }

  // oidc-pages: repo-scoped `<tokenRepo>/runs/<segment>` slug avoids parallel races & satisfies OIDC repo auth
  const slug = toOidcPagesSlug(key, jwt);
  const zipBuf = buildStoreZip("artifact.json", payload);
  const res = await fetchWithRetry(
    `${base}/api/upload?slug=${encodeURIComponent(slug)}&tier=hot`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/zip" },
      body: new Uint8Array(zipBuf),
    },
    opts,
  );
  if (!res.ok) {
    throw new Error(`OIDC pages upload failed with HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  }
  return { status: res.status, bytes: payload.length, sha256: sha256(payload) };
}

/**
 * Download one artifact from an OIDC-authenticated artifact gateway (`oidc-http` or `oidc-pages`).
 * @param {{ mode: "oidc-http" | "oidc-pages", baseUrl: string, key: string, allowedPrefix?: string, audience?: string, jwt?: string, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} opts
 */
export async function getOidcArtifact(opts) {
  const key = validateScopedKey(opts.key, opts.allowedPrefix);
  const base = opts.baseUrl.replace(/\/$/, "");
  const audience = opts.audience || new URL(base).host;
  const jwt = opts.jwt || (await mintForgejoOidcToken({ audience, fetchImpl: opts.fetchImpl }));
  const url =
    opts.mode === "oidc-pages"
      ? `${base}/${toOidcPagesSlug(key, jwt)}/artifact.json`
      : `${base}/${key}`;
  return getRawArtifact({
    url,
    bearerToken: jwt,
    fetchImpl: opts.fetchImpl,
    sleep: opts.sleep,
  });
}

/** @param {string | undefined} outputFile @param {Record<string, string | number>} outputs */
function writeOutputs(outputFile, outputs) {
  if (!outputFile) return;
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${String(v).replace(/\r?\n/g, " ")}`);
  fs.appendFileSync(outputFile, `${lines.join("\n")}\n`);
}

/** @param {NodeJS.ProcessEnv} [env] */
export async function runCli(env = process.env) {
  const op = String(env.INPUT_OPERATION ?? "").toLowerCase();
  const authMode = String(env.INPUT_AUTH_MODE ?? "s3").toLowerCase();

  if (authMode === "oidc-http" || authMode === "oidc-pages") {
    const file = env.INPUT_FILE ?? "";
    if (!file) throw new Error(`INPUT_FILE is required for auth_mode=${authMode}.`);
    const mode = /** @type {"oidc-http" | "oidc-pages"} */ (authMode);
    if (op === "put") {
      const body = fs.readFileSync(file);
      const ext = /** @type {keyof typeof MIME} */ (path.extname(file).toLowerCase());
      const res = await putOidcArtifact({
        mode,
        baseUrl: env.INPUT_ENDPOINT ?? "",
        key: env.INPUT_KEY ?? "",
        allowedPrefix: env.INPUT_ALLOWED_PREFIX ?? "",
        body,
        contentType: env.INPUT_CONTENT_TYPE || MIME[ext] || "application/octet-stream",
        audience: env.INPUT_OIDC_AUDIENCE || "",
      });
      writeOutputs(env.GITHUB_OUTPUT, { ...res, url: "" });
      return res;
    }
    if (op === "get") {
      const res = await getOidcArtifact({
        mode,
        baseUrl: env.INPUT_ENDPOINT ?? "",
        key: env.INPUT_KEY ?? "",
        allowedPrefix: env.INPUT_ALLOWED_PREFIX ?? "",
        audience: env.INPUT_OIDC_AUDIENCE || "",
      });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, res.body);
      writeOutputs(env.GITHUB_OUTPUT, { status: res.status, bytes: res.bytes, sha256: res.sha256, url: "" });
      return res;
    }
    throw new Error(`Unsupported operation "${op}" for auth_mode=${authMode} (expected put or get).`);
  }

  /** @param {string} method */
  const resolveUrl = (method) => {
    if (env.INPUT_URL) return env.INPUT_URL;
    return presignS3Url({
      endpoint: env.INPUT_ENDPOINT ?? "",
      accessKey: env.INPUT_ACCESS_KEY ?? "",
      secretKey: env.INPUT_SECRET_KEY ?? "",
      bucket: env.INPUT_BUCKET || "foundry",
      region: env.INPUT_REGION || "us-east-1",
      key: env.INPUT_KEY ?? "",
      allowedPrefix: env.INPUT_ALLOWED_PREFIX ?? "",
      method,
      expiresSeconds: Number(env.INPUT_EXPIRES_SECONDS) || 3600,
    });
  };

  if (op === "presign") {
    const url = resolveUrl(env.INPUT_METHOD || "PUT");
    if ((env.INPUT_MASK_OUTPUT ?? "true") !== "false") emitMask(url);
    writeOutputs(env.GITHUB_OUTPUT, { url, status: "presigned", bytes: 0, sha256: "" });
    return { url, status: "presigned" };
  }
  if (op === "put") {
    const file = env.INPUT_FILE ?? "";
    if (!file) throw new Error("INPUT_FILE is required for operation=put.");
    const body = fs.readFileSync(file);
    const ext = /** @type {keyof typeof MIME} */ (path.extname(file).toLowerCase());
    const contentType = env.INPUT_CONTENT_TYPE || MIME[ext] || "application/octet-stream";
    const result = await putRawArtifact({ url: resolveUrl("PUT"), body, contentType });
    writeOutputs(env.GITHUB_OUTPUT, { ...result, url: "" });
    return result;
  }
  if (op === "get") {
    const file = env.INPUT_FILE ?? "";
    if (!file) throw new Error("INPUT_FILE is required for operation=get.");
    const result = await getRawArtifact({ url: resolveUrl("GET") });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, result.body);
    writeOutputs(env.GITHUB_OUTPUT, { status: result.status, bytes: result.bytes, sha256: result.sha256, url: "" });
    return result;
  }
  throw new Error(`Unknown operation "${op}" (expected presign, put, or get).`);
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  runCli().catch((err) => {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
